// Deploys a short-lived USTRY fixture on Testnet for the SDK's USTRY lifecycle test
// (sdk/test/e2e/testnet/ustry-lifecycle.test.ts): its own NAV oracle (60 s publish interval), a
// series on the real sandbox USTRY that matures in MINUTES, its three claim tokens and a PT/USTRY
// market, all from the exact binaries live USTRY Series 2 runs (fetched from Testnet). Then the
// trader buys USTRY over the DEX and seeds the market. Writes the SDK series config to <manifest>.
//
//   node ustry_sdk_fixture.mjs <minutes-to-maturity> <manifest.json>
//     keys (stellar keys aliases): alice425 = admin, ustry-publisher = NAV publisher,
//     sdk_e2e_0519 = trader. Then, from sdk/:
//   SPIELD_E2E_USTRY_FIXTURE=<manifest.json> SPIELD_E2E_SECRET=$(stellar keys show sdk_e2e_0519) \
//   SPIELD_E2E_ADMIN_SECRET=$(stellar keys show alice425) \
//   SPIELD_E2E_PUBLISHER_SECRET=$(stellar keys show ustry-publisher) \
//   npx vitest run test/e2e/testnet/ustry-lifecycle.test.ts
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import os from 'node:os';
import { execFileSync } from 'node:child_process';

const SCRIPTS = path.dirname(new URL(import.meta.url).pathname);
// The binaries live USTRY Series 2 runs, fetched from Testnet, so the fixture runs the same code.
const WASM_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ustry-fixture-wasm-'));
const SERIES_2 = {
  spield_ustry_series: 'CBIY37UHTXL3QJZFRL2QYWSUTCLQCEIK5JFEG4F342SN5T6LLSUWR4FJ',
  spield_rwa_token: 'CBBDBP64N6UCSD7ML7RC6VLERDK46PMHUBCI4JI5HGVAFEVUH66JDXL4',
  spield_ustry_nav: 'CAGB5MUP6QXD5NLGEUULYBOFTYDLHNARI4V5OMRLST4FBS4H5KBHKPGW',
  spield_ustry_market: 'CC6LKM5HTP6DNRWXUY33WBD7VM6OHJXD3GIHPQWEWB525X6EWADFXWPA',
};
for (const [name, id] of Object.entries(SERIES_2)) {
  execFileSync('stellar', ['contract', 'fetch', '--id', id, '--network', 'testnet', '-o', path.join(WASM_DIR, `${name}.wasm`)]);
}
// The same ESM copy of stellar-sdk the helpers use, so XDR values are the same classes.
const { Asset, Horizon, Operation, TransactionBuilder, nativeToScVal, xdr } = await import(path.join(SCRIPTS, 'node_modules/@stellar/stellar-sdk/lib/esm/index.js'));
const { address, client, i128, json, keypair, u32, u64 } = await import(path.join(SCRIPTS, 'ustry_v2.mjs'));
const { fetchNav } = await import(path.join(SCRIPTS, 'ustry_nav.mjs'));

const minutes = Number(process.argv[2] ?? 25);
const OUT = path.resolve(process.argv[3] ?? 'ustry-fixture-manifest.json');
const UNIT = 10_000_000n;
const SCALAR_12 = 1_000_000_000_000n;
const USTRY = new Asset('USTRY', 'GC3CW7EDYRTWQ635VDIGY6S4ZUF5L6TQ7AA4MWS7LEQDBLUSZXV7UPS4');
const c = client('testnet');
const p = c.profile;
const horizon = new Horizon.Server('https://horizon-testnet.stellar.org');
const admin = keypair('alice425');
const publisher = keypair('ustry-publisher');
const trader = keypair('sdk_e2e_0519');
const str = (s) => nativeToScVal(s, { type: 'string' });
const sym = (s) => xdr.ScVal.scvSymbol(s);
// Matches the Series 2 binary this fixture deploys (built before separate caps). A 0.4.0+ series
// also needs `split_cap` (sorted between max_apr_bps and window), as in live_ustry_market.mjs.
const params = ({ max_age, grace, max_apr_bps, cap, window }) => xdr.ScVal.scvMap([
  new xdr.ScMapEntry({ key: sym('cap'), val: i128(cap) }),
  new xdr.ScMapEntry({ key: sym('grace'), val: u64(grace) }),
  new xdr.ScMapEntry({ key: sym('max_age'), val: u64(max_age) }),
  new xdr.ScMapEntry({ key: sym('max_apr_bps'), val: u32(max_apr_bps) }),
  new xdr.ScMapEntry({ key: sym('window'), val: u32(window) }),
]);
const step = (msg) => console.log(`${new Date().toISOString().slice(11, 19)} ${msg}`);

// 1. Code: the exact binaries live USTRY Series 2 runs (fetched from Testnet into target/).
const hashes = {};
for (const n of ['spield_ustry_nav', 'spield_ustry_series', 'spield_rwa_token', 'spield_ustry_market']) {
  const bytes = fs.readFileSync(path.join(WASM_DIR, `${n}.wasm`));
  hashes[n] = await c.upload(admin, bytes);
  if (hashes[n] !== createHash('sha256').update(bytes).digest('hex')) throw new Error(`${n}: hash mismatch`);
}
step('code installed (already on chain, so no new upload cost)');

// 2. Oracle at today's sandbox NAV, series maturing in `minutes`, claim tokens, market.
const nav = await fetchNav();
const t0 = (await c.ledgerTime()) - 5;
const oracle = await c.create(admin, hashes.spield_ustry_nav, [
  address(admin.publicKey()), address(publisher.publicKey()), address(p.asset), i128(nav.price), u64(t0), u64(60), u32(500),
]);
const expiry = t0 + minutes * 60;
const series = await c.create(admin, hashes.spield_ustry_series, [
  address(admin.publicKey()), address(p.asset), address(oracle), u64(expiry),
  params({ max_age: 3600, grace: 86_400, max_apr_bps: 2000, cap: 10_000n * UNIT, window: 16 }),
]);
const tokens = [];
for (const [kind, name] of ['receipt', 'PT', 'YT'].entries()) {
  tokens.push(await c.create(admin, hashes.spield_rwa_token, [address(series), u32(kind), str(`SDK fixture ${name}`), str(`SF${name}`)]));
}
await c.send(admin, series, 'bind_tokens', tokens.map(address));
const market = await c.create(admin, hashes.spield_ustry_market, [address(admin.publicKey()), address(admin.publicKey())]);
await c.send(admin, market, 'initialize', [address(series), i128(160n * SCALAR_12), i128(SCALAR_12 / 1000n), i128((SCALAR_12 * 35n) / 1000n), u32(2000)]);
step(`deployed: series ${series}, market ${market}, matures ${new Date(expiry * 1000).toISOString()}`);

// 3. Trader buys USTRY over the DEX, then seeds the market (split USTRY into PT+YT, add PT + USTRY).
const q = new URLSearchParams({ source_asset_type: 'native', source_amount: '250', destination_assets: `USTRY:${USTRY.issuer}` });
const [best] = ((await (await fetch(`https://horizon-testnet.stellar.org/paths/strict-send?${q}`)).json())._embedded?.records ?? [])
  .sort((a, b) => Number(b.destination_amount) - Number(a.destination_amount));
const swap = new TransactionBuilder(await horizon.loadAccount(trader.publicKey()), { fee: '1000', networkPassphrase: p.passphrase })
  .addOperation(Operation.pathPaymentStrictSend({
    sendAsset: Asset.native(), sendAmount: '250', destination: trader.publicKey(), destAsset: USTRY,
    destMin: (Number(best.destination_amount) * 0.97).toFixed(7),
    path: best.path.map((a) => (a.asset_type === 'native' ? Asset.native() : new Asset(a.asset_code, a.asset_issuer))),
  }))
  .setTimeout(60)
  .build();
swap.sign(trader);
await horizon.submitTransaction(swap);
step(`trader bought about ${best.destination_amount} USTRY`);
const face = BigInt((await c.send(trader, series, 'deposit_split', [address(trader.publicKey()), i128(40n * UNIT), i128(0)])).value);
await c.send(trader, market, 'add_liquidity', [address(trader.publicKey()), i128(face), i128(40n * UNIT), i128(0)]);
step(`market seeded with ${Number(face) / 1e7} PT and 40 USTRY`);

const manifest = {
  deployedAt: new Date().toISOString(),
  admin: admin.publicKey(),
  publisher: publisher.publicKey(),
  series: {
    id: 'testnet-ustry-fixture',
    name: 'USTRY lifecycle fixture',
    source: 'ustry',
    expiry,
    contracts: { series, market, oracle, receipt: tokens[0], pt: tokens[1], yt: tokens[2], asset: p.asset },
    assetTrustline: { code: 'USTRY', issuer: USTRY.issuer },
  },
};
fs.writeFileSync(OUT, json(manifest) + '\n');
step(`wrote ${OUT}`);
