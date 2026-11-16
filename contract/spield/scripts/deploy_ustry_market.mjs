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
//
// Resumable: steps are journalled privately under ~/.spield before the next starts. The result is
// verified on chain, then written to frontend/src/lib/ustry-market-<network>-<label>.json, which
// the app attaches to the matching series by address. Seeding liquidity is a separate, funded step.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { address, client, i128, json, keypair, u32 } from './ustry_v2.mjs';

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

const c = client(network);
const p = c.profile;
const admin = keypair(adminKey);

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
if (!fs.existsSync(wasm)) throw new Error('Build spield_ustry_market first: stellar contract build');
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

// ---------------------------------------------------------------- deploy + initialize
if (!j.market) {
  const out = execFileSync(
    'stellar',
    [
      'contract', 'deploy', '--wasm', wasm, '--source-account', adminKey,
      '--rpc-url', p.rpc, '--network-passphrase', p.passphrase, '--',
      '--admin', admin.publicKey(), '--treasury', treasury,
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
  ).trim().split('\n').at(-1);
  if (!/^C[A-Z2-7]{55}$/.test(out)) throw new Error(`market: unexpected deploy output ${out}`);
  j.market = out;
  save();
  console.log(`market: ${out}`);
}
if (!j.initialized) {
  const r = await c.send(admin, j.market, 'initialize', [
    address(s.series), i128(scalarRoot), i128(lnFeeRoot), i128(initialApy), u32(treasuryShareBps),
  ]);
  console.log(`initialize: ${r.hash}`);
  j.initialized = true;
  save();
}

// ---------------------------------------------------------------- verify on chain
const m = j.market;
const v = (method) => c.view(m, method);
const apy = BigInt(await v('implied_apy'));
const checks = {
  admin: (await v('admin')) === admin.publicKey(),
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
console.log(json({ checks }));
if (!Object.values(checks).every(Boolean)) throw new Error('On-chain verification failed');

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
  wasm: { market: wasmHash },
};
const dest = path.join(root, `../../frontend/src/lib/ustry-market-${network}-${label}.json`);
fs.writeFileSync(dest, json(out) + '\n');
console.log(`verified; wrote ${dest}`);
console.log('Next: seed liquidity — split USTRY for PT on the series, then add_liquidity(PT, USTRY).');
