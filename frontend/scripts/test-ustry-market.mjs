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
  await writeFile(entry, `export * from '../src/lib/ustry-market';`);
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
  for (const code of [120, 121, 122, 123, 124, 125, 126, 127, 128, 4, 80, 81, 83, 84, 101, 106]) {
    const text = m.marketErrorFormatter(`HostError: Error(Contract, #${code})`, 'buy_yt_exact_out');
    assert.ok(!text.includes('was rejected'), `code ${code} has a specific message`);
  }
  assert.match(m.marketErrorFormatter('HostError: Error(Contract, #121)', 'x'), /stale/i);
  assert.match(m.marketErrorFormatter('HostError: Error(Contract, #126)', 'x'), /pro-rata/);
  assert.match(m.marketErrorFormatter('something else', 'sell_yt_exact_in'), /^sell yt exact in was rejected/);

  // ---- percent formatting -----------------------------------------------------------------------
  assert.equal(m.pct(35_000_000_000n), '3.50%');
  assert.equal(m.pct(0n), '0.00%');

  console.log('PASS: proportional adds match the contract to the stroop, every market error is mapped, formatting.');
} finally {
  await rm(temporary, { recursive: true, force: true });
}
