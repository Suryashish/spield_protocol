// Proof for the "Minimum received" line on the sell tabs (reviewer point #14).
//
// The line on screen comes from `sellMinimum()`. This test checks that the transaction the wallet
// is asked to sign carries that same floor as its `min_out` argument, for each of the four Stellar
// sell routes, and that a trade is refused before signing when the price has moved past the
// reviewed minimum.
//
//   node scripts/test-sell-minimum.mjs
//
// It runs against the live mainnet Series 4 contracts, but ONLY simulates: the wallet module is
// replaced by a recorder that captures the transaction it is handed and then refuses to sign, so
// nothing is ever signed or sent. All testnet Blend series have expired, so their markets cannot
// price a sale.
//
// YT routes go the whole real way: simulation of the real call, then build, simulate, assemble,
// and the wallet prompt, using an account that holds Series 4 YT (SELL_TEST_YT_WALLET).
// PT routes: every Series 4 PT sits in contracts (the market and the vault; Horizon lists no
// account holding any), so no account can simulate a PT sale. For those the minimum comes from
// the view quote, which is the fallback the panel uses too, and the call is captured where it is
// built (`writeContract`'s arguments) instead of at the wallet. The floor is chosen by the same
// code on every route, so the two halves together cover it.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { Networks, TransactionBuilder, scValToNative } from '@stellar/stellar-sdk';
import { build } from 'vite';

const YT_WALLET = process.env.SELL_TEST_YT_WALLET ?? 'GBUPDAQJPIYQWTJGVPYSBAK5BOHC3DP7ED3AKDAEZ7FJD7NOX56Z7YDF'; // the deployer
const PT_WALLET = process.env.SELL_TEST_PT_WALLET ?? 'GDVY6VGSUSGE4MYQJ5FAU6NGZUEGU5AAIYB57IK4MAU7GTQOIZAS6MNM'; // the team wallet
const SERIES = process.env.SELL_TEST_SERIES ?? 'mainnet-series-4';
const REFUSED = 'test recorder: refused to sign';

const temporary = await mkdtemp(join(process.cwd(), '.sell-minimum-test-'));
let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ok  ${name}`);
};

try {
  const entry = join(temporary, 'entry.ts');
  await writeFile(entry, `export * from '../src/lib/config';export * from '../src/lib/srstack';`);
  await build({
    configFile: false,
    logLevel: 'silent',
    mode: 'mainnet',
    resolve: { alias: { '@': join(process.cwd(), 'src') } },
    plugins: [{
      name: 'recording-wallet',
      // In 'build' mode, writeContract records its arguments and stops before simulation.
      transform: (code, id) => (id.endsWith('/src/lib/soroban.ts')
        ? code.replace('export const writeContract = async (', 'const realWriteContract = async (') + `
export const writeContract = (...a) => {
  if (globalThis.__writeMode !== 'build') return realWriteContract(...a);
  (globalThis.__builtCalls ??= []).push({ method: a[2], args: a[3] });
  return Promise.reject(new Error(${JSON.stringify(REFUSED)}));
};`
        : undefined),
      load: (id) => (id.endsWith('/src/lib/stellar.ts')
        ? `export const signWithWallet = async (xdr) => {
             (globalThis.__signRequests ??= []).push(xdr);
             return { signedTxXdr: '', error: { message: ${JSON.stringify(REFUSED)} } };
           };`
        : undefined),
    }],
    build: { ssr: true, outDir: join(temporary, 'lib'), rollupOptions: { input: entry, output: { entryFileNames: 'lib.mjs' } } },
  });
  const app = await import(pathToFileURL(join(temporary, 'lib', 'lib.mjs')).href);
  assert.equal(app.NETWORK_KEY, 'mainnet', 'build must target mainnet');
  app.setActiveSeriesId(SERIES);
  assert.equal(app.getActiveSeriesId(), SERIES);

  const requests = () => (globalThis.__signRequests ??= []);
  /** The `min_out` (third argument) of the one contract call in a recorded transaction. */
  const signedMinOut = (xdrText) => {
    const tx = TransactionBuilder.fromXDR(xdrText, Networks.PUBLIC);
    const fn = tx.operations[0].func;
    const args = fn.invokeContract().args();
    return { method: fn.invokeContract().functionName().toString(), minOut: BigInt(scValToNative(args[2])) };
  };
  const built = () => (globalThis.__builtCalls ??= []);
  const captured = () => requests().length + built().length;
  /** Run a sell, expect the recorder's refusal, return the min_out it was about to send. */
  const attempt = async (run) => {
    const before = captured();
    await assert.rejects(run, (e) => e.message.includes(REFUSED), 'the trade should reach the recorder');
    assert.equal(captured(), before + 1, 'exactly one capture');
    if (globalThis.__writeMode === 'build') {
      const call = built().at(-1);
      return { method: call.method, minOut: BigInt(scValToNative(call.args[2])) };
    }
    return signedMinOut(requests().at(-1));
  };

  const SLIP = 50n; // the panel's default, 0.5%
  const AMOUNT = BigInt(process.env.SELL_TEST_AMOUNT ?? '1000000'); // 0.1 PT or YT
  const fmt = (v) => (Number(v) / 1e7).toFixed(7);

  const W = YT_WALLET;
  const P = PT_WALLET;
  const routes = [
    { route: 'sellYtForSr', wallet: W, mode: 'wallet', method: 'sell_yt_exact_in', sell: (shown) => app.sellYtForSr(W, AMOUNT, SLIP, shown) },
    { route: 'sellYtToUsdc', wallet: W, mode: 'wallet', method: 'sell_yt_exact_in', sell: (shown) => app.sellYtToUsdc(W, AMOUNT, undefined, SLIP, shown) },
    { route: 'sellPtForSr', wallet: P, mode: 'build', method: 'swap_exact_pt_for_sr', sell: (shown) => app.sellPtForSr(P, AMOUNT, SLIP, shown) },
    { route: 'sellPtForUsdc', wallet: P, mode: 'build', method: 'sell_pt_for_usdc', sell: (shown) => app.sellPtForUsdc(P, AMOUNT, SLIP, shown) },
  ];

  console.log(`mainnet ${SERIES}, ${fmt(AMOUNT)} in, slippage ${SLIP} bps`);
  for (const r of routes) {
    globalThis.__writeMode = r.mode;
    const WALLET = r.wallet;
    const shown = await app.sellMinimum(r.route, WALLET, AMOUNT, SLIP);
    assert.ok(shown, `${r.route}: the pool should price the sale`);
    // YT: from simulating the real call. PT: no account holds any, so the view answers.
    assert.equal(shown.simulated, r.mode === 'wallet', `${r.route}: unexpected source for the minimum`);
    console.log(`  ${r.route} (${r.mode === 'wallet' ? 'simulated, captured at the wallet' : 'view quote, captured at build'}): shown "Minimum received" ${fmt(shown.minOut)} ${shown.unit} (expected ${fmt(shown.expected)})`);

    await check(`${r.route}: the shown minimum is the quote less the slippage setting`, async () => {
      assert.equal(shown.minOut, shown.expected - (shown.expected * SLIP) / 10_000n);
    });
    await check(`${r.route}: the signed min_out is never below the minimum on screen`, async () => {
      const signed = await attempt(() => r.sell(shown.minOut));
      assert.equal(signed.method, r.method);
      assert.ok(signed.minOut >= shown.minOut, `signed ${signed.minOut} < shown ${shown.minOut}`);
      // and it is the same number, unless the price improved between review and signing
      const fresh = await app.sellMinimum(r.route, WALLET, AMOUNT, SLIP);
      const ceiling = fresh.minOut > shown.minOut ? fresh.minOut : shown.minOut;
      assert.ok(signed.minOut <= ceiling + 1n, `signed ${signed.minOut} above both shown and fresh minimums`);
      console.log(`        signed min_out ${fmt(signed.minOut)} (shown ${fmt(shown.minOut)})`);
    });
    await check(`${r.route}: a price below the reviewed minimum is refused before the wallet opens`, async () => {
      const before = captured();
      await assert.rejects(() => r.sell(shown.expected + 1n), (e) => e.message === app.PRICE_MOVED_SINCE_REVIEW);
      assert.equal(captured(), before, 'nothing may reach the wallet');
    });
    await check(`${r.route}: with no reviewed minimum the floor is the fresh one`, async () => {
      const signed = await attempt(() => r.sell(undefined));
      const fresh = await app.sellMinimum(r.route, WALLET, AMOUNT, SLIP);
      const gap = signed.minOut > fresh.minOut ? signed.minOut - fresh.minOut : fresh.minOut - signed.minOut;
      assert.ok(gap * 10_000n <= fresh.minOut, `signed ${signed.minOut} vs fresh ${fresh.minOut}`); // within 1 bp (the index ticks)
    });
  }

  await check('sellYtToUsdc follows the slippage setting (it used a fixed 1% before)', async () => {
    globalThis.__writeMode = 'wallet';
    const WALLET = W;
    const at = async (bps) => {
      const m = await app.sellMinimum('sellYtToUsdc', WALLET, AMOUNT, bps);
      const signed = await attempt(() => app.sellYtToUsdc(WALLET, AMOUNT, undefined, bps, m.minOut));
      return { m, signed };
    };
    const tight = await at(10n);
    const loose = await at(300n);
    assert.ok(tight.signed.minOut > loose.signed.minOut, 'a tighter setting must sign a higher floor');
    assert.equal(tight.m.minOut, tight.m.expected - (tight.m.expected * 10n) / 10_000n);
    assert.equal(loose.m.minOut, loose.m.expected - (loose.m.expected * 300n) / 10_000n);
    console.log(`        0.1% -> ${fmt(tight.signed.minOut)} SR, 3% -> ${fmt(loose.signed.minOut)} SR`);
  });

  await check('nothing was signed or sent', async () => {
    assert.ok(requests().length > 0 && built().length > 0);
    // every request ended at the recorder's refusal; there is no key in this process to sign with
  });

  console.log(`\n${passed} checks passed`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
