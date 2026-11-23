// Review C (USTRY-ISSUES.md #3): multisigReport() used to inspect only the MEDIUM threshold.
// Signer and threshold changes (SetOptions) need the HIGH threshold, so an account passed the
// "multisig" check while one key could still rewrite the signer set and take the admin role.
// Originally an exploit test (it asserted the account PASSED). It now asserts the gap is closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { multisigReport } from './ustry_v2.mjs';

const key = (n) => ({ key: 'G' + String(n).repeat(55), weight: 1 });

test('closed: med=2, high=1 is refused, because one key can change the signers and take the account', () => {
  const acct = {
    thresholds: { low_threshold: 0, med_threshold: 2, high_threshold: 1 },
    signers: [key(1), key(2), key(3)],
  };
  const r = multisigReport(acct);
  console.log('report:', JSON.stringify({ ok: r.ok, reason: r.reason }));
  assert.equal(r.ok, false);
  const high = acct.thresholds.high_threshold;
  assert.ok(Math.max(...acct.signers.map((s) => s.weight)) >= high); // one key still meets HIGH ...
  assert.match(r.reason, /high threshold/); // ... and the report says so
});

test('defence: ordinary 2-of-3 and single-key accounts are classified correctly', () => {
  assert.equal(multisigReport({ thresholds: { med_threshold: 2, high_threshold: 2 }, signers: [key(1), key(2), key(3)] }).ok, true);
  assert.equal(multisigReport({ thresholds: { med_threshold: 0, high_threshold: 0 }, signers: [key(1)] }).ok, false);
  assert.equal(multisigReport({ thresholds: { med_threshold: 1, high_threshold: 1 }, signers: [key(1), key(2)] }).ok, false);
  assert.equal(multisigReport(null).ok, false);
});
