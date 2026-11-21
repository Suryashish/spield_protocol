// Deploys spield-ustry-market (the PT/USTRY AMM) against an existing USTRY v2 series.
//
//   node deploy_ustry_market.mjs testnet --admin alice425 --treasury <G…|C…> --series-label series-2
//   node deploy_ustry_market.mjs mainnet --admin <key> --treasury <G…|C…> --series-label series-1 --confirm-mainnet
//
// Options (defaults are the calibrated launch settings — see contracts/ustry-market tests
// `calibrate_the_fee_root_and_scalar_for_ustry`):
//   --scalar-root 160         curve flatness (x1e12); 160 per V2_WORK.md §14
//   --fee-root-bps 10         annualized fee root in bps (10 = 0.10%/yr)
//   --apy-bps 350             rate the pool opens at (3.50%)
//   --treasury-share-bps 2000 protocol share of swap fees (ceiling 5000)
//   --label <name>            market label (default: the series label)
//   --seed-split <USTRY>      USTRY to split on the series for the pool's PT leg (e.g. 350)
//   --seed-side <USTRY>       raw USTRY for the pool's other leg (e.g. 350)
//   --handoff-admin <G…>      multisig to propose as market admin after verification
//   --redeploy                abandon a market someone else seeded first and create a fresh one
//
// Seeding is part of the deploy (proper-test-of-ustry.md M-1). A first deposit at an extreme ratio
// would leave the pool unusable for good, so the market (v0.2.0) only opens an empty pool with the
// admin's signature: the admin funds the seed. The PT is split *before* `initialize`, so our
// `add_liquidity` follows it directly. If the pool is somehow not empty (an older market build),
// the script stops and says so; re-run with --redeploy.
// Mainnet requires the seed flags and --handoff-admin (or --no-seed / --single-key-admin).
//
// Resumable: steps are journalled privately under ~/.spield before the next starts. The result is
// verified on chain, then written to frontend/src/lib/ustry-market-<network>-<label>.json, which
// the app attaches to the matching series by address.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { address, client, i128, json, keypair, multisigReport, u32 } from './ustry_v2.mjs';

const SCALAR_12 = 1_000_000_000_000n;
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const network = process.argv[2];
const arg = (n, f) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : f;
};
const flag = (n) => process.argv.includes(`--${n}`);
const adminKey = arg('admin');
const treasury = arg('treasury');
const seriesLabel = arg('series-label');
const label = arg('label', seriesLabel);
const scalarRoot = BigInt(arg('scalar-root', '160')) * SCALAR_12;
const lnFeeRoot = (BigInt(arg('fee-root-bps', '10')) * SCALAR_12) / 10_000n;
const initialApy = (BigInt(arg('apy-bps', '350')) * SCALAR_12) / 10_000n;
const treasuryShareBps = Number(arg('treasury-share-bps', '2000'));

if (!adminKey || !treasury || !seriesLabel)
  throw new Error('--admin, --treasury and --series-label are required');
if (!/^[GC][A-Z2-7]{55}$/.test(treasury)) throw new Error('--treasury must be a G… or C… address');
if (network === 'mainnet' && !flag('confirm-mainnet'))
  throw new Error('Mainnet deploys spend real XLM: pass --confirm-mainnet once you have reviewed the plan');
if (lnFeeRoot > SCALAR_12 / 20n) throw new Error('--fee-root-bps above the 500 bps on-chain ceiling');
if (!(treasuryShareBps >= 0 && treasuryShareBps <= 5_000)) throw new Error('--treasury-share-bps must be 0…5000');

/** "350" or "12.5" USTRY → token units (7 decimals). */
function units(v, name) {
  if (!/^\d+(\.\d{1,7})?$/.test(v ?? '')) throw new Error(`--${name} must be a USTRY amount like 350 or 12.5`);
  const [w, f = ''] = v.split('.');
  const n = BigInt(w) * 10_000_000n + BigInt((f + '0000000').slice(0, 7));
  if (n <= 0n) throw new Error(`--${name} must be positive`);
  return n;
}
const seeding = !!(arg('seed-split') || arg('seed-side'));
const seedSplit = seeding ? units(arg('seed-split'), 'seed-split') : 0n;
const seedSide = seeding ? units(arg('seed-side'), 'seed-side') : 0n;
if (network === 'mainnet' && !seeding && !flag('no-seed'))
  throw new Error('Mainnet seeds in the same run: pass --seed-split and --seed-side (or --no-seed)');
const handoff = arg('handoff-admin');
if (handoff && !/^G[A-Z2-7]{55}$/.test(handoff)) throw new Error('--handoff-admin must be a G… account');
if (network === 'mainnet' && !handoff && !flag('single-key-admin'))
  throw new Error('Mainnet needs --handoff-admin <multisig G…> (or --single-key-admin to accept the risk)');

const c = client(network);
const p = c.profile;
const admin = keypair(adminKey);
// Opening the pool needs the admin's signature (market M-1 fix), so the admin is the seeder.
if (arg('seeder')) throw new Error('--seeder is gone: the market admin must fund the opening deposit');
const seeder = seeding ? admin : null;
if (handoff) {
  const report = multisigReport(await c.account(handoff));
  console.log(`handoff admin ${handoff}: ${report.reason}`);
  if (!report.ok && network === 'mainnet')
    throw new Error(`--handoff-admin is not a usable multisig: ${report.reason}`);
}

// The series this market binds to, exactly as the app knows it.
const seriesFile = path.join(root, `../../frontend/src/lib/ustry-v2-${network}-${seriesLabel}.json`);
if (!fs.existsSync(seriesFile)) throw new Error(`No series deployment at ${seriesFile}`);
const s = JSON.parse(fs.readFileSync(seriesFile, 'utf8'));
if (s.network !== network || s.version !== 2) throw new Error('Series file is not a v2 series on this network');

const journalDir = path.join(os.homedir(), '.spield');
fs.mkdirSync(journalDir, { recursive: true, mode: 0o700 });
const journalFile = path.join(journalDir, `ustry-market-${network}-${label}.json`);
const j = fs.existsSync(journalFile) ? JSON.parse(fs.readFileSync(journalFile, 'utf8')) : {};
const save = () => fs.writeFileSync(journalFile, json(j), { mode: 0o600 });

const wasm = path.join(root, 'target/wasm32v1-none/release/spield_ustry_market.wasm');
if (!fs.existsSync(wasm))
  throw new Error('Build spield_ustry_market first: cargo build --release --target wasm32v1-none -p spield-ustry-market');
const wasmHash = createHash('sha256').update(fs.readFileSync(wasm)).digest('hex');

// ---------------------------------------------------------------- preflight
const now = await c.ledgerTime();
if (s.expiry <= now + 86_400) throw new Error('Series expires within a day: nothing worth trading');
const cfg = await c.view(s.series, 'config');
if (cfg.tokens.join() !== [s.receipt, s.pt, s.yt].join() || cfg.asset !== s.asset || cfg.asset !== p.asset)
  throw new Error('On-chain series identity differs from the series file');
// Every fee-bearing trade pays the treasury in USTRY. A classic account needs a trustline, or every
// such trade fails; refuse to deploy into that.
if (treasury.startsWith('G')) {
  const [code, issuer] = String(await c.view(s.asset, 'name')).split(':');
  const horizon = network === 'testnet' ? 'https://horizon-testnet.stellar.org' : 'https://horizon.stellar.org';
  const acct = await fetch(`${horizon}/accounts/${treasury}`).then((r) => (r.ok ? r.json() : null));
  const line = acct?.balances?.find((b) => b.asset_code === code && b.asset_issuer === issuer);
  if (!line) throw new Error(`Treasury ${treasury} has no ${code} trustline; add one or use a contract address`);
  if (line.is_authorized === false) throw new Error(`Treasury ${treasury}'s ${code} trustline is not authorized`);
}
if (seeding && !j.seedFace) {
  const st = await c.view(s.series, 'status');
  if (!st.entry_open) throw new Error('Series entry is closed (stale/drawdown NAV, paused or capped): cannot split the seed now');
  const used = BigInt(st.state.receipts) + BigInt(st.state.backing);
  if (used + seedSplit > BigInt(cfg.cap)) throw new Error(`Seed split would exceed the series cap (${used} + ${seedSplit} > ${cfg.cap})`);
  const held = BigInt(await c.view(s.asset, 'balance', [address(seeder.publicKey())]));
  if (held < seedSplit + seedSide) throw new Error(`Seeder holds ${held} USTRY units; the seed needs ${seedSplit + seedSide}`);
}

// ---------------------------------------------------------------- deploy + initialize
if (flag('redeploy') && j.market) {
  // The previous market was seeded by someone else (or is otherwise unusable). Keep it on record,
  // keep the split PT/YT and the installed WASM, and start a fresh market.
  j.abandoned = [...(j.abandoned ?? []), j.market];
  delete j.market;
  delete j.initialized;
  delete j.seeded;
  save();
  console.log(`abandoned ${j.abandoned.at(-1)}; creating a fresh market`);
}
// 1. Split the seed PT first, so nothing but add_liquidity has to follow initialize.
if (seeding && !j.seedFace) {
  const r = await c.send(seeder, s.series, 'deposit_split', [
    address(seeder.publicKey()), i128(seedSplit), i128(0n),
  ]);
  j.seedFace = String(r.value);
  save();
  console.log(`seed split: ${seedSplit} USTRY -> ${j.seedFace} PT + YT face (${r.hash})`);
}
// Deployed with the SDK (no Stellar CLI needed): install the WASM, then instantiate it.
if (!j.wasmInstalled) {
  const installed = await c.upload(admin, fs.readFileSync(wasm));
  if (installed !== wasmHash) throw new Error(`upload: chain hash ${installed} != local ${wasmHash}`);
  j.wasmInstalled = installed;
  save();
}
if (!j.market) {
  j.market = await c.create(admin, wasmHash, [address(admin.publicKey()), address(treasury)]);
  save();
  console.log(`market: ${j.market}`);
}
if (!j.initialized) {
  const r = await c.send(admin, j.market, 'initialize', [
    address(s.series), i128(scalarRoot), i128(lnFeeRoot), i128(initialApy), u32(treasuryShareBps),
  ]);
  console.log(`initialize: ${r.hash}`);
  j.initialized = true;
  save();
}
// 2. Seed in the very next transaction. A pool that is no longer empty was seeded by someone else.
let seededNow = false;
if (seeding && !j.seeded) {
  const [ptRes, asRes] = (await c.view(j.market, 'reserves')).map(BigInt);
  const shares = BigInt(await c.view(j.market, 'total_shares'));
  if (ptRes !== 0n || asRes !== 0n || shares !== 0n)
    throw new Error(
      `Market ${j.market} already holds liquidity (PT ${ptRes}, USTRY ${asRes}) that is not ours. ` +
        'A first deposit at a hostile ratio bricks the pool for good (M-1). Do not publish it; ' +
        're-run with --redeploy. The seed PT/YT stay in the seeder wallet and are reused.',
    );
  const r = await c.send(seeder, j.market, 'add_liquidity', [
    address(seeder.publicKey()), i128(j.seedFace), i128(seedSide), i128(0n),
  ]);
  j.seeded = { shares: String(r.value), hash: r.hash, side: seedSide.toString() };
  seededNow = true;
  save();
  console.log(`seeded: ${j.seedFace} PT + ${seedSide} USTRY -> ${r.value} LP shares (${r.hash})`);
}

// ---------------------------------------------------------------- verify on chain
const m = j.market;
const v = (method) => c.view(m, method);
const apy = BigInt(await v('implied_apy'));
const marketAdmin = await v('admin');
const checks = {
  // A re-run after the multisig accepted sees the multisig as admin.
  admin: marketAdmin === admin.publicKey() || (!!handoff && marketAdmin === handoff),
  // The market runs exactly the WASM built here (M-3).
  code: (await c.contractInfo(m)).wasmHash === wasmHash,
  treasury: (await v('treasury')) === treasury,
  series: (await v('series')) === s.series,
  pt: (await v('pt_token')) === s.pt,
  yt: (await v('yt_token')) === s.yt,
  asset: (await v('asset_token')) === s.asset,
  expiry: Number(await v('expiry')) === s.expiry,
  scalarRoot: BigInt(await v('scalar_root')) === scalarRoot,
  feeRoot: BigInt(await v('ln_fee_root')) === lnFeeRoot,
  treasuryShare: Number(await v('treasury_fee_share_bps')) === treasuryShareBps,
  // ln/exp round trip in fixed point: within 1e-9.
  openingRate: (apy > initialApy ? apy - initialApy : initialApy - apy) < SCALAR_12 / 1_000_000_000n,
  notPaused: (await v('is_paused')) === false,
  custody: (await v('custody_ok')) === true,
};
// Only meaningful in the run that seeded: later trades move both the reserves and the price.
if (seededNow) {
  const [ptRes, asRes] = (await v('reserves')).map(BigInt);
  checks.seedReserves = ptRes === BigInt(j.seedFace) && asRes === seedSide;
  // PT must open at (1 + apy)^-years, whatever the seed ratio (the curve's anchor is dynamic).
  const years = (s.expiry - (await c.ledgerTime())) / (365 * 86_400);
  const target = (1 + Number(initialApy) / Number(SCALAR_12)) ** -years;
  const ptPrice = Number(BigInt(await v('pt_price'))) / Number(SCALAR_12);
  checks.openingPtPrice = Math.abs(ptPrice - target) / target < 1e-4;
  console.log(`opening PT price ${ptPrice.toFixed(6)} (target ${target.toFixed(6)})`);
}
console.log(json({ checks }));
if (!Object.values(checks).every(Boolean)) throw new Error('On-chain verification failed');

// Hand the market to the multisig. It gains nothing until it calls accept_admin itself.
if (handoff && marketAdmin !== handoff) {
  if ((await v('pending_admin')) !== handoff) {
    const r = await c.send(admin, m, 'propose_admin', [address(handoff)]);
    console.log(`propose_admin(${handoff}): ${r.hash}`);
  }
  j.handoff = handoff;
  save();
}

const out = {
  network,
  label,
  series: s.series,
  market: m,
  scalarRoot: scalarRoot.toString(),
  lnFeeRoot: lnFeeRoot.toString(),
  initialApy: initialApy.toString(),
  treasury,
  treasuryShareBps,
  ...(j.seeded ? { seed: { ptFace: j.seedFace, ustry: j.seeded.side, shares: j.seeded.shares } } : {}),
  ...(handoff ? { adminHandoff: handoff } : {}),
  wasm: { market: wasmHash },
};
const dest = path.join(root, `../../frontend/src/lib/ustry-market-${network}-${label}.json`);
fs.writeFileSync(dest, json(out) + '\n');
console.log(`verified; wrote ${dest}`);
if (!j.seeded) console.log('Not seeded: split USTRY for PT on the series, then add_liquidity(PT, USTRY) immediately.');
if (handoff && marketAdmin !== handoff)
  console.log(`Next: node ustry_admin_accept.mjs ${network} --contract ${m} --admin ${handoff}`);
