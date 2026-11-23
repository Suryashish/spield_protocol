import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, prepayEntries, prepayTarget } from './prepay_ttl.mjs';
import { codeKey, instanceKey, keyId } from './ustry_ttl.mjs';

// Real (checksummed) contract ids: the Testnet Series 3 rehearsal stack.
const A = 'CA2XUWALW6OZDHDNMHP2JCLTDELQN244WLGTUZJIJQ3WLTMXNKC4PT3U';
const B = 'CCT5QTG54ACMXJU4J25PHYRMOF4HK6FTT2M4U6FUQA5GT5BHNMEHYSIW';
const D = 'CDRY5GIPU64OFW6EJUVCGCFU6WABE4D2HERDK4N5YIZE3IXHRPNT6NSP';
const H1 = 'aa'.repeat(32);
const H2 = 'bb'.repeat(32);

test('every instance once, and a code entry shared by several contracts only once', () => {
  const e = prepayEntries([
    { contract: A, wasmHash: H1 },
    { contract: B, wasmHash: H1 },
    { contract: D, wasmHash: H2 },
  ]);
  const ids = e.map((x) => keyId(x.key));
  assert.deepEqual(ids, [instanceKey(A), codeKey(H1), instanceKey(B), instanceKey(D), codeKey(H2)].map(keyId));
  assert.equal(new Set(ids).size, ids.length, 'no ledger key twice');
});

test('mainnet never sends without --confirm-mainnet; a dry run needs no key', () => {
  const base = ['--contracts', A, '--expiry', '1800000000'];
  assert.throws(() => parseArgs(['mainnet', '--key', 'k', ...base]), /confirm-mainnet/);
  assert.ok(parseArgs(['mainnet', '--key', 'k', ...base, '--confirm-mainnet']));
  assert.ok(parseArgs(['mainnet', '--dry-run', ...base]));
  assert.throws(() => parseArgs(['testnet', ...base]), /--key/);
});

test('arguments are validated before any network call', () => {
  assert.throws(() => parseArgs(['futurenet', '--key', 'k', '--contracts', A, '--days', '9']), /usage/);
  assert.throws(() => parseArgs(['testnet', '--key', 'k', '--days', '9']), /--contracts/);
  assert.throws(() => parseArgs(['testnet', '--key', 'k', '--contracts', 'GABC', '--days', '9']), /--contracts/);
  assert.throws(() => parseArgs(['testnet', '--key', 'k', '--contracts', A]), /--expiry/);
  const o = parseArgs(['testnet', '--key', 'k', '--contracts', `${A},${A},${B}`, '--expiry', '1800000000', '--exit-days', '45', '--max-fee-xlm', '2.5']);
  assert.deepEqual(o.contracts, [A, B], 'duplicates dropped');
  assert.equal(o.exitDays, 45);
  assert.equal(o.maxFee, 25_000_000n);
  assert.equal(parseArgs(['testnet', '--key', 'k', '--contracts', A, '--expiry', '1']).exitDays, 30, 'default exit window');
});

test('target: expiry + exit window + the renewal margin (7 days USTRY, 30 Blend), capped at the max', () => {
  const now = 1_800_000_000;
  const DAY = 86_400;
  // USTRY default: a 60-day series with a 30-day exit window needs 97 days, under the 120 every new
  // mainnet entry gets, so a prepay would cost nothing.
  assert.equal(prepayTarget({ now, expiry: now + 60 * DAY }).extendTo, 97 * 17_280);
  // Blend contracts renew below 30 days.
  assert.equal(prepayTarget({ now, expiry: now + 60 * DAY, marginDays: 30 }).extendTo, 120 * 17_280);
  // A 120-day USTRY series with a 30-day window needs 157 days: a prepay buys 37.
  assert.equal(prepayTarget({ now, expiry: now + 120 * DAY }).extendTo, 157 * 17_280);
  // Too long for the network: capped and reported.
  const long = prepayTarget({ now, expiry: now + 170 * DAY });
  assert.equal(long.extendTo, 3_110_000);
  assert.equal(long.capped, true);
  // Explicit days, and refusals.
  assert.equal(prepayTarget({ now, days: 10 }).extendTo, 10 * 17_280);
  assert.throws(() => prepayTarget({ now }), /--expiry/);
  assert.throws(() => prepayTarget({ now, expiry: now - 90 * DAY }), /future/);
  assert.equal(parseArgs(['testnet', '--key', 'k', '--contracts', A, '--expiry', '1', '--margin-days', '30']).marginDays, 30);
  assert.equal(parseArgs(['testnet', '--key', 'k', '--contracts', A, '--expiry', '1']).marginDays, 7);
});
