// Real mainnet USTRY round trip through the app's own conversion code. SPENDS REAL XLM.
//
//   node scripts/test-ustry-mainnet-roundtrip.mjs --execute [--key spield_deployer]
//
// 1. XLM -> exactly 1 USDC (SDK path payment; the app has no XLM leg)
// 2. USTRY trustline            (app: addConversionTrustlines)
// 3. 1 USDC -> USTRY            (app: conversionQuote + executeConversion, RedStone NAV bound)
// 4. all USTRY -> USDC          (app: conversionQuote + executeConversion)
// 5. all USDC -> XLM            (SDK path payment)
// 6. remove USTRY trustline     (releases its 0.5 XLM reserve)
//
// Each step is chosen from the account's current balances, so a re-run resumes where a failed
// run stopped. The key is read from `stellar keys` into this process only. The signer refuses
// anything but the expected operation types, from this account, on mainnet, under small caps.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import {
  Address, Asset, BASE_FEE, Horizon, Keypair, Networks, Operation, StrKey, TransactionBuilder, xdr,
} from '@stellar/stellar-sdk';

if (!process.argv.includes('--execute')) {
  console.error('Refusing to run without --execute: this spends real mainnet XLM.');
  process.exit(2);
}
const keyName = process.argv.includes('--key') ? process.argv[process.argv.indexOf('--key') + 1] : 'spield_deployer';
const USTRY_ISSUER = 'GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC';
const USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const USTRY_SAC = 'CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR';
const REDSTONE_SEP40 = 'CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF';
const USDC_AMOUNT = '1.0000000';
const MAX_XLM_IN = 12; // ceiling on step 1 spend
const CAP = { USDC: 1.5, USTRY: 1.5 }; // the signer refuses larger sends of these
const usdc = new Asset('USDC', USDC_ISSUER);
const ustry = new Asset('USTRY', USTRY_ISSUER);
const horizon = new Horizon.Server('https://horizon.stellar.org');
const evidenceFile = path.resolve('../contract/spield/research/ustry/mainnet-dex-roundtrip-2026-11-13.json');
const prior = fs.existsSync(evidenceFile) ? JSON.parse(fs.readFileSync(evidenceFile, 'utf8')) : null;
const evidence = prior ?? { network: 'Stellar mainnet', client: 'frontend USTRY conversion (VITE_NETWORK=mainnet), Node signer', steps: [] };
/** Balance string to 7-decimal units; unlike the app's `quantity`, zero is allowed. */
const stroops = (v) => BigInt(Math.round(Number(v ?? '0') * 1e7));
const json = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x), 2);
const save = () => fs.writeFileSync(evidenceFile, json(evidence) + '\n');

const secret = execFileSync('stellar', ['keys', 'secret', keyName], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const kp = Keypair.fromSecret(secret);
const wallet = kp.publicKey();
evidence.wallet = wallet;

function guardTx(tx) {
  assert.equal(tx.networkPassphrase, Networks.PUBLIC, 'mainnet only');
  assert.equal(tx.source, wallet, 'source is the test wallet');
  for (const op of tx.operations) {
    assert.ok(!op.source || op.source === wallet, 'no foreign op source');
    if (op.type === 'changeTrust') {
      assert.ok(op.line.equals(ustry) || op.line.equals(usdc), 'trustline for USDC/USTRY only');
    } else if (op.type === 'pathPaymentStrictSend') {
      assert.equal(op.destination, wallet, 'pays itself only');
      const code = op.sendAsset.isNative() ? 'XLM' : op.sendAsset.code;
      assert.ok(code in CAP, `unexpected send asset ${code}`);
      assert.ok(Number(op.sendAmount) <= CAP[code], `${code} send above cap`);
    } else if (op.type === 'pathPaymentStrictReceive') {
      assert.equal(op.destination, wallet, 'pays itself only');
      assert.ok(op.sendAsset.isNative() && Number(op.sendMax) <= MAX_XLM_IN, 'XLM spend above cap');
    } else assert.fail(`operation ${op.type} not allowed`);
  }
}
async function signSubmit(tx, label) {
  guardTx(tx);
  tx.sign(kp);
  const res = await horizon.submitTransaction(tx);
  assert.ok(res.successful, `${label} failed`);
  return res.hash;
}
async function state() {
  const a = await horizon.loadAccount(wallet);
  const line = (asset) => a.balances.find((b) => b.asset_code === asset.code && b.asset_issuer === asset.issuer);
  const xlm = Number(a.balances.find((b) => b.asset_type === 'native').balance);
  return { a, xlm, usdc: line(usdc), ustry: line(ustry) };
}
async function record(label, hash, before, extra = {}) {
  const after = await state();
  const step = {
    label, hash, explorer: `https://stellar.expert/explorer/public/tx/${hash}`,
    xlm: [before.xlm, after.xlm], usdc: [before.usdc?.balance ?? null, after.usdc?.balance ?? null],
    ustry: [before.ustry?.balance ?? null, after.ustry?.balance ?? null], ...extra,
  };
  evidence.steps.push(step);
  save();
  console.log(`  ${label}: ${hash}`);
  console.log(`    XLM ${before.xlm} -> ${after.xlm} | USDC ${step.usdc.join(' -> ')} | USTRY ${step.ustry.join(' -> ')}`);
  return after;
}

const temporary = await mkdtemp(path.join(process.cwd(), '.ustry-roundtrip-'));
try {
  const entry = path.join(temporary, 'entry.ts');
  await writeFile(entry, `export * from '../src/lib/config';export * from '../src/lib/ustry';export * from '../src/lib/ustry-conversion';export {readContract} from '../src/lib/soroban';`);
  await build({
    configFile: false, logLevel: 'silent',
    plugins: [{ name: 'node-signer', load(id) { if (id.endsWith('/src/lib/stellar.ts')) return 'export const signWithWallet=(...a)=>globalThis.__signer(...a);'; } }],
    resolve: { alias: { '@': path.resolve('src') } },
    define: { 'import.meta.env.VITE_NETWORK': JSON.stringify('mainnet'), 'import.meta.env.VITE_RPC_URL_FALLBACK': JSON.stringify('') },
    build: { ssr: true, outDir: path.join(temporary, 'out'), emptyOutDir: true, rollupOptions: { input: entry, output: { entryFileNames: 'entry.mjs' } } },
  });
  // The app's wallet signer: same checks as a human reviewing Freighter, then sign.
  globalThis.__signer = async (envelope, opts) => {
    assert.equal(opts.networkPassphrase, Networks.PUBLIC);
    assert.equal(opts.address, wallet);
    const tx = TransactionBuilder.fromXDR(envelope, Networks.PUBLIC);
    guardTx(tx);
    tx.sign(kp);
    return { signedTxXdr: tx.toXDR() };
  };
  const app = await import(pathToFileURL(path.join(temporary, 'out/entry.mjs')));
  assert.equal(app.NETWORK_KEY, 'mainnet');
  assert.equal(app.USTRY_ISSUER, USTRY_ISSUER);
  const placeholder = (n) => StrKey.encodeContract(Buffer.alloc(32, n));
  const series = {
    source: 'ustry', id: 'mainnet-ustry-roundtrip', name: 'USTRY round trip', durationLabel: '30 Days', network: 'mainnet',
    expiry: Math.floor(Date.now() / 1000) + 30 * 86400, maturityDate: '', fixedAprPct: 0, ptCode: 'PT-USTRY', description: '',
    ustry: { version: 2, network: 'mainnet', series: placeholder(1), oracle: REDSTONE_SEP40, receipt: placeholder(2), pt: placeholder(3), yt: placeholder(4), asset: USTRY_SAC, expiry: Math.floor(Date.now() / 1000) + 30 * 86400, maxAge: 46800 },
  };
  app.ALL_SERIES.push(series);
  app.setActiveSeriesId(series.id);
  const navObservation = async () => {
    const key = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Stellar'), new Address(USTRY_SAC).toScVal()]);
    const last = await app.readContract(REDSTONE_SEP40, 'lastprice', [key]);
    return { price: last.price, timestamp: last.timestamp };
  };

  let s = await state();
  if (!evidence.start) evidence.start = { time: new Date().toISOString(), xlm: s.xlm, usdc: s.usdc?.balance ?? null, ustry: s.ustry?.balance ?? null };
  console.log(`wallet ${wallet.slice(0, 6)}…${wallet.slice(-4)}: ${s.xlm} XLM, USDC ${s.usdc?.balance ?? 'no trustline'}, USTRY ${s.ustry?.balance ?? 'no trustline'}`);
  assert.ok(s.usdc, 'USDC trustline must already exist');

  // 1. XLM -> exactly 1 USDC, only if the cycle has not started.
  if (!s.ustry && Number(s.usdc.balance) < 1) {
    const paths = await horizon.strictReceivePaths([Asset.native()], usdc, USDC_AMOUNT).call();
    const best = paths.records.filter((r) => r.source_asset_type === 'native').sort((a, b) => Number(a.source_amount) - Number(b.source_amount))[0];
    assert.ok(best, 'no XLM -> USDC route');
    const sendMax = (Number(best.source_amount) * 1.01).toFixed(7);
    const tx = new TransactionBuilder(s.a, { fee: BASE_FEE, networkPassphrase: Networks.PUBLIC })
      .addOperation(Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax, destination: wallet, destAsset: usdc, destAmount: USDC_AMOUNT, path: best.path.map((p) => (p.asset_type === 'native' ? Asset.native() : new Asset(p.asset_code, p.asset_issuer))) }))
      .setTimeout(60).build();
    console.log(`1. XLM -> 1 USDC (quoted ${best.source_amount} XLM, max ${sendMax})`);
    s = await record('1. XLM -> 1 USDC', await signSubmit(tx, 'XLM -> USDC'), s, { quotedXlm: best.source_amount });
  }

  // 2. USTRY trustline through the app.
  if (!s.ustry) {
    console.log('2. Add USTRY trustline (app)');
    const missing = await app.missingTrustlines(wallet, [usdc, ustry]);
    assert.deepEqual(missing.map((a) => a.code), ['USTRY']);
    const { hash } = await app.addConversionTrustlines(wallet, series.id, [usdc, ustry]);
    s = await record('2. USTRY trustline (app)', hash, s);
  }

  // 3. 1 USDC -> USTRY through the app.
  if (Number(s.ustry.balance) === 0 && Number(s.usdc.balance) >= 1) {
    const nav = await navObservation();
    const q = await app.conversionQuote(wallet, series.id, usdc, ustry, 10_000_000n, nav);
    console.log(`3. 1 USDC -> USTRY (app): quote ${app.units(q.output)}, min ${app.units(q.minimum)}, NAV $${app.units(nav.price, 8)}`);
    const { hash } = await app.executeConversion(wallet, q);
    s = await record('3. 1 USDC -> USTRY (app)', hash, s, { nav: app.units(nav.price, 8), navTime: new Date(Number(nav.timestamp) * 1000).toISOString(), quoted: app.units(q.output), minimum: app.units(q.minimum) });
    const got = stroops(s.ustry.balance);
    assert.ok(got >= q.minimum, 'received at least the minimum');
    evidence.steps.at(-1).priceVsNavBps = ((10_000_000 / Number(got)) * 1e8 / Number(nav.price) - 1) * 1e4;
    save();
  }

  // 4. All USTRY -> USDC through the app.
  if (s.ustry && Number(s.ustry.balance) > 0) {
    const amount = app.quantity(s.ustry.balance);
    const usdcBefore = stroops(s.usdc.balance);
    const nav = await navObservation();
    const q = await app.conversionQuote(wallet, series.id, ustry, usdc, amount, nav);
    console.log(`4. ${s.ustry.balance} USTRY -> USDC (app): quote ${app.units(q.output)}, min ${app.units(q.minimum)}`);
    const { hash } = await app.executeConversion(wallet, q);
    s = await record('4. USTRY -> USDC (app)', hash, s, { quoted: app.units(q.output), minimum: app.units(q.minimum) });
    const got = stroops(s.usdc.balance) - usdcBefore;
    assert.ok(got >= q.minimum, 'received at least the minimum');
    assert.equal(s.ustry.balance, '0.0000000');
    evidence.steps.at(-1).priceVsNavBps = ((Number(got) / Number(amount)) * 1e8 / Number(nav.price) - 1) * 1e4;
    save();
  }

  // 5. All USDC -> XLM.
  if (Number(s.usdc.balance) > 0) {
    const amount = s.usdc.balance;
    const paths = await horizon.strictSendPaths(usdc, amount, [Asset.native()]).call();
    const best = paths.records.sort((a, b) => Number(b.destination_amount) - Number(a.destination_amount))[0];
    assert.ok(best, 'no USDC -> XLM route');
    const destMin = (Number(best.destination_amount) * 0.99).toFixed(7);
    const tx = new TransactionBuilder(s.a, { fee: BASE_FEE, networkPassphrase: Networks.PUBLIC })
      .addOperation(Operation.pathPaymentStrictSend({ sendAsset: usdc, sendAmount: amount, destination: wallet, destAsset: Asset.native(), destMin, path: best.path.map((p) => (p.asset_type === 'native' ? Asset.native() : new Asset(p.asset_code, p.asset_issuer))) }))
      .setTimeout(60).build();
    console.log(`5. ${amount} USDC -> XLM (quoted ${best.destination_amount})`);
    s = await record('5. USDC -> XLM', await signSubmit(tx, 'USDC -> XLM'), s, { quotedXlm: best.destination_amount });
  }

  // 6. Remove the USTRY trustline to release its reserve.
  if (s.ustry && Number(s.ustry.balance) === 0) {
    const tx = new TransactionBuilder(s.a, { fee: BASE_FEE, networkPassphrase: Networks.PUBLIC })
      .addOperation(Operation.changeTrust({ asset: ustry, limit: '0' })).setTimeout(60).build();
    console.log('6. Remove USTRY trustline');
    s = await record('6. Remove USTRY trustline', await signSubmit(tx, 'remove trustline'), s);
  }

  evidence.end = { time: new Date().toISOString(), xlm: s.xlm, usdc: s.usdc?.balance ?? null, ustry: s.ustry?.balance ?? null };
  evidence.netXlmCost = evidence.start.xlm - s.xlm;
  save();
  console.log(`\nDONE. XLM ${evidence.start.xlm} -> ${s.xlm} (net cost ${evidence.netXlmCost.toFixed(7)} XLM). Evidence: ${path.relative(process.cwd(), evidenceFile)}`);
} finally {
  delete globalThis.__signer;
  await rm(temporary, { recursive: true, force: true });
}
