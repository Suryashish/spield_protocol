import test from 'node:test';
import assert from 'node:assert/strict';
import { multisigReport } from './ustry_v2.mjs';

const k = (n, weight = 1, type) => ({ key: 'G' + String(n).repeat(55), weight, ...(type ? { type } : {}) });
const acct = (med, high, signers, low = 0) => ({
  thresholds: { low_threshold: low, med_threshold: med, high_threshold: high },
  signers,
});

test('three weight-1 signers with med=2, high=1 fails: one key reaches high and can take over', () => {
  const r = multisigReport(acct(2, 1, [k(1), k(2), k(3)]));
  assert.equal(r.ok, false);
  assert.match(r.reason, /high threshold 1/);
  assert.match(r.reason, /below the medium threshold/);
});

test('a real 2-of-3 passes, and so does 2-of-3 for admin with all-three for signer changes', () => {
  assert.equal(multisigReport(acct(2, 2, [k(1), k(2), k(3)])).ok, true);
  const r = multisigReport(acct(2, 3, [k(1), k(2), k(3)]));
  assert.equal(r.ok, true);
  assert.equal(r.minForMed, 2);
  assert.equal(r.minForHigh, 3);
});

test('a heavy master key fails: it alone reaches medium (and high)', () => {
  const r = multisigReport(acct(2, 2, [k(1, 2), k(2), k(3)]));
  assert.equal(r.ok, false);
  assert.match(r.reason, /one key \(weight 2\) meets the medium threshold 2/);
  assert.match(r.reason, /meets the high threshold 2/);
});

test('a master key that reaches high but not medium still fails (signer changes need only high)', () => {
  const r = multisigReport(acct(3, 2, [k(1, 2), k(2), k(3), k(4)])); // high < med as well
  assert.equal(r.ok, false);
  const r2 = multisigReport(acct(2, 2, [k(1, 1), k(2, 1)]));
  assert.equal(r2.ok, true); // 2-of-2
  const r3 = multisigReport(acct(3, 3, [k(1, 3), k(2, 1)]));
  assert.equal(r3.ok, false);
});

test('high below medium fails even when no single key is heavy', () => {
  const r = multisigReport(acct(3, 2, [k(1), k(2), k(3)]));
  assert.equal(r.ok, false);
  assert.match(r.reason, /high threshold 2 is below the medium threshold 3/);
});

test('fewer than two active signers fails, zero-weight signers do not count', () => {
  assert.equal(multisigReport(acct(1, 1, [k(1)])).ok, false);
  assert.equal(multisigReport(acct(2, 2, [k(1), k(2, 0), k(3, 0)])).ok, false);
});

test('unusable accounts fail: signers cannot reach a threshold', () => {
  const r = multisigReport(acct(5, 5, [k(1), k(2), k(3)]));
  assert.equal(r.ok, false);
  assert.match(r.reason, /unusable/);
});

test('missing high threshold fails closed, and non-ed25519 signers are refused', () => {
  assert.equal(multisigReport({ thresholds: { med_threshold: 2 }, signers: [k(1), k(2), k(3)] }).ok, false);
  const r = multisigReport(acct(2, 2, [k(1), k(2), k(3, 1, 'sha256_hash')]));
  assert.equal(r.ok, false);
  assert.match(r.reason, /not plain ed25519/);
  assert.equal(multisigReport(acct(2, 2, [k(1, 1, 'ed25519_public_key'), k(2, 1, 'ed25519_public_key')])).ok, true);
});

test('a 3-of-5 like RedStone owner passes', () => {
  assert.equal(multisigReport(acct(3, 3, [k(1), k(2), k(3), k(4), k(5)])).ok, true);
});

test('no account fails', () => {
  assert.equal(multisigReport(null).ok, false);
  assert.equal(multisigReport(undefined).ok, false);
});
