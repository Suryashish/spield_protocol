// Offline checks for the USTRY dApp's user-workflow rules: the error table, the transfer-recipient
// guard, the finalize and split helpers, and the empty-pool rules. Builds the real modules with
// Vite (as test-ustry.mjs does); no network access, nothing is signed.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { StrKey } from '@stellar/stellar-sdk';

const temporary = await mkdtemp(join(process.cwd(), '.ustry-ui-test-'));
try {
  const entry = join(temporary, 'entry.ts');
  await writeFile(
    entry,
    `export * from '../src/lib/ustry-errors';export * from '../src/lib/ustry-transfer';export {capRoom,minFaceFor,faceFor,finalizeSignatures,onGracePath,finalizeBlockedReason,ustryErrorFormatter,MIN_FACE_BPS} from '../src/lib/ustry';export {poolIsEmpty,firstDepositPtShare,firstDepositInBand,marketErrorFormatter} from '../src/lib/ustry-market';`,
  );
  const out = join(temporary, 'out');
  await build({
    configFile: false,
    logLevel: 'silent',
    resolve: { alias: { '@': join(process.cwd(), 'src') } },
    plugins: [
      {
        name: 'no-wallet',
        load(id) {
          if (id.endsWith('/src/lib/stellar.ts')) return `export const signWithWallet=()=>{throw new Error('no wallet in tests')};`;
        },
      },
    ],
    define: { 'import.meta.env.VITE_NETWORK': '"testnet"' },
    build: { outDir: out, emptyOutDir: true, minify: false, ssr: entry, rollupOptions: { output: { entryFileNames: 'entry.mjs' } } },
  });
  const m = await import(pathToFileURL(join(out, 'entry.mjs')).href);

  // ---- every contract error code has a message -----------------------------------------------
  // The codes come from the contract enums when the source is checked out beside the frontend;
  // the literal lists below are the fallback and the floor.
  const contracts = join(process.cwd(), '..', 'contract', 'spield', 'contracts');
  const enumCodes = async (file, name) => {
    try {
      const src = await readFile(join(contracts, file), 'utf8');
      const body = new RegExp(`pub enum ${name} \\{([\\s\\S]*?)\\n\\}`).exec(src)?.[1] ?? '';
      return [...body.matchAll(/^\s*[A-Za-z]+ = (\d+),/gm)].map((x) => Number(x[1]));
    } catch {
      return [];
    }
  };
  const seriesCodes = new Set([...Array(16).keys()].map((i) => i + 1));
  for (const c of await enumCodes('ustry-series/src/lib.rs', 'SeriesError')) seriesCodes.add(c);
  const marketCodes = new Set([120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 4, 80, 81, 83, 84, 101, 106, 5, 6, 42]);
  for (const c of await enumCodes('ustry-market/src/lib.rs', 'MarketError')) marketCodes.add(c);
  assert.ok(seriesCodes.size >= 16 && marketCodes.size >= 20);
  console.log(`checked ${seriesCodes.size} series and ${marketCodes.size} market codes`);
  for (const c of seriesCodes) assert.ok(m.SERIES_ERRORS[c], `series error #${c} has a message`);
  for (const c of marketCodes) assert.ok(m.MARKET_ERRORS[c], `market error #${c} has a message`);
  for (const table of [m.SERIES_ERRORS, m.MARKET_ERRORS, m.SAC_ERRORS, m.CLAIM_TOKEN_ERRORS, m.MARKET_TOKEN_ERRORS])
    for (const [code, text] of Object.entries(table)) {
      assert.ok(text.length > 10, `#${code} has real text`);
      assert.ok(!/[—–]/.test(text), `#${code} has no em or en dash`);
      assert.ok(!/guaranteed/i.test(text), `#${code} never calls a payout guaranteed`);
    }

  // ---- classification by the contract that reverted -------------------------------------------
  const id = (n) => StrKey.encodeContract(Buffer.alloc(32, n));
  const c = { version: 2, series: id(1), oracle: id(2), receipt: id(3), pt: id(4), yt: id(5), asset: id(6), market: id(7), expiry: 1_800_000_000, grace: 259_200 };
  const log = (contract, code) =>
    `HostError: Error(Contract, #${code})\n\nEvent log (newest first):\n   0: [Diagnostic Event] contract:${contract}, topics:[error, Error(Contract, #${code})], data:"x"\n   1: [Diagnostic Event] topics:[fn_call, ${id(9)}]`;
  const fmt = m.ustryErrorFormatter(c);
  // #12 from the series is Insolvent; #12 from the USTRY token is not a clawback.
  assert.match(fmt(log(c.series, 12), 'withdraw_receipts'), /holds less USTRY than it owes/);
  assert.doesNotMatch(fmt(log(c.asset, 12), 'withdraw_receipts'), /owes|clawback/);
  assert.match(fmt(log(c.asset, 12), 'withdraw_receipts'), /too large/);
  // #10 is slippage in the series and a balance failure in the token; #13 is Binding vs trustline.
  assert.match(fmt(log(c.series, 10), 'redeem'), /less than your minimum/);
  assert.match(fmt(log(c.asset, 10), 'deposit'), /enough USTRY/);
  assert.match(fmt(log(c.asset, 13), 'deposit'), /trustline/);
  assert.match(fmt(log(c.series, 13), 'deposit'), /not linked/);
  // Every code, named by the contract that raised it, never falls through to the generic text.
  const generic = /^(USTRY )?[a-z_ ]+ (was rejected|failed with)/;
  for (const code of seriesCodes)
    assert.ok(!generic.test(fmt(log(c.series, code), 'redeem')), `series #${code}`);
  for (const code of Object.keys(m.SAC_ERRORS))
    assert.ok(!generic.test(fmt(log(c.asset, Number(code)), 'deposit')), `token #${code}`);
  // Market codes named by the market.
  for (const code of marketCodes)
    assert.ok(!generic.test(fmt(log(c.market, code), 'buy_yt_exact_out')), `market #${code}`);
  assert.match(fmt(log(c.market, 81), 'remove_liquidity'), /moved while you were confirming/);
  assert.match(fmt(log(c.market, 81), 'buy_yt_exact_out'), /price moved past your limit/);
  // Claim tokens.
  assert.match(fmt(log(c.pt, 100), 'transfer'), /allowance/);
  // The grace date is in the maturity-pending message.
  assert.match(fmt(log(c.series, 8), 'finalize'), /grace period to end on .*2027.*UTC/);
  // A redeem before finalization that fails with #3 says why.
  assert.match(fmt(log(c.series, 3), 'redeem'), /finalized/);
  // Without a contract id the method decides.
  assert.match(fmt('HostError: Error(Contract, #7)', 'deposit_split'), /older than the series allows/);
  assert.match(fmt('HostError: Error(Contract, #13)', 'deposit'), /trustline/);
  assert.match(fmt('HostError: Error(Contract, #12)', 'redeem'), /owes|refused/);
  assert.match(fmt('trustline entry is missing for account', 'deposit'), /trustline/);
  assert.match(fmt('something else', 'redeem'), /^USTRY redeem was rejected/);
  // A non-admin opening an empty pool fails auth, not a contract error.
  assert.match(m.ustryErrorFormatter(c)('HostError: Error(Auth, InvalidAction)', 'add_liquidity'), /market admin/);
  // Series 1 keeps its one translated error.
  const v1 = m.ustryErrorFormatter({ ...c, version: 1 });
  assert.match(v1('Error(Contract, #15)', 'redeem'), /frozen/);
  assert.match(v1('Error(Contract, #12)', 'redeem'), /was rejected/);

  // ---- transfer recipients --------------------------------------------------------------------
  const me = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 11));
  const friend = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 12));
  const other = id(40);
  assert.equal(m.checkRecipient('', c, me).kind, 'empty');
  assert.equal(m.checkRecipient('nonsense', c, me).kind, 'invalid');
  assert.equal(m.checkRecipient('M' + 'A'.repeat(68), c, me).kind, 'invalid');
  assert.equal(m.checkRecipient(me, c, me).kind, 'self');
  assert.equal(m.checkRecipient(` ${friend} `, c, me).kind, 'account');
  for (const own of [c.series, c.market, c.receipt, c.pt, c.yt, c.asset, c.oracle])
    assert.equal(m.checkRecipient(own, c, me).kind, 'own-contract', 'own contracts are refused');
  assert.equal(m.checkRecipient(other, c, me).kind, 'contract');
  assert.match(m.checkRecipient(other, c, me).message, /usually cannot send tokens back/);
  assert.throws(() => m.assertRecipient(c.series, c, me, true), /own contracts/);
  assert.throws(() => m.assertRecipient(other, c, me, false), /Confirm/);
  m.assertRecipient(other, c, me, true);
  m.assertRecipient(friend, c, me, false);
  const { market: _market, ...noMarket } = c;
  assert.equal(m.checkRecipient(c.series, noMarket, me).kind, 'own-contract');

  // ---- split and deposit_split share one min_face bound ---------------------------------------
  // $1.10 NAV: factor 1e18 / 1.10. 10 USTRY face is floor(10 * 1.10), minus 0.05%.
  const factor = (10n ** 18n * 10n ** 8n) / 110_000_000n;
  assert.equal(m.faceFor(100_000_000n, factor), 110_000_000n - (110_000_000n * 0n), 'rounded down');
  assert.equal(m.minFaceFor(100_000_000n, factor), (m.faceFor(100_000_000n, factor) * 9995n) / 10_000n);
  assert.ok(m.minFaceFor(100_000_000n, factor) < m.faceFor(100_000_000n, factor));
  assert.equal(m.minFaceFor(5n, 0n), 0n, 'no factor, no bound');

  // ---- finalize ---------------------------------------------------------------------------------
  const graceEnd = 1_795_899_930 + 259_200;
  assert.equal(m.finalizeSignatures({ syncChangesPayout: false }, graceEnd, graceEnd + 60), 1);
  assert.equal(m.finalizeSignatures({ syncChangesPayout: true }, graceEnd, graceEnd + 60), 2, 'grace path, behind: sync first');
  assert.equal(m.finalizeSignatures({ syncChangesPayout: true }, graceEnd, graceEnd - 1_800), 2, 'within the hour before the boundary: sync first');
  assert.equal(m.finalizeSignatures({ syncChangesPayout: true }, graceEnd, graceEnd - 2 * 3_600), 1, 'before grace, finalize folds the feed itself');
  assert.equal(m.finalizeSignatures({ syncChangesPayout: true }, null), 2, 'unknown grace: the safe side');
  assert.equal(m.onGracePath(1_795_899_930, 259_200, graceEnd - 2 * 3_600), false);
  assert.equal(m.onGracePath(1_795_899_930, 259_200, graceEnd - 1_800), true);
  assert.equal(m.onGracePath(1_795_899_930, undefined), true);
  assert.match(m.finalizeBlockedReason(1_795_899_930 + 259_200), /not possible yet.*grace period to end on Dec \d+, 2026/);
  assert.match(m.finalizeBlockedReason(null), /post-expiry|after expiry/);

  // ---- empty pool and first liquidity -----------------------------------------------------------
  const pool = (pt, asset, shares) => ({ ptReserve: pt, assetReserve: asset, totalShares: shares });
  assert.equal(m.poolIsEmpty(pool(0n, 0n, 0n)), true);
  assert.equal(m.poolIsEmpty(pool(1_000n, 1_000n, 1_000n)), true, 'only the locked dust left');
  assert.equal(m.poolIsEmpty(pool(5_000_000n, 5_000_000n, 5_000_000n)), false);
  assert.equal(m.poolIsEmpty(pool(2_000n, 2_000n, 5_000n)), false, 'a live pool with small reserves still takes proportional adds');
  assert.equal(m.poolIsEmpty(pool(0n, 5_000_000n, 5_000_000n)), true, 'a zero reserve reopens like the contract');
  // PT share of a first deposit, valued in face at the factor, as the contract does.
  const share = m.firstDepositPtShare(100_000_000n, 90_000_000n, factor); // 10 PT + 9 USTRY ($9.9)
  assert.ok(share > 500_000_000_000n && share < 510_000_000_000n, `about 50%: ${share}`);
  assert.equal(m.firstDepositInBand(share), true);
  assert.equal(m.firstDepositInBand(m.firstDepositPtShare(1n, 1_000_000_000n, factor)), false, 'under 1% PT');
  assert.equal(m.firstDepositInBand(m.firstDepositPtShare(1_000_000_000n, 1n, factor)), false, 'over 99% PT');
  assert.equal(m.firstDepositPtShare(0n, 0n, factor), 0n);

  // ---- cap room: receipt cap vs split cap, and the older single cap ------------------------------
  const U = 10_000_000n;
  const caps = (receipts, backing, cap, splitCap) => ({ state: { receipts, backing }, cap, splitCap });
  // New shape: receipt cap full, split cap open. A deposit is blocked, a split or YT buy is not.
  const receiptsFull = caps(100n * U, 20n * U, 100n * U, 50n * U);
  assert.equal(m.capRoom('deposit', receiptsFull), 0n, 'receipt cap full blocks a deposit');
  assert.equal(m.capRoom('split', receiptsFull), 30n * U, 'backing 20 of 50 leaves 30 to split');
  // Split cap full, receipt cap open: the reverse.
  const splitFull = caps(10n * U, 50n * U, 100n * U, 50n * U);
  assert.equal(m.capRoom('split', splitFull), 0n, 'split cap full blocks a split or YT buy');
  assert.equal(m.capRoom('deposit', splitFull), 90n * U, 'backing does not count against the receipt cap');
  // Exact boundary: an amount equal to the room fits, one unit more does not.
  const older = caps(60n * U, 30n * U, 100n * U, null);
  const overCap = (kind, d, amount) => amount > m.capRoom(kind, d);
  assert.equal(overCap('split', receiptsFull, 30n * U), false, 'exactly the room is allowed');
  assert.equal(overCap('split', receiptsFull, 30n * U + 1n), true, 'one unit over the room is refused');
  assert.equal(overCap('deposit', receiptsFull, 1n), true, 'a full receipt cap refuses even one unit');
  assert.equal(overCap('deposit', older, 10n * U), false);
  assert.equal(overCap('deposit', older, 10n * U + 1n), true);
  assert.equal(m.capRoom('deposit', caps(99n * U, 0n, 100n * U, 50n * U)), 1n * U, 'one USTRY of receipt room');
  // Over-full (an admin lowered a cap below what is held): room is zero, never negative.
  assert.equal(m.capRoom('deposit', caps(120n * U, 0n, 100n * U, 50n * U)), 0n);
  assert.equal(m.capRoom('split', caps(0n, 60n * U, 100n * U, 50n * U)), 0n);
  // Older series: no split cap, one cap over receipts + backing for every entry.
  assert.equal(m.capRoom('deposit', older), 10n * U, 'combined rule for a deposit');
  assert.equal(m.capRoom('split', older), 10n * U, 'combined rule for a split');
  assert.equal(m.capRoom('deposit', caps(70n * U, 30n * U, 100n * U, null)), 0n, 'combined cap exactly full');
  assert.equal(m.capRoom('split', caps(70n * U, 31n * U, 100n * U, null)), 0n, 'combined cap over-full');
  assert.match(m.SERIES_ERRORS[15], /receipt cap.*split cap|split cap.*receipt cap/i);
  assert.match(m.SERIES_ERRORS[15], /Exits still work/);

  console.log('PASS: cap room for both cap shapes, every series and market error code has a message, errors are classified by the reverting contract, transfer recipients, finalize and split helpers, empty-pool rules.');
} finally {
  await rm(temporary, { recursive: true, force: true });
}
