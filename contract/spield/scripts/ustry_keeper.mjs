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
//       - RedStone's SEP-40 code hash differs from the pinned one, or the USTRY feed mapping or the
//         instance owner differs from the recorded values (the owner can repoint the feed with no
//         code change and no timelock), or its lastprice is more than 0.5% from Etherfuse's NAV
//       - the admin account (--expect-admin) is not a safe multisig: medium AND high threshold
//       - series, claim tokens or market no longer run the code in their deploy record, or an
//         upgrade or a market fee change is scheduled (the 24h+ timelock is the window to review it)
//
// It also keeps the contracts alive. Extending an entry's TTL (ExtendFootprintTTL) is permissionless.
// Every tracked entry (the series, claim tokens and market: instance entries and code entries; plus
// RedStone's wrapper instance, code and USTRY mapping entry) with less than --ttl-extend-days (14)
// left is extended to --ttl-extend-to-days (21), ONE TRANSACTION PER ENTRY, so a fee cap skips only
// what does not fit. Order: our own entries first, then RedStone's; within each, the lowest TTL
// first. The total spend per run is capped by --max-extend-fee-xlm (15); an entry that does not fit
// the rest of the cap is lifted by fewer days instead (rent is linear), and the next run lifts it
// further. Every run reports what was extended, what was skipped and why, and the fee. An entry under --ttl-alert-days (7) that was not
// extended is an alert (red run), whatever the reason (cap, failure or --dry-run).
//
// What it costs (measured with --dry-run --measure on 2026-11-22, mainnet fees): rent is paid per
// day of life, so the monthly bill does not depend on the thresholds, only on the entries. CODE
// entries are almost all of it: a WASM costs roughly 0.17 XLM/day at 13 KB (RedStone's wrapper),
// 0.28 at 43 KB (a series-sized contract), and more than that for the big market WASM (104 KB,
// about 0.8 XLM/day extrapolated from testnet); instance and mapping entries cost 0.0003 to 0.002
// XLM/day each. Per month at today's fees: series code ~8 XLM, claim-token code ~5, market code
// ~23 to 37 (the market WASM alone is over half of the bill; rent is not simply proportional to
// size, so re-measure once it is deployed), instances ~0.2, RedStone's three entries ~5; about 40
// to 55 XLM a month in all. Code entries are shared by hash, so a second series that
// runs the same WASMs adds only its instance entries (~0.01 XLM/day). Fund the keeper with about
// 60 XLM and top it up monthly; re-measure with `--dry-run --measure` after any deploy.
//
// On mainnet the expected admin (--expect-admin or USTRY_EXPECT_ADMIN) is mandatory as soon as one
// series is known (a deploy record, or --series). Before the first mainnet series there is no admin
// to compare against: the keeper prints a note and keeps checking the oracle. A series that was
// requested (--series) but has no deploy record fails the run.
//
// The keeper key only pays fees. It must NOT be an admin of anything; the script refuses if it is.
//
//   node ustry_keeper.mjs mainnet --key env:USTRY_KEEPER_SECRET [--expect-admin G…] [--dry-run]
//                         [--series C…,C…] [--finalize-alert-hours 24] [--sync-alert-hours 30]
//                         [--ttl-alert-days 7] [--ttl-extend-days 14] [--ttl-extend-to-days 21]
//                         [--max-extend-fee-xlm 15] [--require-series] [--measure (with --dry-run)]
//
// Series are discovered from frontend/src/lib/ustry-v2-<network>-*.json (what the app lists), plus
// any given with --series. Markets from frontend/src/lib/ustry-market-<network>-*.json. The
// directory can be overridden with USTRY_KEEPER_LIB (tests use it).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  feeViewSeverity,
  graceFinalizeNeedsSync,
  capacityWarnings,
  isMissingViewError,
  fetchIssuerNav,
  navDeviation,
  pendingUpgradeProblems,
  readRedstone,
  redstoneConfigProblems,
  requireExpectAdmin,
} from './ustry_guards.mjs';
import {
  buildExtendTx,
  codeKey,
  extendToLedgers,
  extendWithinCap,
  feeByKind,
  instanceKey,
  keyId,
  measureExtendTo,
  perThirtyDays,
  readEntryTtl,
  simAccount,
  stroopsToXlm,
  ttlDecision,
  xlmToStroops,
} from './ustry_ttl.mjs';
import { address, client, keypair, multisigReport, stellarAsset, u32 } from './ustry_v2.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const lib = process.env.USTRY_KEEPER_LIB ? path.resolve(process.env.USTRY_KEEPER_LIB) : path.resolve(here, '../../../frontend/src/lib');
const network = process.argv[2];
const arg = (n, f) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : f;
};
const dryRun = process.argv.includes('--dry-run');
const keySpec = arg('key', process.env.USTRY_KEEPER_SECRET ? 'env:USTRY_KEEPER_SECRET' : null);
const finalizeAlert = Number(arg('finalize-alert-hours', '24')) * 3600;
const syncAlert = Number(arg('sync-alert-hours', '30')) * 3600;
const ttlAlertDays = Number(arg('ttl-alert-days', '7'));
const ttlExtendDays = Number(arg('ttl-extend-days', '14'));
const ttlExtendToDays = Number(arg('ttl-extend-to-days', '21'));
const maxExtendFee = xlmToStroops(arg('max-extend-fee-xlm', '15'));
const measure = process.argv.includes('--measure');
const requireSeries = process.argv.includes('--require-series') || process.env.USTRY_REQUIRE_SERIES === '1';
if (!['testnet', 'mainnet'].includes(network)) throw new Error('usage: ustry_keeper.mjs <testnet|mainnet> …');
if (!(ttlExtendToDays > ttlExtendDays)) throw new Error('--ttl-extend-to-days must be larger than --ttl-extend-days, or an extension never lifts an entry out of the due window');
if (measure && !dryRun) throw new Error('--measure only simulates; use it with --dry-run');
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

// Mandatory on mainnet once a series exists (USTRY-ISSUES.md #15a): without it the admin-hijack check
// silently never runs. Before the first mainnet series there is no admin to check yet.
const expectAdmin = requireExpectAdmin(network, arg('expect-admin', process.env.USTRY_EXPECT_ADMIN || null), {
  seriesExist: seriesList.size > 0,
});
if (!expectAdmin && network === 'mainnet')
  console.log('note: no mainnet series is known yet, so there is no admin to check. USTRY_EXPECT_ADMIN (the multisig G…) becomes mandatory once one exists.');

const problems = [];
const problem = (label, msg) => {
  problems.push(`${label}: ${msg}`);
  console.error(`ALERT ${label}: ${msg}`);
};
// Reported but does not fail the run. In GitHub Actions it also shows as a yellow annotation.
const warnings = [];
const warning = (label, msg) => {
  warnings.push(`${label}: ${msg}`);
  console.warn(process.env.GITHUB_ACTIONS ? `::warning::${label}: ${msg}` : `WARNING ${label}: ${msg}`);
};
const hours = (s) => `${(s / 3600).toFixed(1)}h`;

// ---------------------------------------------------------------- TTLs
// Every entry the keeper keeps alive, per group. The RedStone group is paid for by us but is not
// ours: extending it is permissionless and the code, mapping and owner checks are unaffected.
const ttlGroups = { redstone: [], ours: [] };
const infoCache = new Map();
const codeCache = new Map();
const getInfo = async (id) => {
  if (!infoCache.has(id)) infoCache.set(id, await c.contractInfo(id));
  return infoCache.get(id);
};
/** Track a contract's instance entry and its code entry for TTL upkeep. Returns the code hash. */
async function trackContract(group, label, contract) {
  const info = await getInfo(contract);
  ttlGroups[group].push({ group, kind: 'instance', label: `${label} instance`, key: instanceKey(contract), liveUntil: info.liveUntil, latest: info.latest });
  if (!codeCache.has(info.wasmHash)) codeCache.set(info.wasmHash, await readEntryTtl(c.server, codeKey(info.wasmHash)));
  const code = codeCache.get(info.wasmHash);
  if (!code.exists) problem(label, `code entry ${info.wasmHash.slice(0, 12)}… is not on chain (archived): restore it`);
  else if (!ttlGroups[group].some((e) => e.codeHash === info.wasmHash))
    ttlGroups[group].push({ group, kind: 'code', label: `${label} code ${info.wasmHash.slice(0, 8)}…`, codeHash: info.wasmHash, key: codeKey(info.wasmHash), liveUntil: code.liveUntil, latest: code.latest });
  return info.wasmHash;
}

/** Submit a signed transaction and wait for it. Never replays an uncertain send. */
async function submitSigned(tx) {
  const sent = await c.server.sendTransaction(tx);
  if (!['PENDING', 'DUPLICATE'].includes(sent.status)) throw new Error(`not accepted (${sent.status})`);
  for (let n = 0; n < 40; n++) {
    const r = await c.server.getTransaction(sent.hash);
    if (r.status === 'SUCCESS') return sent.hash;
    if (r.status === 'FAILED') throw new Error(`transaction ${sent.hash} failed`);
    await new Promise((res) => setTimeout(res, 1500));
  }
  throw new Error(`${sent.hash} still unconfirmed: check it before retrying`);
}

const pause = () => new Promise((res) => setTimeout(res, 400)); // be gentle with a rate-limited RPC
const kindWidth = 8;

/**
 * Report every tracked entry's TTL, then extend the due ones (under --ttl-extend-days) to
 * --ttl-extend-to-days, one ExtendFootprintTTL per entry: ours first, RedStone's second, lowest TTL
 * first within each, all under one --max-extend-fee-xlm budget. With --dry-run it only simulates.
 * Prints what was extended, skipped (and why) and the fee; an entry under --ttl-alert-days that was
 * not extended is an alert.
 */
async function keepAlive() {
  const all = [...ttlGroups.ours, ...ttlGroups.redstone];
  if (!all.length) return;
  const extendTo = extendToLedgers(ttlExtendToDays);
  console.log(`ttl: extend when under ${ttlExtendDays} days, to ${ttlExtendToDays} days; ours first, lowest TTL first; per-run cap ${stroopsToXlm(maxExtendFee)} XLM`);
  for (const e of all) {
    const d = ttlDecision({ liveUntil: e.liveUntil, latest: e.latest, thresholdDays: ttlExtendDays });
    console.log(`  ttl ${e.group.padEnd(8)} ${e.label}: ${d.missing ? 'not found' : `${d.days.toFixed(1)} days`}${d.needsExtend ? ' (due)' : ''}`);
  }
  const estimate = async (e, to) => {
    const source = !dryRun ? await c.server.getAccount(kp.publicKey()) : simAccount(p.reader);
    return buildExtendTx({ server: c.server, passphrase: p.passphrase, source, keys: [e.key], extendTo: to });
  };
  const submit = async (e, built) => {
    built.tx.sign(kp);
    return submitSigned(built.tx);
  };
  const { results, spent } = await extendWithinCap({ entries: all, thresholdDays: ttlExtendDays, capStroops: maxExtendFee, extendTo, estimate, submit, dryRun, pause });
  const fee = (r) => `${stroopsToXlm(r.fee)} XLM`;
  for (const r of results) {
    const where = `${r.entry.group} ${r.entry.label} (${r.entry.days.toFixed(1)} d left)`;
    const to = r.partialDays == null ? `to ${ttlExtendToDays} d` : `by only ${r.partialDays.toFixed(1)} d more (the cap could not cover ${ttlExtendToDays} d)`;
    if (r.status === 'extended') console.log(`  extended ${where} ${to}: fee up to ${fee(r)}, tx ${r.hash}`);
    else if (r.status === 'would-extend') console.log(`  [dry-run] would extend ${where} ${to}: fee up to ${fee(r)}; not submitted`);
    else if (r.status === 'skipped') console.warn(`  SKIPPED ${where}: ${r.reason}`);
    else console.warn(`  FAILED ${where}: ${r.reason}`);
    if (r.status === 'failed') problem(`ttl ${r.entry.group}`, `could not extend ${r.entry.label} (${r.reason})`);
  }
  const count = (st) => results.filter((r) => r.status === st).length;
  if (results.length) {
    console.log(
      `ttl summary: ${dryRun ? `${count('would-extend')} would be extended` : `${count('extended')} extended`}, ${count('skipped')} skipped over the cap, ${count('failed')} failed; ` +
        `${dryRun ? 'estimated' : 'budget used up to'} ${stroopsToXlm(spent)} XLM of the ${stroopsToXlm(maxExtendFee)} XLM cap`,
    );
    const kinds = [...feeByKind(results)].map(([k, v]) => `${k} ${stroopsToXlm(v)}`).join(', ');
    console.log(`ttl fee by kind (XLM, this extension): ${kinds}`);
  } else console.log('ttl: nothing is due');
  if (measure) await measureRent(all);
  // Still short after this run (dry run, cap hit or failure): alert once it is inside the alert window.
  const done = new Set(results.filter((r) => r.status === 'extended').map((r) => keyId(r.entry.key)));
  for (const e of all) {
    const d = ttlDecision({ liveUntil: e.liveUntil, latest: e.latest, thresholdDays: ttlAlertDays });
    if (d.needsExtend && !done.has(keyId(e.key)))
      problem(e.group === 'redstone' ? 'oracle' : e.label, `${e.label} has ${d.days.toFixed(1)} days of TTL left${dryRun ? ' (dry run: not extended)' : ''}; ExtendFootprintTTL is permissionless`);
  }
}

/** --dry-run --measure: simulate 30 more days of rent for each tracked entry, due or not, and print what drives the bill. */
async function measureRent(all) {
  console.log('\nmeasure: simulated rent for 30 more days of life, per entry (fees as of now; one transaction each)');
  const byKind = new Map();
  const seen = new Set();
  let total = 0n;
  for (const e of all) {
    if (seen.has(keyId(e.key))) continue;
    seen.add(keyId(e.key));
    const { extendTo: to, addedLedgers } = measureExtendTo(e, 30);
    try {
      await pause();
      const { fee } = await buildExtendTx({ server: c.server, passphrase: p.passphrase, source: simAccount(p.reader), keys: [e.key], extendTo: to });
      const month = perThirtyDays(fee, addedLedgers);
      if (month == null) {
        console.log(`  ${e.kind.padEnd(kindWidth)} ${e.label}: already at the network maximum TTL`);
        continue;
      }
      byKind.set(e.kind, (byKind.get(e.kind) ?? 0n) + month);
      total += month;
      console.log(`  ${e.kind.padEnd(kindWidth)} ${e.label}: ${stroopsToXlm(month)} XLM per 30 days (${stroopsToXlm(month / 30n)} per day)`);
    } catch (err) {
      console.warn(`  ${e.kind.padEnd(kindWidth)} ${e.label}: could not measure (${String(err.message).split('\n')[0]})`);
    }
  }
  console.log(`measure total: ${stroopsToXlm(total)} XLM per 30 days for ${seen.size} entries (${[...byKind].map(([k, v]) => `${k} ${stroopsToXlm(v)}`).join(', ')})`);
}

/** Alert if a contract no longer runs the code its deploy record says (M-3: swapped or
 *  silently upgraded code). After a deliberate, timelocked upgrade, update the record. */
async function checkCode(label, contract, expected) {
  if (!expected) return;
  const { wasmHash } = await getInfo(contract);
  if (wasmHash !== expected) problem(label, `code is ${wasmHash}, deploy record says ${expected}`);
}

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
      // On the grace path `finalize` does not read the oracle (by design, USTRY-ISSUES decision
      // 2), so fold any print that would move the payout first or YT loses it for good.
      if (graceFinalizeNeedsSync({ now, expiry, grace: cfg.grace, status, stored: state })) {
        console.log('  grace-path finalize: syncing first so the last prints reach YT');
        await submit(label, series, 'sync');
      }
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
  if (!state.finalized) {
    // Cap headroom (#11). A series built before separate caps has no `split_cap` view.
    let splitCap;
    try {
      splitCap = await c.view(series, 'split_cap');
    } catch (e) {
      splitCap = isMissingViewError(e.message) ? null : undefined;
      if (splitCap === undefined) warning(label, `could not read split_cap (${e.message}); cap headroom not checked`);
    }
    if (splitCap !== undefined) {
      console.log(`  caps: receipts ${state.receipts} / ${cfg.cap}` + (splitCap == null ? ' (one shared cap: receipts + backing)' : `, backing ${state.backing} / ${splitCap}`));
      for (const msg of capacityWarnings({ receipts: state.receipts, backing: state.backing, cap: cfg.cap, splitCap })) warning(label, msg);
    }
  }
  if (expectAdmin && cfg.admin !== expectAdmin) problem(label, `admin is ${cfg.admin}, expected ${expectAdmin}`);
  if (cfg.paused) console.log('  note: series paused for new exposure (exits open)');
  const rec = records.get(series);
  if (network === 'mainnet' && !rec)
    problem(label, `no deploy record (frontend/src/lib/ustry-v2-${network}-*.json lists no such series): its code, tokens and market cannot be verified`);
  if (rec?.wasm) {
    await checkCode(label, series, rec.wasm.series);
    for (const [kind, id] of cfg.tokens.entries()) await checkCode(`${label} token${kind}`, id, rec.wasm.token);
    if ([rec.receipt, rec.pt, rec.yt].join() !== cfg.tokens.join())
      problem(label, 'bound claim tokens differ from the deploy record');
  }
  // A scheduled upgrade is an alert whether or not a record exists (the 24h+ timelock is the review window).
  for (const msg of await pendingUpgradeProblems((id, m) => c.view(id, m), [{ label: 'series', contract: series }]))
    problem(label, `${msg}: review it before it can apply`);

  await trackContract('ours', label, series);
  for (const [kind, id] of cfg.tokens.entries()) await trackContract('ours', `${label} token${kind}`, id);

  const market = markets.get(series);
  if (market) {
    const custody = await c.view(market, 'custody_ok');
    const madmin = await c.view(market, 'admin');
    const paused = await c.view(market, 'is_paused');
    console.log(`  market ${market}: custody_ok=${custody} paused=${paused}`);
    if (!custody) problem(`${label} market`, 'pool holds less than its reserves (clawback): trading frozen');
    if (expectAdmin && madmin !== expectAdmin) problem(`${label} market`, `admin is ${madmin}, expected ${expectAdmin}`);
    await checkCode(`${label} market`, market, marketRecords.get(series)?.wasm?.market);
    for (const msg of await pendingUpgradeProblems((id, m) => c.view(id, m), [{ label: 'market', contract: market }]))
      problem(`${label} market`, `${msg}: review it before it can apply`);
    // Fee changes are timelocked too (ustry-fixes-2026-11-17.md #6). A market build without the
    // view cannot show one, which is itself an alert rather than silence (#15c).
    const fee = await c.view(market, 'pending_fee_params').then((value) => ({ value }), (e) => ({ error: e.message }));
    // On testnet a missing view is only a warning (see feeViewSeverity); mainnet stays strict.
    const feeFinding = feeViewSeverity(network, fee);
    if (feeFinding?.level === 'warning') warning(`${label} market`, feeFinding.msg);
    else if (feeFinding) problem(`${label} market`, feeFinding.msg);
    await trackContract('ours', `${label} market`, market);
  }
  return cfg.oracle;
}

async function checkOracle(oracle) {
  if (oracle !== p.oracle) {
    // A testnet series reads our own spield-ustry-nav feed: no RedStone checks apply.
    const info = await getInfo(oracle);
    console.log(`oracle ${oracle}: wasm ${info.wasmHash.slice(0, 12)}…`);
    await trackContract('ours', 'nav oracle', oracle);
    return;
  }
  const rs = await readRedstone(c);
  console.log(`oracle ${oracle}: wasm ${rs.wasmHash.slice(0, 12)}…, feed ${JSON.stringify(rs.mapping)}, owner ${rs.owner}`);
  for (const msg of redstoneConfigProblems(rs, p)) problem('oracle', msg);
  for (const [name, e] of [['instance', rs.instance], ['code entry', rs.code], ['USTRY mapping entry', rs.feed]]) {
    if (e.exists === false) problem('oracle', `the ${name} is not on chain (archived): anyone can restore it`);
    else ttlGroups.redstone.push({ group: 'redstone', kind: { instance: 'instance', 'code entry': 'code', 'USTRY mapping entry': 'mapping' }[name], label: `RedStone ${name}`, key: e.key, liveUntil: e.liveUntil, latest: e.latest });
  }
  const records = await c.view(oracle, 'prices', [stellarAsset(p.asset), u32(32)]).catch(() => null);
  if (records?.length) {
    const span = Number(records.at(-1).timestamp) - Number(records[0].timestamp);
    console.log(`  feed retains ${records.length} records over ${hours(span)}`);
  }
  // RedStone's owner can repoint the feed with no code change, so also compare the price with the
  // issuer's published NAV (#16). The mapping check above catches a repoint; this catches a bad print.
  if (p.navApi) {
    try {
      const last = await c.view(oracle, 'lastprice', [stellarAsset(p.asset)]);
      const nav = await fetchIssuerNav(p.navApi);
      const d = navDeviation(last.price, nav);
      console.log(`  lastprice ${last.price} vs Etherfuse NAV ${nav}: ${d.bps} bps apart`);
      if (d.alert) problem('oracle', `RedStone lastprice ${last.price} is ${d.bps} bps from Etherfuse's NAV ${nav} (limit 50 bps)`);
    } catch (e) {
      problem('oracle', `could not compare the RedStone price with the issuer NAV (${e.message})`);
    }
  }
  // Informational: who can repoint the feed. RedStone's owner is theirs to secure, not ours.
  if (rs.owner && /^G/.test(rs.owner)) {
    const r = multisigReport(await c.account(rs.owner).catch(() => null));
    console.log(`  RedStone owner ${rs.owner}: ${r.ok ? r.reason : `not a strict multisig (${r.reason})`} [info]`);
  }
}

// The expected admin must be a real multisig: a single key (or med/high mismatch) can take it over.
if (expectAdmin) {
  try {
    const r = multisigReport(await c.account(expectAdmin));
    console.log(`expected admin ${expectAdmin}: ${r.reason}`);
    if (!r.ok) {
      const msg = `admin account ${expectAdmin} is not a safe multisig: ${r.reason}`;
      if (network === 'mainnet') problem('admin', msg);
      else console.log(`  note (testnet): ${msg}`);
    }
  } catch (e) {
    problem('admin', `could not audit ${expectAdmin} (${e.message})`);
  }
}

if (seriesList.size === 0) {
  const msg = `No ${network} USTRY v2 series deployed yet (no ustry-v2-${network}-*.json).`;
  if (requireSeries) problem('series', `${msg} A series was required (--require-series / USTRY_REQUIRE_SERIES).`);
  else console.log(`${msg} Checking the oracle only.`);
}
const oracles = new Set();
for (const [series, label] of seriesList) {
  try {
    oracles.add(await keepSeries(series, label));
  } catch (e) {
    problem(label, e.message);
  }
}
// With no series yet, still watch the oracle a series would read: that is what must outlive the launch.
if (oracles.size === 0 && p.oracle) oracles.add(p.oracle);
for (const oracle of oracles) {
  try {
    await checkOracle(oracle);
  } catch (e) {
    problem('oracle', e.message);
  }
}
try {
  await keepAlive();
} catch (e) {
  problem('ttl', e.message);
}
if (warnings.length) console.warn(`\n${warnings.length} warning(s), not failing the run:\n- ${warnings.join('\n- ')}`);
if (problems.length) {
  console.error(`\n${problems.length} problem(s):\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
console.log('ok');
