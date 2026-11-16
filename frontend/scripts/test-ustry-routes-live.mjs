// Live testnet end-to-end test of every USTRY funding route, driven through the real UI.
//
// A fresh friendbot account (or USTRY_E2E_SECRET) is funded with Circle test USDC from the
// testnet DEX. The dev server is started with the wallet module replaced by a signer holding
// that key, so every click signs and submits a real testnet transaction. After each action the
// script re-reads the chain itself and checks the balances moved as the route said they would.
//
//   pnpm run test:ustry:routes:live
//
// Testnet only. Never point this at mainnet: it signs whatever the UI asks it to sign.
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { build, createServer } from 'vite';
import { chromium } from 'playwright';
import { Asset, BASE_FEE, Horizon, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';

const HORIZON = 'https://horizon-testnet.stellar.org';
const CIRCLE = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USTRY_ISSUER = 'GC3CW7EDYRTWQ635VDIGY6S4ZUF5L6TQ7AA4MWS7LEQDBLUSZXV7UPS4';
const SERIES_ID = 'testnet-ustry-2';
const PORT = 4187;
const shots = process.env.USTRY_E2E_SHOTS ?? join(tmpdir(), 'spield-ustry-e2e');
const horizon = new Horizon.Server(HORIZON);
const usdc = new Asset('USDC', CIRCLE);
const ustry = new Asset('USTRY', USTRY_ISSUER);
const log = (...a) => console.log('·', ...a);

// ---- account ----------------------------------------------------------------------------
const key = process.env.USTRY_E2E_SECRET ? Keypair.fromSecret(process.env.USTRY_E2E_SECRET) : Keypair.random();
const wallet = key.publicKey();
async function submitClassic(ops) {
  const account = await horizon.loadAccount(wallet);
  const b = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET });
  ops.forEach((op) => b.addOperation(op));
  const tx = b.setTimeout(120).build();
  tx.sign(key);
  return horizon.submitTransaction(tx);
}
async function balanceOf(asset) {
  const account = await horizon.loadAccount(wallet);
  const line = account.balances.find((b) => b.asset_code === asset.code && b.asset_issuer === asset.issuer);
  return line ? BigInt(Math.round(Number(line.balance) * 1e7)) : 0n;
}
if (!process.env.USTRY_E2E_SECRET) {
  log('funding fresh testnet account', wallet);
  const r = await fetch(`https://friendbot.stellar.org/?addr=${wallet}`);
  assert.ok(r.ok, `friendbot failed: ${r.status}`);
  await submitClassic([Operation.changeTrust({ asset: usdc }), Operation.changeTrust({ asset: ustry })]);
  await submitClassic([
    Operation.pathPaymentStrictSend({
      sendAsset: Asset.native(),
      sendAmount: '300',
      destination: wallet,
      destAsset: usdc,
      destMin: '100',
      path: [],
    }),
  ]);
}
log('wallet', wallet, 'USDC', Number(await balanceOf(usdc)) / 1e7);
// Throwaway testnet key, kept beside the screenshots so a rerun can reuse the funded account.
await mkdir(shots, { recursive: true });
await writeFile(join(shots, 'account.secret'), key.secret() + '\n', { mode: 0o600 });

// ---- chain reads through the app's own library ------------------------------------------
const temporary = await mkdtemp(join(process.cwd(), '.ustry-e2e-'));
await mkdir(shots, { recursive: true });
let server;
let browser;
try {
  const entry = join(temporary, 'entry.ts');
  await writeFile(entry, `export * from '../src/lib/config';export * from '../src/lib/ustry';`);
  await build({
    configFile: false,
    logLevel: 'silent',
    resolve: { alias: { '@': join(process.cwd(), 'src') } },
    plugins: [{ name: 'no-wallet', load: (id) => (id.endsWith('/src/lib/stellar.ts') ? 'export const signWithWallet=()=>{throw new Error("read only")};' : undefined) }],
    define: { 'import.meta.env.VITE_NETWORK': '"testnet"' },
    build: { ssr: true, outDir: join(temporary, 'lib'), rollupOptions: { input: entry, output: { entryFileNames: 'lib.mjs' } } },
  });
  const app = await import(pathToFileURL(join(temporary, 'lib', 'lib.mjs')));
  const series = app.getSeriesById(SERIES_ID);
  const snapshot = async () => {
    const s = await app.readUstry(series, wallet);
    return {
      pt: s.holding.pt,
      yt: s.holding.yt,
      receipt: s.holding.receipt,
      factor: s.state.factor,
      custody: s.custody,
      owed: s.state.receipts + s.state.backing,
      usdc: await balanceOf(usdc),
      ustry: await balanceOf(ustry),
    };
  };
  const pre = await app.readUstry(series, null);
  assert.ok(pre.entryOpen, 'Series 2 is not open for deposits (stale NAV?). Run the relay, then retry.');

  // ---- the real UI, with a signer in place of the wallet extension ----------------------
  const stub = `import { Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
const kp = Keypair.fromSecret(${JSON.stringify(key.secret())});
export const activeWallet = () => ({ id: 'freighter' });
export const shortenAddress = (a, lead = 4, tail = 4) => (!a ? '' : a.length <= lead + tail ? a : a.slice(0, lead) + '…' + a.slice(-tail));
export const restoreConnection = async () => kp.publicKey();
export const connectWallet = async () => kp.publicKey();
export const disconnectWallet = async () => {};
export const getWalletNetwork = async () => null;
export const watchWallet = () => () => {};
export const signWithWallet = async (xdr, opts) => {
  const tx = TransactionBuilder.fromXDR(xdr, opts.networkPassphrase);
  tx.sign(kp);
  window.__signed = (window.__signed || 0) + 1;
  return { signedTxXdr: tx.toXDR() };
};`;
  process.env.USTRY_RELAY = '0';
  // The library build above set NODE_ENV=production for this process; the dev server must not
  // inherit it, or React compiles without the Fast Refresh preamble its modules expect.
  process.env.NODE_ENV = 'development';
  process.env.VITE_NETWORK = 'testnet';
  server = await createServer({
    server: { host: '127.0.0.1', port: PORT, strictPort: true },
    logLevel: 'error',
    plugins: [{ name: 'e2e-wallet', enforce: 'pre', load: (id) => (id.endsWith('/src/lib/stellar.ts') ? stub : undefined) }],
  });
  await server.listen();
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1360, height: 1000 } });
  await context.addInitScript(
    ({ id }) => {
      try {
        localStorage.setItem('spield.series.testnet.ustry', id);
        localStorage.setItem('spield.ustry.fundAsset', 'usdc');
        // The first-visit guided tour navigates between sections; mark it seen.
        localStorage.setItem('spield_app_tour_completed_v2', 'true');
      } catch {
        /* storage optional */
      }
      // Every route-strip transition, in order: the evidence that each step lit up.
      window.__route = [];
      new MutationObserver(() => {
        const el = document.querySelector('[data-testid="fund-route"]');
        if (!el) return;
        const entry = `${el.dataset.progress}${el.dataset.step !== undefined ? ':' + el.dataset.step : ''}`;
        if (window.__route.at(-1) !== entry) window.__route.push(entry);
      }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-progress', 'data-step'], childList: true });
    },
    { id: SERIES_ID },
  );
  const page = await context.newPage();
  page.on('pageerror', (e) => console.error('page error:', e.message));
  const base = `http://127.0.0.1:${PORT}`;
  // The first load can race Vite's dependency optimizer (the stubbed wallet module drops the
  // real one's imports) and boot half-initialized; a reload settles it.
  async function load(path, ready) {
    for (let attempt = 1; ; attempt++) {
      await page.goto(`${base}/${path}`);
      try {
        await ready().waitFor({ timeout: 25_000 });
        return;
      } catch (e) {
        if (attempt === 3) throw e;
        log(`  reload ${path} (attempt ${attempt} did not boot)`);
      }
    }
  }
  await load('deposit', () => page.getByLabel('Yield source', { exact: true }));
  await page.getByLabel('Yield source', { exact: true }).selectOption('ustry');

  async function open(path) {
    await load(path, () => page.getByTestId('fund-route'));
    const skip = page.getByRole('button', { name: 'Skip' });
    if (await skip.count()) await skip.first().click().catch(() => {});
    // Wallet restored and balances loaded: the USDC option shows a balance figure.
    try {
      await page.waitForFunction(() => /Bal\s+\d/.test(document.body.innerText), null, { timeout: 60_000 });
    } catch (e) {
      await page.screenshot({ path: join(shots, `${path}-not-ready.png`), fullPage: true });
      throw e;
    }
  }

  /** Switches the card's direction toggle (Deposit / Combine, Wrap / Unwrap). */
  async function direction(name) {
    await page.locator('[aria-label="Direction"] button', { hasText: new RegExp(`^${name}`) }).click();
  }

  /**
   * Picks USDC or USTRY as the funding side: "Pay with" on entry, "Receive in" on exit. (The SR
   * Wrapper also has a picker on the other side, sUSTRY or USTRY, which these routes leave on sUSTRY.)
   */
  async function choose(asset, entering) {
    const picker = page.getByRole('combobox', { name: entering ? 'Pay with' : 'Receive in', exact: true });
    if ((await picker.textContent()).includes(asset)) return;
    await picker.click();
    await page.getByRole('option', { name: new RegExp(`^${asset}`) }).click();
    for (let i = 0; i < 20 && !(await picker.textContent()).includes(asset); i++) await page.waitForTimeout(250);
  }

  /** One user action: choose direction and asset, type the amount, sign, wait for the outcome. */
  async function act({ title, direction: mode, asset, amount, signatures, check, shot }) {
    log(title);
    const before = await snapshot();
    await direction(mode);
    await choose(asset, /^(Deposit|Wrap)/.test(mode));
    const value = typeof amount === 'function' ? amount(before) : amount;
    await page.getByLabel('You pay').fill(value);
    const submit = page.locator('button.w-full', { hasText: new RegExp(`^(Deposit|Combine|Redeem|Wrap|Unwrap)( to)? ${asset}$`) });
    await submit.waitFor();
    for (let i = 0; i < 60 && !(await submit.isEnabled()); i++) await page.waitForTimeout(500);
    assert.ok(await submit.isEnabled(), `${title}: action never became available (${await submit.textContent()})`);
    const signedBefore = await page.evaluate(() => window.__signed || 0);
    const routeStart = await page.evaluate(() => window.__route.length);
    await submit.click();
    if (shot) {
      await page.waitForSelector('[data-testid="fund-route"][data-progress="running"]', { timeout: 60_000 });
      await page.waitForTimeout(700);
      await page.getByTestId('fund-route').screenshot({ path: join(shots, `${shot}-running.png`) });
    }
    await page.waitForFunction(
      (start) => window.__route.slice(start).some((e) => e === 'done' || e.startsWith('failed')),
      routeStart,
      { timeout: 180_000 },
    );
    const trail = await page.evaluate((start) => window.__route.slice(start), routeStart);
    if (trail.some((e) => e.startsWith('failed'))) {
      const reason = await page.locator('[role="alert"]').allTextContents();
      await page.screenshot({ path: join(shots, `${shot ?? 'failure'}-failed.png`), fullPage: true });
      throw new Error(`${title} failed: ${trail.join(' > ')} :: ${reason.join(' | ')}`);
    }
    if (shot) await page.getByTestId('fund-route').screenshot({ path: join(shots, `${shot}-done.png`) });
    const signed = (await page.evaluate(() => window.__signed || 0)) - signedBefore;
    assert.equal(signed, signatures, `${title}: expected ${signatures} wallet signatures, saw ${signed}`);
    // Every step of the route lit up in order before the end.
    const running = trail.filter((e) => e.startsWith('running')).map((e) => Number(e.split(':')[1]));
    assert.deepEqual(running, [...Array(signatures).keys()], `${title}: route steps were ${trail.join(' > ')}`);
    // Horizon can trail the last ledger by a moment.
    let after;
    for (let i = 0; i < 6; i++) {
      after = await snapshot();
      try {
        check(before, after);
        break;
      } catch (e) {
        if (i === 5) throw e;
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    assert.ok(after.custody >= after.owed, `${title}: series custody below obligations`);
    log('  ok', { signatures: signed, trail: trail.join(' > '), pt: after.pt, yt: after.yt, receipt: after.receipt, usdc: after.usdc, ustry: after.ustry });
    return after;
  }
  const near = (actual, expected, tolerance, what) =>
    assert.ok(
      (actual > expected ? actual - expected : expected - actual) <= tolerance,
      `${what}: ${actual} not within ${tolerance} of ${expected}`,
    );
  const fmt = (n) => (Number(n) / 1e7).toFixed(7);

  // ---- Deposit page: PT + YT ----------------------------------------------------------
  await open('deposit');
  await page.screenshot({ path: join(shots, 'deposit-usdc.png') });
  await act({
    title: 'Deposit 20 USDC for PT + YT (swap, then mint)',
    direction: 'Deposit',
    asset: 'USDC',
    amount: '20',
    signatures: 2,
    shot: 'deposit-usdc',
    check: (b, a) => {
      assert.equal(b.usdc - a.usdc, 200000000n, 'USDC spent');
      assert.equal(a.ustry, b.ustry, 'all bought USTRY was deposited');
      assert.equal(a.pt - b.pt, a.yt - b.yt, 'equal PT and YT');
      // 20 USDC at ~NAV is ~20 USD face; the bound is the 2% NAV band plus slippage.
      near(a.pt - b.pt, 200000000n, 6000000n, 'PT face for 20 USDC');
    },
  });
  await act({
    title: 'Combine 8 PT + YT, receive USTRY directly',
    direction: 'Combine',
    asset: 'USTRY',
    amount: '8',
    signatures: 1,
    shot: 'combine-ustry',
    check: (b, a) => {
      assert.equal(b.pt - a.pt, 80000000n, 'PT burned');
      assert.equal(b.yt - a.yt, 80000000n, 'YT burned');
      assert.equal(a.usdc, b.usdc, 'no USDC involved');
      assert.equal(a.ustry - b.ustry, app.tokensFor(80000000n, b.factor), 'USTRY paid at the series factor');
    },
  });
  await direction('Deposit');
  await choose('USTRY', true);
  await page.screenshot({ path: join(shots, 'deposit-ustry.png') });
  await act({
    title: 'Deposit that USTRY directly for PT + YT',
    direction: 'Deposit',
    asset: 'USTRY',
    amount: (b) => fmt(b.ustry),
    signatures: 1,
    shot: 'deposit-ustry',
    check: (b, a) => {
      assert.equal(a.ustry, 0n, 'all USTRY deposited');
      assert.equal(a.usdc, b.usdc, 'no USDC involved');
      assert.equal(a.pt - b.pt, app.faceFor(b.ustry, b.factor), 'face minted at the series factor');
      assert.equal(a.pt - b.pt, a.yt - b.yt, 'equal PT and YT');
    },
  });
  await act({
    title: 'Combine everything, receive USDC (payout, then swap)',
    direction: 'Combine',
    asset: 'USDC',
    amount: (b) => fmt(b.pt < b.yt ? b.pt : b.yt),
    signatures: 2,
    shot: 'combine-usdc',
    check: (b, a) => {
      assert.equal(a.pt, 0n, 'no PT left');
      assert.equal(a.yt, 0n, 'no YT left');
      assert.equal(a.ustry, b.ustry, 'all paid USTRY was sold');
      // USD face sells back for about its face in USDC (within the 2% NAV band and slippage),
      // whatever the account held, so a rerun on a reused account still checks the real amount.
      const face = b.pt < b.yt ? b.pt : b.yt;
      near(a.usdc - b.usdc, face, face / 25n, 'USDC back for the face combined');
    },
  });

  // ---- SR Wrapper: sUSTRY receipts ----------------------------------------------------
  await open('srwrap');
  await act({
    title: 'Wrap 6 USDC into sUSTRY (swap, then deposit)',
    direction: 'Wrap',
    asset: 'USDC',
    amount: '6',
    signatures: 2,
    check: (b, a) => {
      assert.equal(b.usdc - a.usdc, 60000000n, 'USDC spent');
      assert.equal(a.ustry, b.ustry, 'all bought USTRY was wrapped');
      near(a.receipt - b.receipt, 54000000n, 2000000n, 'sUSTRY for 6 USDC at ~$1.108');
    },
  });
  await act({
    title: 'Unwrap 2 sUSTRY, receive USTRY directly',
    direction: 'Unwrap',
    asset: 'USTRY',
    amount: '2',
    signatures: 1,
    check: (b, a) => {
      assert.equal(b.receipt - a.receipt, 20000000n, 'receipts burned');
      assert.equal(a.ustry - b.ustry, 20000000n, 'one USTRY per sUSTRY');
    },
  });
  await act({
    title: 'Wrap that USTRY directly',
    direction: 'Wrap',
    asset: 'USTRY',
    amount: (b) => fmt(b.ustry),
    signatures: 1,
    check: (b, a) => {
      assert.equal(a.receipt - b.receipt, b.ustry, 'one sUSTRY per USTRY');
      assert.equal(a.ustry, 0n, 'all USTRY wrapped');
    },
  });
  await act({
    title: 'Unwrap everything, receive USDC (withdraw, then swap)',
    direction: 'Unwrap',
    asset: 'USDC',
    amount: (b) => fmt(b.receipt),
    signatures: 2,
    check: (b, a) => {
      assert.equal(a.receipt, 0n, 'no receipts left');
      assert.equal(a.ustry, b.ustry, 'all withdrawn USTRY was sold');
      const worth = app.faceFor(b.receipt, b.factor); // USD value of the receipts at the NAV high
      near(a.usdc - b.usdc, worth, worth / 25n, 'USDC back for the receipts unwrapped');
    },
  });
  console.log(`PASS: 8 live testnet routes through the UI for ${wallet}. Screenshots: ${shots}`);
} finally {
  await browser?.close();
  await server?.close();
  await rm(temporary, { recursive: true, force: true });
}
