import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NAV_ALERT_BPS,
  assertNoPendingUpgrades,
  feeViewProblem,
  feeViewSeverity,
  graceFinalizeNeedsSync,
  capacityWarnings,
  isMissingViewError,
  navDeviation,
  parseIssuerNav,
  pendingUpgradeProblems,
  redstoneConfigProblems,
  requireExpectAdmin,
  stackTargets,
} from './ustry_guards.mjs';
import { PROFILES } from './ustry_v2.mjs';

const G = 'G' + 'A'.repeat(55);
const C = (n) => 'C' + String(n).repeat(55);
const stack = stackTargets({ series: C(1), tokens: [C(2), C(3), C(4)], market: C(5) });
const MISSING = new Error('pending_upgrade: HostError: Error(WasmVm, MissingValue)');

/** A fake chain: `pending[contract]` is the pending_upgrade record; tokens throw the missing-view error. */
const fakeView = (pending = {}, throwFor = {}) => async (id, method) => {
  assert.equal(method, 'pending_upgrade');
  if (throwFor[id]) throw throwFor[id];
  return pending[id] ?? null;
};
const tokenIds = [C(2), C(3), C(4)];
const tokensMissing = Object.fromEntries(tokenIds.map((t) => [t, MISSING]));

test('no pending upgrade anywhere: the handoff may go ahead (claim tokens have no such view)', async () => {
  assert.deepEqual(await pendingUpgradeProblems(fakeView({}, tokensMissing), stack), []);
  await assertNoPendingUpgrades(fakeView({}, tokensMissing), stack);
});

for (const [what, id] of [['the series', C(1)], ['the market', C(5)], ['a claim token', C(3)]]) {
  test(`a pending upgrade on ${what} refuses the handoff and says how to cancel it`, async () => {
    const view = fakeView({ [id]: { eta: 1_800_000_000n, wasm_hash: Buffer.alloc(32, 7) } }, { ...tokensMissing, ...(id === C(3) ? { [id]: undefined } : {}) });
    const view2 = id === C(3) ? fakeView({ [id]: { eta: 1n, wasm_hash: Buffer.alloc(32, 7) } }) : view;
    await assert.rejects(
      assertNoPendingUpgrades(id === C(3) ? view2 : view, stack, { action: 'accept admin' }),
      (e) => {
        assert.match(e.message, /Refusing to accept admin/);
        assert.match(e.message, new RegExp(id));
        assert.match(e.message, /cancel_upgrade/);
        assert.match(e.message, /current admin/);
        return true;
      },
    );
  });
}

test('a series or market without the pending_upgrade view fails closed; only a claim token may lack it', async () => {
  const p1 = await pendingUpgradeProblems(fakeView({}, { [C(1)]: MISSING, ...tokensMissing }), stack);
  assert.equal(p1.length, 1);
  assert.match(p1[0], /series .* could not read pending_upgrade/);
  const p2 = await pendingUpgradeProblems(fakeView({}, { ...tokensMissing, [C(5)]: new Error('rpc down') }), stack);
  assert.match(p2[0], /market .* could not read pending_upgrade \(rpc down\)/);
  // an RPC failure on a token is not "no view" either
  const p3 = await pendingUpgradeProblems(fakeView({}, { ...tokensMissing, [C(2)]: new Error('rpc down') }), stack);
  assert.equal(p3.length, 1);
});

test('missing-view detection matches the real Soroban error and nothing broader', () => {
  assert.equal(isMissingViewError('pending_upgrade: HostError: Error(WasmVm, MissingValue)'), true);
  assert.equal(isMissingViewError('HostError: Error(Auth, InvalidAction)'), true);
  assert.equal(isMissingViewError('fetch failed'), false);
  assert.equal(isMissingViewError('429 Too Many Requests'), false);
});

test('the market fee view: missing is an alert, a scheduled change is an alert, null is quiet', () => {
  assert.match(feeViewProblem({ error: 'pending_fee_params: HostError: Error(WasmVm, MissingValue)' }), /no pending_fee_params view/);
  assert.match(feeViewProblem({ error: 'rpc timeout' }), /could not be read/);
  assert.match(feeViewProblem({ value: { ln_fee_root: 5n, treasury_fee_share_bps: 2000, eta: 9 } }), /fee change is scheduled/);
  assert.equal(feeViewProblem({ value: null }), null);
});

test('fee view severity: a missing view is a warning on testnet only; everything else stays an alert', () => {
  const missing = { error: 'pending_fee_params: HostError: Error(WasmVm, MissingValue)' };
  const scheduled = { value: { ln_fee_root: 5n, treasury_fee_share_bps: 2000, eta: 9 } };
  assert.equal(feeViewSeverity('testnet', missing).level, 'warning');
  assert.equal(feeViewSeverity('mainnet', missing).level, 'alert');
  assert.equal(feeViewSeverity('testnet', scheduled).level, 'alert');
  assert.equal(feeViewSeverity('testnet', { error: 'rpc timeout' }).level, 'alert');
  assert.equal(feeViewSeverity('testnet', { value: null }), null);
  assert.equal(feeViewSeverity('mainnet', { value: null }), null);
});

test('mainnet: the expected admin is mandatory and must be a G account', () => {
  assert.throws(() => requireExpectAdmin('mainnet', null), /mandatory/);
  assert.throws(() => requireExpectAdmin('mainnet', ''), /mandatory/);
  assert.throws(() => requireExpectAdmin('mainnet', undefined), /USTRY_EXPECT_ADMIN/);
  assert.throws(() => requireExpectAdmin('mainnet', C(1)), /G… account/);
  assert.equal(requireExpectAdmin('mainnet', G), G);
});

test('mainnet before any series exists: the expected admin is optional, a bad one still fails', () => {
  assert.equal(requireExpectAdmin('mainnet', null, { seriesExist: false }), null);
  assert.equal(requireExpectAdmin('mainnet', '', { seriesExist: false }), null);
  assert.equal(requireExpectAdmin('mainnet', G, { seriesExist: false }), G);
  assert.throws(() => requireExpectAdmin('mainnet', C(1), { seriesExist: false }), /G… account/);
  // Once a series exists it is mandatory again, and that is the default.
  assert.throws(() => requireExpectAdmin('mainnet', null, { seriesExist: true }), /mandatory/);
  assert.throws(() => requireExpectAdmin('mainnet', null), /mandatory/);
});

test('testnet: the expected admin stays optional', () => {
  assert.equal(requireExpectAdmin('testnet', null), null);
  assert.equal(requireExpectAdmin('testnet', G), G);
});

test('RedStone repoint and owner change are alerts; the recorded values are clean', () => {
  const p = PROFILES.mainnet;
  const clean = { wasmHash: p.oracleWasm, mapping: p.oracleFeed, owner: p.oracleOwner };
  assert.deepEqual(redstoneConfigProblems(clean, p), []);
  assert.match(redstoneConfigProblems({ ...clean, mapping: 'CETES' }, p).join(), /repointed or removed/);
  assert.match(redstoneConfigProblems({ ...clean, mapping: null }, p).join(), /repointed or removed/);
  assert.match(redstoneConfigProblems({ ...clean, owner: G }, p).join(), /owner is now/);
  assert.match(redstoneConfigProblems({ ...clean, wasmHash: 'f'.repeat(64) }, p).join(), /code changed/);
  assert.ok(p.oracleFeed && p.oracleOwner && p.navApi, 'the mainnet profile records feed, owner and NAV endpoint');
});

test('RedStone price vs Etherfuse NAV: alerts beyond 0.5%, not within', () => {
  assert.equal(NAV_ALERT_BPS, 50);
  assert.equal(navDeviation(108121300n, 108121500n).alert, false);
  assert.equal(navDeviation(108121300n, 108121500n).bps, 0.01); // 0.0185 bps, truncated to two decimals
  assert.equal(navDeviation(100_500_000n, 100_000_000n).alert, false); // exactly 0.5% above the NAV: at the limit, not beyond
  assert.equal(navDeviation(100_500_001n, 100_000_000n).alert, true);
  assert.equal(navDeviation(101_000_000n, 100_000_000n).alert, true); // 1% high
  assert.equal(navDeviation(99_000_000n, 100_000_000n).alert, true); // 1% low
  assert.equal(navDeviation(0n, 100_000_000n).alert, true);
});

test('issuer NAV parsing checks the asset and denomination', () => {
  const good = { token_symbol: 'USTRY', token_kind: 'bond', currency: 'USD', token_cost_in_usd: '1.081215' };
  assert.equal(parseIssuerNav(good), 108121500n);
  assert.throws(() => parseIssuerNav({ ...good, token_symbol: 'CETES' }));
  assert.throws(() => parseIssuerNav({ ...good, currency: 'MXN' }));
  assert.throws(() => parseIssuerNav({ ...good, token_cost_in_usd: '0' }));
  assert.throws(() => parseIssuerNav(null));
});

test('grace finalize: sync first only on the grace path and only when folding moves the factor', () => {
  const stored = { finalized: false, factor: 800n };
  const behind = { synced: false, state: { finalized: false, factor: 790n } };
  const flat = { synced: false, state: { finalized: false, factor: 800n } };
  const synced = { synced: true, state: { finalized: false, factor: 800n } };
  const at = (now) => ({ now, expiry: 1_000, grace: 100, stored });
  // Grace path, factor would move: sync first.
  assert.equal(graceFinalizeNeedsSync({ ...at(1_100), status: behind }), true);
  assert.equal(graceFinalizeNeedsSync({ ...at(5_000), status: behind }), true);
  // Boundary path (before expiry + grace): finalize folds by itself.
  assert.equal(graceFinalizeNeedsSync({ ...at(1_099), status: behind }), false);
  // Nothing to fold, or nothing that changes the payout.
  assert.equal(graceFinalizeNeedsSync({ ...at(1_100), status: synced }), false);
  assert.equal(graceFinalizeNeedsSync({ ...at(1_100), status: flat }), false);
  // Already finalized.
  assert.equal(graceFinalizeNeedsSync({ ...at(1_100), status: behind, stored: { finalized: true, factor: 800n } }), false);
  // Values arrive as strings or numbers from RPC decoding as well as bigint.
  assert.equal(graceFinalizeNeedsSync({ now: '1100', expiry: '1000', grace: '100', stored: { finalized: false, factor: '800' }, status: { synced: false, state: { finalized: false, factor: '790' } } }), true);
});

test('cap headroom: warns at 90% of each cap separately, and of the shared cap on older series', () => {
  const U = 10_000_000n;
  // Separate caps (series 0.4.0+): each bucket is measured against its own cap only.
  assert.deepEqual(capacityWarnings({ receipts: 0n, backing: 0n, cap: 1000n * U, splitCap: 1000n * U }), []);
  assert.deepEqual(capacityWarnings({ receipts: 899n * U, backing: 899n * U, cap: 1000n * U, splitCap: 1000n * U }), []);
  const r = capacityWarnings({ receipts: 900n * U, backing: 10n * U, cap: 1000n * U, splitCap: 1000n * U });
  assert.equal(r.length, 1);
  assert.match(r[0], /^receipt cap 90% used/);
  assert.match(r[0], /minting is unaffected/);
  const b = capacityWarnings({ receipts: 0n, backing: 1000n * U, cap: 1000n * U, splitCap: 1000n * U });
  assert.equal(b.length, 1);
  assert.match(b[0], /^split cap 100% used/);
  assert.match(b[0], /set_split_cap/);
  assert.equal(capacityWarnings({ receipts: 950n * U, backing: 950n * U, cap: 1000n * U, splitCap: 1000n * U }).length, 2);
  // Older series: one cap over receipts + backing.
  const old = capacityWarnings({ receipts: 500n * U, backing: 400n * U, cap: 1000n * U, splitCap: null });
  assert.equal(old.length, 1);
  assert.match(old[0], /^deposit cap \(receipts \+ backing\) 90% used/);
  assert.deepEqual(capacityWarnings({ receipts: 500n * U, backing: 399n * U, cap: 1000n * U, splitCap: null }), []);
  // String inputs (RPC decoding) and a custom threshold.
  assert.equal(capacityWarnings({ receipts: '50', backing: '0', cap: '100', splitCap: '100' }, 50).length, 1);
});
