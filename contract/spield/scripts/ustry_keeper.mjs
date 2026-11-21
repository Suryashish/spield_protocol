#!/usr/bin/env node
// USTRY v2 keeper — the "relayer" mainnet does not have (proper-test-of-ustry.md §8, MN-H1).
//
// Mainnet series read RedStone directly, so no NAV needs publishing. But the series' stored state
// only moves when someone calls `sync()` (or trades), and RedStone keeps only its last ~10 prints
// (~3.5 days). If nobody folds the feed before those prints roll off, or finalizes soon after
// expiry, YT holders lose the whole term's yield to PT holders. Measured: finalizing 1–4 days after
// expiry paid YT in full; 5+ days after paid 0.
//
// Each run, for every v2 series (and its market, if any):
//   * `sync()` when the stored state lags the feed            (permissionless, cents)
//   * `finalize()` as soon as `status().finalizable` is true   (permissionless, once)
//   * health checks; any failure makes the run exit 1, so the scheduler's alert is the alarm:
//       - expired for longer than --finalize-alert-hours and still not finalized
//       - still not synced after this run, or stored NAV older than --sync-alert-hours
//       - feed NAV older than the series' max_age (new entry is closed)
//       - series USTRY custody < receipts + backing (clawback / freeze), market custody_ok false
//       - admin is not --expect-admin (the multisig) — catches a missed or reverted handoff
//       - RedStone's SEP-40 code hash differs from the pinned one, or its instance TTL is short
//       - series, claim tokens or market no longer run the code in their deploy record, or an
//         upgrade or a market fee change is scheduled (the 24h+ timelock is the window to review it)
//
// The keeper key only pays fees. It must NOT be an admin of anything; the script refuses if it is.
//
//   node ustry_keeper.mjs mainnet --key env:USTRY_KEEPER_SECRET [--expect-admin G…] [--dry-run]
//                         [--series C…,C…] [--finalize-alert-hours 24] [--sync-alert-hours 30]
//                         [--ttl-alert-days 7]
//
// Series are discovered from frontend/src/lib/ustry-v2-<network>-*.json (what the app lists), plus
// any given with --series. Markets from frontend/src/lib/ustry-market-<network>-*.json.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { address, client, keypair, stellarAsset, u32 } from './ustry_v2.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const lib = path.resolve(here, '../../../frontend/src/lib');
const network = process.argv[2];
const arg = (n, f) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : f;
};
const dryRun = process.argv.includes('--dry-run');
const keySpec = arg('key', process.env.USTRY_KEEPER_SECRET ? 'env:USTRY_KEEPER_SECRET' : null);
const expectAdmin = arg('expect-admin', process.env.USTRY_EXPECT_ADMIN || null);
const finalizeAlert = Number(arg('finalize-alert-hours', '24')) * 3600;
const syncAlert = Number(arg('sync-alert-hours', '30')) * 3600;
const ttlAlertLedgers = Number(arg('ttl-alert-days', '7')) * 17_280;
if (!['testnet', 'mainnet'].includes(network)) throw new Error('usage: ustry_keeper.mjs <testnet|mainnet> …');
if (!keySpec && !dryRun) throw new Error('--key (or USTRY_KEEPER_SECRET) is required; use --dry-run to preview');

const c = client(network);
const p = c.profile;
const kp = keySpec ? keypair(keySpec) : null;

const files = fs.existsSync(lib) ? fs.readdirSync(lib) : [];
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(lib, f), 'utf8'));
const seriesList = new Map();
const records = new Map(); // series → its deploy record (addresses + built WASM hashes)
for (const f of files.filter((f) => f.startsWith(`ustry-v2-${network}-`) && f.endsWith('.json'))) {
  const s = readJson(f);
  if (s.version === 2 && s.network === network) {
    seriesList.set(s.series, s.label ?? f);
    records.set(s.series, s);
  }
}
for (const id of (arg('series', '') || '').split(',').filter(Boolean)) seriesList.set(id, id.slice(0, 8));
const markets = new Map();
const marketRecords = new Map();
for (const f of files.filter((f) => f.startsWith(`ustry-market-${network}-`) && f.endsWith('.json'))) {
  const m = readJson(f);
  if (m.network === network && m.market) {
    markets.set(m.series, m.market);
    marketRecords.set(m.series, m);
  }
}

/** Alert if a contract no longer runs the code its deploy record says (M-3: swapped or
 *  silently upgraded code). After a deliberate, timelocked upgrade, update the record. */
async function checkCode(label, contract, expected) {
  if (!expected) return;
  const { wasmHash } = await c.contractInfo(contract);
  if (wasmHash !== expected) problem(label, `code is ${wasmHash}, deploy record says ${expected}`);
}

const problems = [];
const problem = (label, msg) => {
  problems.push(`${label}: ${msg}`);
  console.error(`ALERT ${label}: ${msg}`);
};
const hours = (s) => `${(s / 3600).toFixed(1)}h`;

async function submit(label, contract, method) {
  if (dryRun) {
    console.log(`  [dry-run] would call ${method}()`);
    return null;
  }
  const r = await c.send(kp, contract, method, []);
  console.log(`  ${method}(): ${r.hash}`);
  return r;
}

async function keepSeries(series, label) {
  console.log(`series ${label} ${series}`);
  const cfg = await c.view(series, 'config');
  if (kp && kp.publicKey() === cfg.admin)
    throw new Error(`The keeper key is ${label}'s admin. Use a separate fee-paying key.`);
  const now = await c.ledgerTime();
  let status = await c.view(series, 'status');
  let state = await c.view(series, 'state');
  const expiry = Number(cfg.expiry);

  if (!state.finalized) {
    if (now >= expiry && status.finalizable) {
      // Freeze the split while RedStone still retains the last pre-expiry prints.
      await submit(label, series, 'finalize');
    } else if (!status.synced) {
      // Before expiry this keeps claims current; after expiry (before a post-expiry print) it
      // folds the last pre-expiry prints before they roll out of RedStone's short history.
      await submit(label, series, 'sync');
    }
    if (!dryRun) {
      status = await c.view(series, 'status');
      state = await c.view(series, 'state');
    }
  }

  const feedAge = now - Number(status.state.last_observation.timestamp);
  const storedAge = now - Number(state.last_observation.timestamp);
  console.log(
    `  finalized=${state.finalized} synced=${status.synced} oracle_ok=${status.oracle_ok} ` +
      `entry_open=${status.entry_open} high_water=${state.high_water} stored NAV ${hours(storedAge)} old, feed ${hours(feedAge)} old`,
  );

  if (!state.finalized) {
    if (now >= expiry + finalizeAlert)
      problem(label, `expired ${hours(now - expiry)} ago and not finalized (YT yield at risk; finalizable=${status.finalizable})`);
    if (!dryRun && !status.synced) problem(label, 'still not synced after this run');
    if (now < expiry && storedAge > syncAlert && !dryRun)
      problem(label, `stored NAV is ${hours(storedAge)} old`);
    if (!status.oracle_ok) problem(label, 'NAV feed unreadable or failing validation (entry closed; exits unaffected)');
    else if (now < expiry && feedAge > Number(cfg.max_age))
      problem(label, `feed NAV is ${hours(feedAge)} old, over max_age ${hours(Number(cfg.max_age))} (entry closed)`);
  }
  const held = BigInt(await c.view(cfg.asset, 'balance', [address(series)]));
  const owed = BigInt(state.receipts) + BigInt(state.backing);
  if (held < owed) problem(label, `custody short: holds ${held}, owes ${owed} (clawback or freeze; payouts frozen)`);
  if (expectAdmin && cfg.admin !== expectAdmin) problem(label, `admin is ${cfg.admin}, expected ${expectAdmin}`);
  if (cfg.paused) console.log('  note: series paused for new exposure (exits open)');
  const rec = records.get(series);
  if (rec?.wasm) {
    await checkCode(label, series, rec.wasm.series);
    for (const [kind, id] of cfg.tokens.entries()) await checkCode(`${label} token${kind}`, id, rec.wasm.token);
    if ([rec.receipt, rec.pt, rec.yt].join() !== cfg.tokens.join())
      problem(label, 'bound claim tokens differ from the deploy record');
    const pending = await c.view(series, 'pending_upgrade');
    if (pending) problem(label, `an upgrade is scheduled (eta ${pending.eta}): review it before it can apply`);
  }

  const market = markets.get(series);
  if (market) {
    const custody = await c.view(market, 'custody_ok');
    const madmin = await c.view(market, 'admin');
    const paused = await c.view(market, 'is_paused');
    console.log(`  market ${market}: custody_ok=${custody} paused=${paused}`);
    if (!custody) problem(`${label} market`, 'pool holds less than its reserves (clawback): trading frozen');
    if (expectAdmin && madmin !== expectAdmin) problem(`${label} market`, `admin is ${madmin}, expected ${expectAdmin}`);
    await checkCode(`${label} market`, market, marketRecords.get(series)?.wasm?.market);
    const mpending = await c.view(market, 'pending_upgrade');
    if (mpending) problem(`${label} market`, `an upgrade is scheduled (eta ${mpending.eta}): review it before it can apply`);
    // Fee changes are timelocked too (ustry-fixes-2026-11-17.md #6); markets built before that
    // have no such view, hence the catch.
    const fees = await c.view(market, 'pending_fee_params').catch(() => null);
    if (fees)
      problem(
        `${label} market`,
        `a fee change is scheduled (fee root ${fees.ln_fee_root}, treasury ${fees.treasury_fee_share_bps} bps, eta ${fees.eta})`,
      );
  }
  return cfg.oracle;
}

async function checkOracle(oracle) {
  const info = await c.contractInfo(oracle);
  const left = info.liveUntil - info.latest;
  console.log(`oracle ${oracle}: wasm ${info.wasmHash.slice(0, 12)}…, instance TTL ${(left / 17_280).toFixed(1)} days`);
  if (p.oracleWasm && info.wasmHash !== p.oracleWasm)
    problem('oracle', `code changed: ${info.wasmHash} (pinned ${p.oracleWasm}). Review before relying on it.`);
  if (left < ttlAlertLedgers)
    problem('oracle', `instance TTL is ${(left / 17_280).toFixed(1)} days; extend it (ExtendFootprintTTL is permissionless) or ask the provider`);
  const records = await c.view(oracle, 'prices', [stellarAsset(p.asset), u32(32)]).catch(() => null);
  if (records?.length) {
    const span = Number(records.at(-1).timestamp) - Number(records[0].timestamp);
    console.log(`  feed retains ${records.length} records over ${hours(span)}`);
  }
}

if (seriesList.size === 0) {
  console.log(`No ${network} USTRY v2 series deployed yet (no ustry-v2-${network}-*.json). Nothing to keep.`);
  process.exit(0);
}
const oracles = new Set();
for (const [series, label] of seriesList) {
  try {
    oracles.add(await keepSeries(series, label));
  } catch (e) {
    problem(label, e.message);
  }
}
for (const oracle of oracles) {
  try {
    await checkOracle(oracle);
  } catch (e) {
    problem('oracle', e.message);
  }
}
if (problems.length) {
  console.error(`\n${problems.length} problem(s):\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
console.log('ok');
