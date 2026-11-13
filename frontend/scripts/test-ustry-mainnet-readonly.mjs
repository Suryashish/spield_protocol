// Mainnet USTRY conversion check that cannot spend anything.
//
// Builds the actual frontend client for VITE_NETWORK=mainnet and runs it against real mainnet
// Horizon and Soroban RPC. Every network call is a read. The wallet signer is replaced with a stub
// that records the transaction and then refuses to sign, and Horizon submission is replaced with a
// function that throws, so no transaction can be signed or broadcast and no XLM, USDC or USTRY moves.
//
// What it proves:
//   1. The mainnet profile names the genuine Etherfuse USTRY asset, and its SAC is the token the
//      series contracts and RedStone's feed are keyed on.
//   2. The exact RedStone reads the app makes (`lastprice`, `prices(asset, 64)`) answer on mainnet
//      with a fresh USD NAV.
//   3. Live quotes in both directions pass the app's own NAV bound, and the stale far-off-market ask
//      on the book is not what the route fills against.
//   4. `executeConversion` and `addConversionTrustlines` build well-formed mainnet transactions:
//      right passphrase, one expected operation, exact assets, amounts and minimums.
//   5. The swap would succeed if signed: the wallet holds the amount and the XLM, the destination
//      trustline has room, and a fresh path still pays at least the minimum.
//
//   node scripts/test-ustry-mainnet-readonly.mjs
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { Address, Asset, Horizon, Networks, StrKey, TransactionBuilder, xdr } from '@stellar/stellar-sdk';

const USTRY_ISSUER = 'GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC';
const USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const USTRY_SAC = 'CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR';
const REDSTONE_SEP40 = 'CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF';
const HORIZON = 'https://horizon.stellar.org';
const MAX_NAV_AGE = 13 * 3600; // RedStone heartbeat is 12h; same research tolerance as the probe.

const horizon = new Horizon.Server(HORIZON);
const log = (...a) => console.log(' ', ...a);
const temporary = await mkdtemp(path.join(process.cwd(), '.ustry-mainnet-'));
let submissions = 0;
const captured = [];

try {
  const entry = path.join(temporary, 'entry.ts');
  await writeFile(
    entry,
    `export * from '../src/lib/config';export * from '../src/lib/ustry';export * from '../src/lib/ustry-conversion';export {readContract} from '../src/lib/soroban';`,
  );
  await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'refusing-signer',
        load(id) {
          if (id.endsWith('/src/lib/stellar.ts'))
            return 'export const signWithWallet=(...args)=>globalThis.__refusingSigner(...args);';
        },
      },
    ],
    resolve: { alias: { '@': path.resolve('src') } },
    define: {
      'import.meta.env.VITE_NETWORK': JSON.stringify('mainnet'),
      'import.meta.env.VITE_RPC_URL_FALLBACK': JSON.stringify(''),
    },
    build: {
      ssr: true,
      outDir: path.join(temporary, 'out'),
      emptyOutDir: true,
      rollupOptions: { input: entry, output: { entryFileNames: 'entry.mjs' } },
    },
  });

  // Nothing below may broadcast. The signer records and refuses; submission throws regardless.
  globalThis.__refusingSigner = async (envelope, opts) => {
    captured.push({ envelope, opts });
    return { error: { message: 'READ-ONLY: transaction recorded, not signed' } };
  };
  Horizon.Server.prototype.submitTransaction = async () => {
    submissions++;
    throw new Error('READ-ONLY: submission blocked');
  };

  const app = await import(pathToFileURL(path.join(temporary, 'out/entry.mjs')));

  console.log('1. Mainnet profile and asset identity');
  assert.equal(app.NETWORK_KEY, 'mainnet');
  assert.equal(app.NETWORK.passphrase, Networks.PUBLIC);
  assert.equal(app.CONVERSION.network, 'mainnet');
  assert.equal(app.USTRY_ISSUER, USTRY_ISSUER);
  assert.deepEqual(app.CONVERSION.usdc.map((u) => u.issuer), [USDC_ISSUER]);
  const ustry = new Asset('USTRY', USTRY_ISSUER);
  const usdc = new Asset('USDC', USDC_ISSUER);
  assert.equal(ustry.contractId(Networks.PUBLIC), USTRY_SAC);
  const record = (await horizon.assets().forCode('USTRY').forIssuer(USTRY_ISSUER).call()).records[0];
  assert.equal(record.contract_id, USTRY_SAC, 'Horizon SAC for genuine USTRY');
  assert.equal(record.flags.auth_required, false, 'USTRY must not need issuer approval to hold');
  const toml = await (await fetch('https://etherfuse.com/.well-known/stellar.toml')).text();
  assert.ok(toml.includes(USTRY_ISSUER), 'issuer is published in etherfuse.com stellar.toml');
  log(`USTRY ${USTRY_ISSUER.slice(0, 6)}… → SAC ${USTRY_SAC.slice(0, 6)}…, published by etherfuse.com`);
  log(`issuer flags: revocable=${record.flags.auth_revocable} clawback=${record.flags.auth_clawback_enabled}`);

  console.log('2. RedStone NAV, read exactly as the app reads it');
  const key = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Stellar'), new Address(USTRY_SAC).toScVal()]);
  const last = await app.readContract(REDSTONE_SEP40, 'lastprice', [key]);
  const history = await app.readContract(REDSTONE_SEP40, 'prices', [key, xdr.ScVal.scvU32(64)]);
  assert.ok(last && last.price > 0n, 'lastprice returned a price');
  assert.ok(Array.isArray(history) && history.length > 0, 'prices(asset, 64) returned history');
  const decimals = await app.readContract(REDSTONE_SEP40, 'decimals');
  assert.equal(decimals, 8, 'the app treats NAV as 8 decimals');
  const age = Math.floor(Date.now() / 1000) - Number(last.timestamp);
  assert.ok(age >= -60 && age <= MAX_NAV_AGE, `NAV age ${age}s within ${MAX_NAV_AGE}s`);
  const nav = last.price;
  const navObs = { price: last.price, timestamp: last.timestamp };
  log(`NAV $${app.units(nav, 8)} / USTRY, ${Math.round(age / 60)} min old, ${history.length} records`);
  const issuerNav = await (await fetch('https://api.etherfuse.com/lookup/tokens/cost/ustry')).json();
  const drift = Math.abs(Number(issuerNav.token_cost_in_usd) * 1e8 - Number(nav)) / Number(nav) * 1e4;
  log(`Etherfuse published NAV $${issuerNav.token_cost_in_usd}, ${drift.toFixed(1)} bps from RedStone`);
  assert.ok(drift < Number(app.MAX_NAV_DEVIATION_BPS), 'feed and issuer agree within the app bound');

  // No mainnet USTRY series is deployed yet: register a synthetic one keyed on the real SAC.
  const placeholder = (n) => StrKey.encodeContract(Buffer.alloc(32, n));
  const series = {
    source: 'ustry', id: 'mainnet-ustry-readonly', name: 'USTRY read-only check',
    durationLabel: '30 Days', network: 'mainnet', expiry: Math.floor(Date.now() / 1000) + 30 * 86400,
    maturityDate: '', fixedAprPct: 0, ptCode: 'PT-USTRY', description: '',
    ustry: {
      version: 2, network: 'mainnet', series: placeholder(1), oracle: REDSTONE_SEP40,
      receipt: placeholder(2), pt: placeholder(3), yt: placeholder(4), asset: USTRY_SAC,
      expiry: Math.floor(Date.now() / 1000) + 30 * 86400, maxAge: 46800,
    },
  };
  app.ALL_SERIES.push(series);
  app.setActiveSeriesId(series.id);
  assert.equal(app.getActiveSeriesId(), series.id);

  console.log('3. Live DEX quotes through the app, against the RedStone NAV');
  const quotes = {};
  for (const [label, from, to, amount] of [
    ['buy 1 USDC', usdc, ustry, 10_000_000n],
    ['buy 100 USDC', usdc, ustry, 1_000_000_000n],
    ['buy 1000 USDC', usdc, ustry, 10_000_000_000n],
    ['sell 1 USTRY', ustry, usdc, 10_000_000n],
    ['sell 900 USTRY', ustry, usdc, 9_000_000_000n],
  ]) {
    const q = await app.conversionQuote('GCXYXZHRDYGY56JTAQX4EKURGGJLIW2RSIMFADVS5BDK3AT6GZWPLUFY', series.id, from, to, amount, navObs);
    const price = from.code === 'USDC' ? Number(amount) / Number(q.output) : Number(q.output) / Number(amount);
    const bps = ((price * 1e8 - Number(nav)) / Number(nav)) * 1e4;
    const slip = (q.output * 9950n) / 10000n;
    const floor = app.navFloor(from, amount, nav);
    assert.ok(q.output > 0n && q.minimum === (floor > slip ? (floor < q.output ? floor : q.output) : slip));
    const worst = from.code === 'USDC' ? Number(amount) / Number(q.minimum) : Number(q.minimum) / Number(amount);
    assert.ok(Math.abs(worst * 1e8 - Number(nav)) / Number(nav) * 1e4 <= 50.01, 'worst accepted fill within 50 bps of NAV');
    assert.ok(q.path.every((p) => p.code === 'USDC' && p.issuer === USDC_ISSUER));
    assert.ok(price < 2, 'never fills against the stale ~106.7 ask');
    quotes[label] = q;
    log(`${label.padEnd(15)} → ${app.units(q.output)} ${to.code} at $${price.toFixed(5)} (${bps >= 0 ? '+' : ''}${bps.toFixed(1)} bps vs NAV), min ${app.units(q.minimum)}`);
  }

  console.log('4. Transactions the app would ask a wallet to sign');
  // A public mainnet account that holds both assets. Used only as the source of a transaction that
  // is built, inspected and discarded; nothing is signed for it.
  const holders = await horizon.accounts().forAsset(ustry).limit(200).call();
  const holder = holders.records.find((a) => {
    const line = (code, issuer) => a.balances.find((b) => b.asset_code === code && b.asset_issuer === issuer);
    const u = line('USDC', USDC_ISSUER);
    const t = line('USTRY', USTRY_ISSUER);
    return u && t && Number(u.balance) >= 2 && Number(t.limit) - Number(t.balance) > 10 && a.signers.length === 1;
  });
  assert.ok(holder, 'found a public account holding USDC with USTRY trustline room');
  const wallet = holder.account_id;
  const buy = await app.conversionQuote(wallet, series.id, usdc, ustry, 10_000_000n, navObs);
  await assert.rejects(app.executeConversion(wallet, buy), /READ-ONLY: transaction recorded/);
  const swap = captured.at(-1);
  assert.equal(swap.opts.networkPassphrase, Networks.PUBLIC);
  const tx = TransactionBuilder.fromXDR(swap.envelope, Networks.PUBLIC);
  assert.equal(tx.networkPassphrase, Networks.PUBLIC);
  assert.equal(tx.source, wallet);
  assert.equal(tx.signatures.length, 0, 'unsigned');
  assert.equal(BigInt(tx.sequence), BigInt(holder.sequence) + 1n);
  assert.equal(tx.operations.length, 1);
  const op = tx.operations[0];
  assert.equal(op.type, 'pathPaymentStrictSend');
  assert.equal(op.destination, wallet);
  assert.ok(op.sendAsset.equals(usdc) && op.destAsset.equals(ustry));
  assert.equal(app.quantity(op.sendAmount), buy.amount);
  assert.equal(app.quantity(op.destMin), buy.minimum);
  assert.ok(op.path.every((p) => p.code === 'USDC' && p.issuer === USDC_ISSUER));
  log(`swap tx: pathPaymentStrictSend ${op.sendAmount} USDC → ≥${op.destMin} USTRY, fee ${tx.fee} stroops, unsigned`);

  console.log('5. Would that swap succeed if signed?');
  const account = await horizon.loadAccount(wallet);
  const line = (a) => account.balances.find((b) => b.asset_code === a.code && b.asset_issuer === a.issuer);
  const spendable = Number(line(usdc).balance) - Number(line(usdc).selling_liabilities ?? 0);
  assert.ok(spendable >= Number(op.sendAmount), 'wallet holds the USDC it sends');
  const room = Number(line(ustry).limit) - Number(line(ustry).balance) - Number(line(ustry).buying_liabilities ?? 0);
  assert.ok(room >= Number(op.destMin), 'USTRY trustline has room for the output');
  assert.equal(line(ustry).is_authorized, true, 'USTRY trustline is authorized');
  const native = account.balances.find((b) => b.asset_type === 'native');
  const reserve = (2 + account.subentry_count + (account.num_sponsoring ?? 0) - (account.num_sponsored ?? 0)) * 0.5;
  assert.ok(Number(native.balance) - Number(native.selling_liabilities ?? 0) - reserve >= Number(tx.fee) / 1e7, 'XLM above reserve covers the fee');
  const again = await horizon.strictSendPaths(usdc, op.sendAmount, [ustry]).call();
  const best = again.records
    .filter((r) => r.path.every((p) => p.asset_code === 'USDC' && p.asset_issuer === USDC_ISSUER))
    .reduce((m, r) => Math.max(m, Number(r.destination_amount)), 0);
  assert.ok(best >= Number(op.destMin), `fresh route pays ${best} ≥ min ${op.destMin}`);
  log(`balance, trustline room, fee reserve and a fresh ${best} USTRY route all clear the ${op.destMin} minimum`);

  console.log('6. Trustline transaction for a wallet without USTRY');
  const fresh = 'GCXYXZHRDYGY56JTAQX4EKURGGJLIW2RSIMFADVS5BDK3AT6GZWPLUFY';
  const missing = await app.missingTrustlines(fresh, [usdc, ustry]);
  assert.ok(missing.length > 0, 'chosen account lacks at least one trustline');
  await assert.rejects(app.addConversionTrustlines(fresh, series.id, [usdc, ustry]), /READ-ONLY/);
  const trust = TransactionBuilder.fromXDR(captured.at(-1).envelope, Networks.PUBLIC);
  assert.equal(trust.operations.length, missing.length);
  for (const [i, o] of trust.operations.entries()) {
    assert.equal(o.type, 'changeTrust');
    assert.ok(o.line.equals(missing[i]));
  }
  log(`changeTrust for ${missing.map((a) => a.code).join(' + ')}, unsigned`);

  console.log('7. Wrong-network and spoofed assets are refused');
  await assert.rejects(
    app.conversionQuote(wallet, series.id, new Asset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5'), ustry, 10_000_000n, navObs),
    /supported asset pair/,
  );
  const spoof = holders.records.length && (await horizon.assets().forCode('USTRY').limit(20).call()).records.find((r) => r.asset_issuer !== USTRY_ISSUER);
  if (spoof)
    await assert.rejects(
      app.conversionQuote(wallet, series.id, usdc, new Asset('USTRY', spoof.asset_issuer), 10_000_000n, navObs),
      /supported asset pair/,
    );
  log('Circle testnet USDC and a spoof USTRY issuer are rejected before any quote');

  assert.equal(submissions, 0);
  console.log(`\nPASS: mainnet conversion is correctly configured. ${captured.length} transactions built and discarded, 0 signed, 0 submitted.`);
} finally {
  delete globalThis.__refusingSigner;
  await rm(temporary, { recursive: true, force: true });
}
