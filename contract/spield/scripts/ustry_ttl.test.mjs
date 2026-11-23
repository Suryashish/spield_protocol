import test from 'node:test';
import assert from 'node:assert/strict';
import { xdr } from '@stellar/stellar-sdk';
import {
  LEDGERS_PER_DAY,
  MAX_EXTEND_TO,
  codeKey,
  extendToLedgers,
  extendWithinCap,
  feeByKind,
  feeWithinCap,
  instanceKey,
  keyId,
  measureExtendTo,
  orderForExtension,
  perThirtyDays,
  planExtensions,
  stroopsToXlm,
  ttlDecision,
  xlmToStroops,
} from './ustry_ttl.mjs';

const latest = 65_612_591;
const at = (days) => latest + Math.round(days * LEDGERS_PER_DAY);

test('an entry under the threshold needs an extension, one above does not', () => {
  assert.equal(ttlDecision({ liveUntil: at(6.9), latest, thresholdDays: 14 }).needsExtend, true);
  assert.equal(ttlDecision({ liveUntil: at(13.9), latest, thresholdDays: 14 }).needsExtend, true);
  assert.equal(ttlDecision({ liveUntil: at(14.1), latest, thresholdDays: 14 }).needsExtend, false);
  assert.equal(ttlDecision({ liveUntil: at(156), latest, thresholdDays: 14 }).needsExtend, false);
  const d = ttlDecision({ liveUntil: at(6.9), latest, thresholdDays: 14 });
  assert.ok(Math.abs(d.days - 6.9) < 0.001);
});

test('the boundary is strict: exactly the threshold is left alone', () => {
  assert.equal(ttlDecision({ liveUntil: at(14), latest, thresholdDays: 14 }).needsExtend, false);
  assert.equal(ttlDecision({ liveUntil: at(14) - 1, latest, thresholdDays: 14 }).needsExtend, true);
});

test('an entry that is missing or archived never silently passes', () => {
  assert.equal(ttlDecision({ liveUntil: undefined, latest, thresholdDays: 14 }).needsExtend, true);
  assert.equal(ttlDecision({ liveUntil: undefined, latest, thresholdDays: 14 }).missing, true);
  assert.equal(ttlDecision({ liveUntil: 100, latest: undefined, thresholdDays: 14 }).missing, true);
});

test('planExtensions keeps only the due entries, with their keys', () => {
  const entries = [
    { label: 'oracle instance', key: 'k1', liveUntil: at(6.9), latest },
    { label: 'oracle code', key: 'k2', liveUntil: at(6.9), latest },
    { label: 'series instance', key: 'k3', liveUntil: at(150), latest },
    { label: 'market instance', key: 'k4', liveUntil: at(13), latest },
    { label: 'gone', key: 'k5', liveUntil: undefined, latest }, // missing: reported elsewhere, not extendable
  ];
  assert.deepEqual(planExtensions(entries, 14).map((e) => e.key), ['k1', 'k2', 'k4']);
  assert.deepEqual(planExtensions(entries, 7).map((e) => e.key), ['k1', 'k2']);
  assert.deepEqual(planExtensions(entries, 1), []);
});

test('extension target in ledgers, capped at the network maximum', () => {
  assert.equal(extendToLedgers(30), 30 * LEDGERS_PER_DAY);
  assert.equal(extendToLedgers(100_000), MAX_EXTEND_TO);
  assert.throws(() => extendToLedgers(0));
  assert.throws(() => extendToLedgers('x'));
});

test('the fee cap is inclusive and exact in stroops', () => {
  const cap = xlmToStroops('6');
  assert.equal(cap, 60_000_000n);
  assert.equal(feeWithinCap(38_935_488n, cap), true);
  assert.equal(feeWithinCap(cap, cap), true);
  assert.equal(feeWithinCap(cap + 1n, cap), false);
  assert.equal(feeWithinCap(64_207_334n, xlmToStroops('1')), false);
  assert.equal(stroopsToXlm(38_935_488n), '3.8935488');
});

test('ledger keys: instance and code entries serialize and round-trip', () => {
  const c = 'CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF';
  const kind = (k) => {
    const back = xdr.LedgerKey.fromXDR(k.toXDR());
    return typeof back.switch === 'function' ? back.switch().name : back.type;
  };
  assert.equal(kind(instanceKey(c)), 'contractData');
  assert.equal(kind(codeKey('5700be217a7b5d91324bdc529fd1e8047c275647c9c576aaa5a2ca46f64fd04a')), 'contractCode');
});

// ---------------------------------------------------------------- ordering, chunking and the partial cap

const e = (group, label, days, kind = 'code') => ({ group, kind, label, key: label, liveUntil: at(days), latest });
const XLM = (n) => xlmToStroops(String(n));
const TO = extendToLedgers(21);
/** A fake chain: `cost[label]` is the fee (XLM) of lifting that entry all the way to TO; fee is linear in the days added. */
const fake = (cost, { failEstimate = [], failSubmit = [] } = {}) => {
  const calls = { estimate: [], submit: [] };
  return {
    calls,
    estimate: async (entry, extendTo) => {
      calls.estimate.push([entry.label, extendTo]);
      if (failEstimate.includes(entry.label)) throw new Error('simulation boom\nsecond line');
      const full = Number(cost[entry.label]);
      const added = extendTo - (entry.liveUntil - latest);
      const fullAdded = TO - (entry.liveUntil - latest);
      return { fee: XLM((full * added) / fullAdded) };
    },
    submit: async (entry) => {
      calls.submit.push(entry.label);
      if (failSubmit.includes(entry.label)) throw new Error('tx failed');
      return `hash-${entry.label}`;
    },
  };
};
const labels = (rs) => rs.map((r) => `${r.entry.label}:${r.status}`);

test('ordering: our entries before RedStone\'s, then lowest TTL first, due entries only', () => {
  const entries = [
    e('redstone', 'rs code', 3),
    e('ours', 'market code', 12),
    e('ours', 'series instance', 5),
    e('redstone', 'rs instance', 1),
    e('ours', 'token code', 9),
    e('ours', 'fresh', 100),
    { group: 'ours', label: 'archived', key: 'archived', liveUntil: undefined, latest },
  ];
  assert.deepEqual(orderForExtension(entries, 14).map((x) => x.label), ['series instance', 'token code', 'market code', 'rs instance', 'rs code']);
  assert.deepEqual(orderForExtension(entries, 6).map((x) => x.label), ['series instance', 'rs instance', 'rs code']);
});

test('ordering: a ledger key listed twice is extended once, in the earlier (ours) position', () => {
  const dup = [e('redstone', 'shared (rs)', 2), { ...e('ours', 'shared (ours)', 8), key: 'shared (rs)' }, e('ours', 'other', 5)];
  assert.deepEqual(orderForExtension(dup, 14).map((x) => x.label), ['other', 'shared (ours)']);
  assert.equal(keyId('x'), 'x');
});

test('everything fits: all extended, ours first, and nothing is skipped', async () => {
  const f = fake({ 'market code': 8, 'series code': 2, 'rs code': 2.4 });
  const entries = [e('redstone', 'rs code', 6.9), e('ours', 'market code', 13), e('ours', 'series code', 13)];
  const { results, spent } = await extendWithinCap({ entries, thresholdDays: 14, capStroops: XLM(15), extendTo: TO, ...f });
  assert.deepEqual(f.calls.submit, ['market code', 'series code', 'rs code']); // equal TTL: by label; ours first
  assert.ok(results.every((r) => r.status === 'extended'));
  assert.ok(Math.abs(Number(spent) / 1e7 - 12.4) < 0.01);
});

test('the cap spends on the most urgent ours-first entries; what no longer fits is shrunk or skipped', async () => {
  const f = fake({ 'series code': 2, 'market code': 20, 'token code': 1, 'rs code': 2.4 });
  const entries = [e('ours', 'series code', 4), e('ours', 'market code', 6), e('ours', 'token code', 8), e('redstone', 'rs code', 3)];
  const { results, spent } = await extendWithinCap({ entries, thresholdDays: 14, capStroops: XLM(4), extendTo: TO, ...f });
  const by = Object.fromEntries(results.map((r) => [r.entry.label, r]));
  assert.equal(by['series code'].status, 'extended');
  assert.equal(by['series code'].partialDays, null); // fits whole
  assert.equal(by['market code'].status, 'extended'); // 2 XLM left of a 20 XLM extension: lifted by fewer days
  assert.ok(by['market code'].partialDays >= 1 && by['market code'].partialDays < 15);
  assert.equal(by['token code'].status, 'extended'); // about 0.2 XLM left still buys a couple of days
  assert.ok(by['token code'].partialDays >= 1 && by['token code'].partialDays < 13);
  assert.equal(by['rs code'].status, 'skipped'); // nothing left, and RedStone is served last
  assert.match(by['rs code'].reason, /left of the per-run cap/);
  assert.ok(spent <= XLM(4));
  assert.deepEqual(f.calls.submit, ['series code', 'market code', 'token code']);
});

test('a later cheap entry still fits after a bigger one is skipped (no early stop)', async () => {
  const f = fake({ big: 50, small: 0.5 });
  // big has no partial room: remaining cap 1 XLM buys under a day of a 50 XLM / 17-day extension.
  const entries = [e('ours', 'big', 4), e('ours', 'small', 10)];
  const { results } = await extendWithinCap({ entries, thresholdDays: 14, capStroops: XLM(1), extendTo: TO, ...f });
  assert.deepEqual(labels(results), ['big:skipped', 'small:extended']);
  assert.match(results[0].reason, /more than the whole per-run cap|left of the per-run cap/);
});

test('a due entry that costs more than the whole cap is lifted by fewer days, not abandoned', async () => {
  const f = fake({ 'market code': 22 }); // 22 XLM to go 3 -> 21 days; cap 15
  const { results } = await extendWithinCap({ entries: [e('ours', 'market code', 3)], thresholdDays: 14, capStroops: XLM(15), extendTo: TO, ...f });
  assert.equal(results[0].status, 'extended');
  assert.ok(results[0].partialDays >= 1 && results[0].partialDays < 18, String(results[0].partialDays));
  assert.ok(results[0].fee <= XLM(15));
  // submitted once, with the shrunk target (below the full one)
  assert.equal(f.calls.submit.length, 1);
  assert.ok(f.calls.estimate.at(-1)[1] < TO);
});

test('when even one day does not fit, the entry is skipped with a raise-the-cap reason', async () => {
  const f = fake({ x: 100 });
  const { results } = await extendWithinCap({ entries: [e('ours', 'x', 5)], thresholdDays: 14, capStroops: XLM(0.1), extendTo: TO, ...f });
  assert.equal(results[0].status, 'skipped');
  assert.match(results[0].reason, /raise --max-extend-fee-xlm/);
  assert.equal(f.calls.submit.length, 0);
});

test('dry run submits nothing but counts fees against the budget', async () => {
  const f = fake({ a: 6, b: 6, c: 6 });
  const entries = [e('ours', 'a', 2), e('ours', 'b', 3), e('ours', 'c', 4)];
  const { results, spent } = await extendWithinCap({ entries, thresholdDays: 14, capStroops: XLM(15), extendTo: TO, dryRun: true, ...f });
  assert.equal(f.calls.submit.length, 0);
  assert.ok(results.every((r) => r.status === 'would-extend' || r.status === 'skipped'));
  assert.ok(spent <= XLM(15));
  assert.ok(results.some((r) => r.status === 'would-extend'));
});

test('one entry failing does not stop the rest; a failed submit still counts its fee', async () => {
  const f = fake({ a: 1, b: 1, c: 1 }, { failEstimate: ['a'], failSubmit: ['b'] });
  const entries = [e('ours', 'a', 2), e('ours', 'b', 3), e('ours', 'c', 4)];
  const { results, spent } = await extendWithinCap({ entries, thresholdDays: 14, capStroops: XLM(15), extendTo: TO, ...f });
  assert.deepEqual(labels(results), ['a:failed', 'b:failed', 'c:extended']);
  assert.equal(results[0].reason, 'simulation boom'); // first line only
  assert.ok(spent > 0n);
  assert.equal(results[0].fee, null);
});

test('fee by kind adds up what drives the cost', async () => {
  const f = fake({ 'c1': 5, 'i1': 0.01, 'm1': 0.005 });
  const entries = [e('ours', 'c1', 2, 'code'), e('ours', 'i1', 3, 'instance'), e('redstone', 'm1', 4, 'mapping')];
  const { results } = await extendWithinCap({ entries, thresholdDays: 14, capStroops: XLM(15), extendTo: TO, dryRun: true, ...f });
  const k = feeByKind(results);
  assert.ok(k.get('code') > k.get('instance') && k.get('instance') > k.get('mapping'));
  assert.equal(k.size, 3);
});

test('measuring 30 days of rent: added ledgers and the per-30-days scaling, capped at the network maximum', () => {
  const m = measureExtendTo({ liveUntil: at(10), latest }, 30);
  assert.equal(m.addedLedgers, 30 * LEDGERS_PER_DAY);
  assert.equal(m.extendTo, 10 * LEDGERS_PER_DAY + 30 * LEDGERS_PER_DAY);
  const near = measureExtendTo({ liveUntil: at(170), latest }, 30);
  assert.equal(near.extendTo, MAX_EXTEND_TO);
  assert.equal(near.addedLedgers, MAX_EXTEND_TO - 170 * LEDGERS_PER_DAY);
  assert.equal(measureExtendTo({ liveUntil: at(179.9), latest }, 30).addedLedgers > 0, true);
  assert.equal(perThirtyDays(10_000_000n, 15 * LEDGERS_PER_DAY), 20_000_000n); // 15 days cost 1 XLM -> 2 XLM per 30
  assert.equal(perThirtyDays(1n, 0), null);
});
