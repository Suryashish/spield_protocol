// Safety checks shared by the USTRY deploy, admin-handoff and keeper scripts. Pure functions come
// first (unit-tested in ustry_guards.test.mjs); the few that read the chain take an already-built
// client so tests can pass a fake.
import { scValToNative, xdr } from '@stellar/stellar-sdk';
import { decimal8 } from './ustry_nav.mjs';
import { codeKey, dataKey, instanceKey, readEntryTtl } from './ustry_ttl.mjs';
import { stellarAsset } from './ustry_v2.mjs';

const G_ADDRESS = /^G[A-Z2-7]{55}$/;

// ---------------------------------------------------------------- #15a: expected admin

/**
 * The expected admin is mandatory on mainnet once there is something to administer: without it the
 * admin-hijack check silently does not run. Before any mainnet series exists (`seriesExist` false)
 * there is no admin to compare against, so a missing value is allowed and the caller prints a note;
 * a pre-launch keeper must not be red just because the multisig is not recorded yet. A value that
 * IS given must still be a classic G… account, because the multisig audit reads it from Horizon.
 * `seriesExist` defaults to true: callers that cannot tell keep the strict behaviour.
 * Returns the address (or null when none is given and none is required).
 */
export function requireExpectAdmin(network, expectAdmin, { seriesExist = true } = {}) {
  if (network === 'mainnet') {
    if (!expectAdmin && seriesExist)
      throw new Error(
        'On mainnet the expected admin is mandatory once a series exists: pass --expect-admin G… or set USTRY_EXPECT_ADMIN. ' +
          'Without it a changed admin would go unnoticed.',
      );
    if (expectAdmin && !G_ADDRESS.test(expectAdmin)) throw new Error('--expect-admin / USTRY_EXPECT_ADMIN must be a G… account');
  }
  return expectAdmin || null;
}

// ---------------------------------------------------------------- #13: pending upgrades

/** Whether a simulation error means "this contract has no such function" (as opposed to a real failure). */
export const isMissingViewError = (msg) =>
  /MissingValue|InvalidAction|no such function|function .*not (found|exist)|not found in contract|unknown function/i.test(String(msg ?? ''));

/**
 * Describe every contract that has a scheduled upgrade. `view(contract, 'pending_upgrade')` returns
 * the pending record or null. Series and market must expose the view; a claim token has no
 * governance at all, so for a target marked `optional` a missing view means "nothing pending".
 * Any other failure is returned as a problem too: a check that cannot run must not pass.
 */
export async function pendingUpgradeProblems(view, targets) {
  const problems = [];
  for (const t of targets) {
    try {
      const pending = await view(t.contract, 'pending_upgrade');
      if (pending) problems.push(`${t.label} (${t.contract}) has an upgrade scheduled (eta ${pending.eta}, hash ${pending.wasm_hash ? Buffer.from(pending.wasm_hash).toString('hex') : 'unknown'})`);
    } catch (e) {
      if (t.optional && isMissingViewError(e.message)) continue;
      problems.push(`${t.label} (${t.contract}): could not read pending_upgrade (${String(e.message).split('\n')[0]})`);
    }
  }
  return problems;
}

/**
 * Refuse while anything in the stack has a scheduled upgrade. A pending upgrade survives
 * `accept_admin`, so a handoff to the multisig would hand over a contract that is already armed by
 * the previous key. Cancel it with the CURRENT admin (`cancel_upgrade`) first.
 */
export async function assertNoPendingUpgrades(view, targets, { action = 'hand over admin' } = {}) {
  const problems = await pendingUpgradeProblems(view, targets);
  if (problems.length)
    throw new Error(
      `Refusing to ${action}: a scheduled upgrade survives the handoff.\n- ${problems.join('\n- ')}\n` +
        'Cancel it with the current admin (call cancel_upgrade on that contract, signed by the current admin key), ' +
        'confirm pending_upgrade reads null, then retry.',
    );
}

/** The contracts of one USTRY stack: series, its claim tokens (optional view) and the market, if known. */
export const stackTargets = ({ series, tokens = [], market }) => [
  { label: 'series', contract: series },
  ...tokens.map((t, i) => ({ label: `claim token ${['receipt', 'PT', 'YT'][i] ?? i}`, contract: t, optional: true })),
  ...(market ? [{ label: 'market', contract: market }] : []),
];

// ---------------------------------------------------------------- #15c: market fee view

/**
 * Judge the market's `pending_fee_params` read. A scheduled fee change is an alert, and so is a
 * market build with no such view at all: its fee changes are neither timelocked nor visible, which
 * must not read as "no change pending". Returns a problem string or null.
 */
export function feeViewProblem({ value, error }) {
  if (error) {
    return isMissingViewError(error)
      ? 'this market build has no pending_fee_params view, so a fee change cannot be seen or timelocked'
      : `pending_fee_params could not be read (${String(error).split('\n')[0]})`;
  }
  if (value)
    return `a fee change is scheduled (fee root ${value.ln_fee_root}, treasury ${value.treasury_fee_share_bps} bps, eta ${value.eta})`;
  return null;
}

/**
 * How loud the fee-view finding is. On testnet only, a market built before the view existed is a
 * warning: testnet holds no real funds and the old build is known, so an alert there would turn
 * every run red until a redeploy. Mainnet stays an alert, and so does any scheduled fee change or
 * read error on either network.
 */
export function feeViewSeverity(network, fee) {
  const msg = feeViewProblem(fee);
  if (!msg) return null;
  const level = network === 'testnet' && fee.error && isMissingViewError(fee.error) ? 'warning' : 'alert';
  return { level, msg };
}

// ---------------------------------------------------------------- #11: cap headroom

/** Share of a cap in use, in percent, at which the keeper warns so the admin can raise it in time. */
export const CAP_WARN_PCT = 90;

/**
 * Warnings for caps that are nearly full. A full cap is not unsafe (entry closes, exits never do),
 * so these are warnings, not alerts. `splitCap` is the series' `split_cap()` view; null means a
 * series built before separate caps (USTRY-ISSUES #11), where receipts and backing shared `cap`.
 */
export function capacityWarnings({ receipts, backing, cap, splitCap }, warnPct = CAP_WARN_PCT) {
  const r = BigInt(receipts);
  const b = BigInt(backing);
  const out = [];
  const check = (used, limit, what, closes, setter) => {
    const lim = BigInt(limit);
    if (lim <= 0n || used * 100n < lim * BigInt(warnPct)) return;
    const pct = Number((used * 1000n) / lim) / 10;
    out.push(`${what} ${pct}% used (${used} of ${lim}): ${closes} when full; the admin can raise it with ${setter}`);
  };
  if (splitCap == null) {
    check(r + b, cap, 'deposit cap (receipts + backing)', 'new deposits, splits and YT buys close', 'set_cap');
  } else {
    check(r, cap, 'receipt cap', 'plain deposits close (minting is unaffected)', 'set_cap');
    check(b, splitCap, 'split cap', 'PT/YT minting and market YT buys close', 'set_split_cap');
  }
  return out;
}

// ---------------------------------------------------------------- #1: sync before a grace finalize

/**
 * Whether the keeper must `sync()` before `finalize()`. Only on the grace path (now at or past
 * expiry + grace), where `finalize` deliberately does not read the oracle (USTRY-ISSUES decision 2):
 * any print not yet folded would be lost to YT for good. On the boundary path `finalize` folds the
 * feed itself, so no sync is needed. Like the SDK's `syncMovesFactor`, it syncs only when folding
 * would actually move the factor, so an idle series costs no extra transaction.
 */
export function graceFinalizeNeedsSync({ now, expiry, grace, status, stored }) {
  if (stored.finalized || status.synced || status.state.finalized) return false;
  if (BigInt(now) < BigInt(expiry) + BigInt(grace)) return false;
  return BigInt(status.state.factor) !== BigInt(stored.factor);
}

// ---------------------------------------------------------------- #16: RedStone feed and price

/** Allowed gap between RedStone's lastprice and Etherfuse's published NAV, in basis points (0.5%). */
export const NAV_ALERT_BPS = 50;

/** Etherfuse's cost response → 8-decimal bigint NAV, after checking it is the USTRY bond in USD. */
export function parseIssuerNav(data) {
  if (data?.token_symbol !== 'USTRY' || data.token_kind !== 'bond' || data.currency !== 'USD')
    throw new Error('Issuer NAV response is not the USTRY bond in USD');
  return decimal8(data.token_cost_in_usd);
}

/** `{ bps, alert }`: |oracle - nav| / nav in basis points (two decimals), and whether it exceeds the limit. */
export function navDeviation(oraclePrice, nav, limitBps = NAV_ALERT_BPS) {
  const o = BigInt(oraclePrice);
  const n = BigInt(nav);
  if (n <= 0n || o <= 0n) return { bps: Infinity, alert: true };
  const diff = o > n ? o - n : n - o;
  const bps = Number((diff * 1_000_000n) / n) / 100; // bps with two decimals
  // The alert is decided on exact integers; `bps` is only for display.
  return { bps, alert: diff * 10_000n > n * BigInt(limitBps) };
}

/** Compare the RedStone wrapper's live state with the values recorded in the profile. */
export function redstoneConfigProblems(state, p) {
  const out = [];
  if (p.oracleWasm && state.wasmHash !== p.oracleWasm)
    out.push(`code changed: ${state.wasmHash} (pinned ${p.oracleWasm}). Review before relying on it.`);
  if (p.oracleFeed && state.mapping !== p.oracleFeed)
    out.push(`the USTRY asset now maps to feed ${JSON.stringify(state.mapping)}, recorded ${JSON.stringify(p.oracleFeed)}: RedStone repointed or removed it`);
  if (p.oracleOwner && state.owner !== p.oracleOwner)
    out.push(`the owner is now ${state.owner}, recorded ${p.oracleOwner}`);
  return out;
}

function instanceStorage(entry) {
  // stellar-sdk >= 17 exposes XDR as plain properties; older builds use accessor methods.
  if (typeof entry.val.contractData === 'function')
    return (entry.val.contractData().val().instance().storage() ?? []).map((m) => [m.key(), m.val()]);
  return (entry.val.value?.val?.value?.storage ?? []).map((m) => [m.key, m.val]);
}

/**
 * Everything about RedStone's SEP-40 wrapper the keeper and the deploy scripts care about: the
 * code it runs, its instance owner, the feed the USTRY asset maps to, and the TTLs of the instance,
 * code and mapping entries. Reads are sequential and spaced out, to be gentle on a rate-limited RPC.
 */
export async function readRedstone(c, { pauseMs = 400 } = {}) {
  const p = c.profile;
  const pause = () => new Promise((r) => setTimeout(r, pauseMs));
  const inst = await readEntryTtl(c.server, instanceKey(p.oracle));
  if (!inst.exists) throw new Error(`${p.oracle}: no contract instance on chain (archived or wrong address)`);
  const info = await c.contractInfo(p.oracle);
  let owner = null;
  for (const [k, v] of instanceStorage(inst.entry)) {
    const key = scValToNative(k);
    if (key === 'owner') owner = scValToNative(v);
  }
  await pause();
  const code = await readEntryTtl(c.server, codeKey(info.wasmHash));
  await pause();
  const mapKey = dataKey(p.oracle, xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('AssetToFeed'), stellarAsset(p.asset)]));
  const map = await readEntryTtl(c.server, mapKey);
  const mapping = map.exists
    ? scValToNative(typeof map.entry.val.contractData === 'function' ? map.entry.val.contractData().val() : map.entry.val.value.val)
    : null;
  return {
    wasmHash: info.wasmHash,
    owner,
    mapping,
    instance: { key: instanceKey(p.oracle), liveUntil: inst.liveUntil, latest: inst.latest },
    code: { key: codeKey(info.wasmHash), exists: code.exists, liveUntil: code.liveUntil, latest: code.latest },
    feed: { key: mapKey, exists: map.exists, liveUntil: map.liveUntil, latest: map.latest },
  };
}

/** Fetch the issuer's published USTRY NAV (mainnet: Etherfuse). Three attempts, then throws. */
export async function fetchIssuerNav(url) {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: 'error' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return parseIssuerNav(await res.json());
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
  }
  throw new Error(`issuer NAV from ${url}: ${last.message}`);
}

/**
 * Deploy-time gate on RedStone (mainnet): its code hash, feed mapping and owner match the record,
 * and it will outlive the deploy. Run BEFORE the first transaction. Throws with every finding.
 */
export async function assertRedstoneReady(c, { minTtlDays = 7 } = {}) {
  const p = c.profile;
  if (!p.oracleWasm) return null;
  const s = await readRedstone(c);
  const problems = redstoneConfigProblems(s, p);
  for (const [name, e] of [['instance', s.instance], ['code entry', s.code], ['USTRY mapping entry', s.feed]]) {
    const days = (e.liveUntil - e.latest) / 17_280;
    if (!(days >= minTtlDays))
      problems.push(`the RedStone ${name} has ${Number.isFinite(days) ? days.toFixed(1) : '?'} days of TTL, under ${minTtlDays}: extend it first (the keeper does, ExtendFootprintTTL is permissionless)`);
  }
  if (problems.length) throw new Error(`RedStone oracle ${p.oracle} is not safe to deploy against:\n- ${problems.join('\n- ')}`);
  return s;
}
