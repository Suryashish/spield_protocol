// Offline checks for src/lib/ustry-market.ts: the pure helpers the trade and liquidity panels rely
// on. Builds the real module with Vite (as test-ustry.mjs does); no network access.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';

const temporary = await mkdtemp(join(process.cwd(), '.ustry-market-test-'));
try {
  const entry = join(temporary, 'entry.ts');
  await writeFile(entry, `export * from '../src/lib/ustry-market';export * from '../src/lib/ustry-route';`);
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
    build: {
      outDir: out,
      emptyOutDir: true,
      minify: false,
      ssr: entry,
      rollupOptions: { output: { entryFileNames: 'entry.mjs' } },
    },
  });
  const m = await import(pathToFileURL(join(out, 'entry.mjs')).href);

  // ---- proportionalAdd mirrors add_liquidity's follow-on branch -------------------------------
  // The contract mints shares = min(⌊pt·T/Rpt⌋, ⌊as·T/Ras⌋) and pulls ⌊shares·R/T⌋ of each leg.
  // The helper must offer enough USTRY that the PT leg is the binding one, so the shares it
  // predicts are what the contract mints, and neither pull may exceed what the user offered.
  const contract = (s, ptIn, asIn) => {
    const byPt = (ptIn * s.totalShares) / s.ptReserve;
    const byAs = (asIn * s.totalShares) / s.assetReserve;
    const shares = byPt < byAs ? byPt : byAs;
    return {
      shares,
      pullPt: (shares * s.ptReserve) / s.totalShares,
      pullAs: (shares * s.assetReserve) / s.totalShares,
    };
  };
  const pools = [
    { ptReserve: 1_080_000_000_000n, assetReserve: 1_000_000_000_000n, totalShares: 1_039_230_484_541n },
    { ptReserve: 7n, assetReserve: 3n, totalShares: 5n },
    { ptReserve: 123_456_789n, assetReserve: 987_654_321n, totalShares: 333_333_333n },
  ];
  for (const s of pools) {
    for (const ptIn of [1n, 9n, 10_000_000n, 123_456_789_012n]) {
      const p = m.proportionalAdd(s, ptIn);
      const c = contract(s, ptIn, p.assetIn);
      assert.equal(c.shares, p.shares, 'predicted shares are what the contract mints');
      assert.ok(c.pullPt <= ptIn && c.pullAs <= p.assetIn, 'never pulls more than offered');
    }
  }
  assert.equal(m.proportionalAdd({ ptReserve: 0n, assetReserve: 0n, totalShares: 0n }, 5n), null, 'first LP chooses');

  // ---- error mapping covers every market code -------------------------------------------------
  for (const code of [120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 4, 80, 81, 83, 84, 101, 106]) {
    const text = m.marketErrorFormatter(`HostError: Error(Contract, #${code})`, 'buy_yt_exact_out');
    assert.ok(!text.includes('was rejected'), `code ${code} has a specific message`);
  }
  assert.match(m.marketErrorFormatter('HostError: Error(Contract, #121)', 'x'), /stale/i);
  assert.match(m.marketErrorFormatter('HostError: Error(Contract, #126)', 'x'), /pro-rata/);
  assert.match(m.marketErrorFormatter('something else', 'sell_yt_exact_in'), /^sell yt exact in was rejected/);
  // Token failures inside trade / LP calls get their own message; elsewhere they stay generic.
  for (const method of ['swap_exact_asset_for_pt', 'swap_exact_pt_for_asset', 'buy_yt_exact_out', 'sell_yt_exact_in', 'add_liquidity', 'remove_liquidity'])
    for (const code of [3, 10, 11, 13])
      assert.ok(!m.marketErrorFormatter(`HostError: Error(Contract, #${code})`, method).includes('was rejected'), `${method} #${code}`);
  assert.match(m.marketErrorFormatter('HostError: Error(Contract, #10)', 'swap_exact_asset_for_pt'), /enough USTRY/);
  assert.match(m.marketErrorFormatter('HostError: Error(Contract, #3)', 'sell_yt_exact_in'), /PT or YT/);
  assert.match(m.marketErrorFormatter('HostError: Error(Contract, #10)', 'set_timelock'), /waiting period/);
  assert.match(m.marketErrorFormatter('HostError: Error(Contract, #999)', 'set_timelock'), /^set timelock was rejected/);

  // ---- percent formatting -----------------------------------------------------------------------
  assert.equal(m.pct(35_000_000_000n), '3.50%');
  assert.equal(m.pct(0n), '0.00%');

  // ---- solveYtFace: budget → largest face whose cost fits ---------------------------------------
  // A convex cost curve, like the AMM's: price per unit of face rises with size (price impact).
  const convex = (perFace, impact, limit) => async (face) => {
    if (face > limit) return 0n; // the pool cannot fill it: no quote
    const f = Number(face);
    return BigInt(Math.ceil(f * perFace * (1 + impact * f)));
  };
  for (const [perFace, impact, limit, budget] of [
    [0.004, 1e-12, 10n ** 13n, 1_000_000n],
    [0.004, 1e-10, 10n ** 13n, 50_000_000n],
    [0.02, 5e-11, 10n ** 13n, 3_000_000_000n],
    [0.004, 1e-12, 2_000_000_000n, 50_000_000n], // pool-limited: the budget cannot all be used
  ]) {
    const q = convex(perFace, impact, limit);
    const { face, cost } = await m.solveYtFace(budget, q);
    assert.ok(face > 0n, `fills something for budget ${budget}`);
    assert.equal(cost, await q(face), 'reported cost is the quote for the returned face');
    assert.ok(cost <= budget, `never over budget: ${cost} > ${budget}`);
    if (limit === 10n ** 13n) assert.ok(cost * 1000n >= budget * 990n, `uses ≥99% of the budget: ${cost} of ${budget}`);
  }
  assert.deepEqual(await m.solveYtFace(0n, async () => 1n), { face: 0n, cost: 0n });
  assert.deepEqual(await m.solveYtFace(100n, async () => 0n), { face: 0n, cost: 0n }, 'no quote at all → nothing');

  // ---- splitAdvice: Blend's calibration (2.15 bps per 1% of the smaller side, 0.1% floor) ------
  const pool = { ptReserve: 1_000_000_000n, assetReserveUsd: 2_000_000_000n };
  assert.equal(m.splitAdvice(10_000_000n, pool), null, '1% of pool (2.15 bps) stays silent');
  const big = m.splitAdvice(100_000_000n, pool);
  assert.deepEqual(big, { pctOfPool: 10, estimatedGainBps: 21, slices: 5 }, '10% of the smaller side');
  assert.equal(m.splitAdvice(100_000_000n, null), null);

  // ---- fee and face conversions ------------------------------------------------------------------
  const now = 1_800_000_000;
  assert.equal(m.feePct(1_000_000_000n, now, now), 0, 'no time left, no fee');
  assert.ok(Math.abs(m.feePct(1_000_000_000n, now + 365 * 86400, now) - 0.10005) < 1e-4, '0.10%/yr for a year');
  // factor for $1.08: one USTRY is $1.08 of face, rounded down as the series does.
  const factor = (10n ** 8n * 10n ** 18n + 108_000_000n - 1n) / 108_000_000n;
  assert.equal(m.ustryToFace(10_000_000n, factor), 10_799_999n);
  assert.equal(m.ustryToFace(5n, 0n), 0n);

  // ---- routes: what the "How your funds move" strips draw (and the panels run, edge by edge) ----
  const shape = (r) => ({ nodes: r.nodes.map((n) => n.label), edges: r.edges.map((e) => `${e.kind}:${e.label}`) });
  assert.deepEqual(shape(m.swapRoute('buy')), { nodes: ['USDC', 'USTRY'], edges: ['dex:Stellar DEX'] });
  assert.deepEqual(shape(m.swapRoute('sell')), { nodes: ['USTRY', 'USDC'], edges: ['dex:Stellar DEX'] });
  const routes = {
    'buy pt ustry': [['USTRY', 'PT'], ['market:Buy PT']],
    'buy pt usdc': [['USDC', 'USTRY', 'PT'], ['dex:Stellar DEX', 'market:Buy PT']],
    'buy yt sustry': [['sUSTRY', 'USTRY', 'YT'], ['series:Withdraw', 'market:Buy YT']],
    'sell pt ustry': [['PT', 'USTRY'], ['market:Sell PT']],
    'sell yt usdc': [['YT', 'USTRY', 'USDC'], ['market:Sell YT', 'dex:Stellar DEX']],
    'sell pt sustry': [['PT', 'USTRY', 'sUSTRY'], ['market:Sell PT', 'series:Deposit']],
  };
  for (const [key, [nodes, edges]] of Object.entries(routes)) {
    const [side, leg, asset] = key.split(' ');
    assert.deepEqual(shape(m.tradeRoute(side, leg, asset)), { nodes, edges }, key);
  }
  // Every two-asset route is exactly one more signature than the direct USTRY one.
  for (const side of ['buy', 'sell'])
    for (const leg of ['pt', 'yt']) {
      assert.equal(m.tradeRoute(side, leg, 'ustry').edges.length, 1);
      assert.equal(m.tradeRoute(side, leg, 'usdc').edges.length, 2);
      assert.equal(m.tradeRoute(side, leg, 'sustry').edges.length, 2);
    }

  console.log('PASS: proportional adds match the contract to the stroop, every market error is mapped, YT budget solver, split advice, fee, trade and swap routes, formatting.');
} finally {
  await rm(temporary, { recursive: true, force: true });
}
