// LIVE end-to-end test of the USTRY Markets and SR Wrapper pages against Stellar testnet: the real
// app (Vite dev server, real RPC/Horizon, the deployed PT/USTRY market) driven in a headless
// browser, signing real transactions with a throwaway testnet key. Only the wallet is substituted:
// signing is done in Node with that key, so the app's own hash checks still verify every
// transaction it signs.
//
//   SPIELD_UI_TRADER_SECRET=S… node scripts/test-ustry-market-ui-live.mjs [screenshot-dir]
//
// Markets: every pay/receive asset in both directions, balances checked on chain after each step,
// and the "How your funds move" strip checked to show the route that ran and to finish:
//   buy PT with USTRY · sell PT → sUSTRY · buy YT with sUSTRY · sell YT → USDC · buy PT with USDC ·
//   sell PT → USTRY.
// SR Wrapper: the pickers never offer USTRY → USTRY; USDC → USTRY (buy), USTRY → USDC (sell),
//   sUSTRY → USTRY (redeem) and USTRY → sUSTRY (wrap).
// Testnet only. Never run it with a key that holds anything of value.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import {
  Account,
  Address,
  Asset,
  Operation,
  Contract,
  Horizon,
  Keypair,
  Networks,
  TransactionBuilder,
  rpc,
  scValToNative,
} from '@stellar/stellar-sdk';

const secret = process.env.SPIELD_UI_TRADER_SECRET;
if (!secret) throw new Error('Set SPIELD_UI_TRADER_SECRET to a funded testnet key');
const shots = process.argv[2];
const kp = Keypair.fromSecret(secret);
const wallet = kp.publicKey();
const series = JSON.parse(fs.readFileSync('src/lib/ustry-v2-testnet-series-2.json', 'utf8'));
const market = JSON.parse(fs.readFileSync('src/lib/ustry-market-testnet-series-2.json', 'utf8')).market;
const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const server = new rpc.Server('https://soroban-testnet.stellar.org');
const horizon = new Horizon.Server('https://horizon-testnet.stellar.org');

async function view(contract, method, args = []) {
  const tx = new TransactionBuilder(new Account(wallet, '0'), { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(contract).call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${method}: ${sim.error.split('\n')[0]}`);
  return scValToNative(sim.result.retval);
}
/** The harness's own reads, retried through transient network errors ("fetch failed"). */
async function retry(fn) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= 5) throw e;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}
async function balances() {
  const h = await retry(() => view(series.series, 'balance', [new Address(wallet).toScVal()]));
  const acct = await retry(() => horizon.loadAccount(wallet));
  const line = acct.balances.find((b) => b.asset_code === 'USDC' && b.asset_issuer === USDC_ISSUER);
  return {
    ustry: await retry(() => view(series.asset, 'balance', [new Address(wallet).toScVal()])),
    pt: h.pt,
    yt: h.yt,
    sustry: h.receipt,
    usdc: line ? BigInt(Math.round(Number(line.balance) * 1e7)) : 0n,
  };
}
/** Tops the wallet up with test USDC bought with test XLM, outside the app. */
async function topUpUsdc() {
  const acct = await retry(() => horizon.loadAccount(wallet));
  const tx = new TransactionBuilder(acct, { fee: '1000', networkPassphrase: Networks.TESTNET })
    .addOperation(
      Operation.pathPaymentStrictSend({
        sendAsset: Asset.native(),
        sendAmount: '10',
        destination: wallet,
        destAsset: new Asset('USDC', USDC_ISSUER),
        destMin: '1',
        path: [],
      }),
    )
    .setTimeout(60)
    .build();
  tx.sign(kp);
  await horizon.submitTransaction(tx);
  await new Promise((r) => setTimeout(r, 4000));
}
const fmt = (v) => (Number(v) / 1e7).toFixed(7);
const results = [];
function pass(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  assert.ok(ok, name);
}

process.env.VITE_NETWORK = 'testnet';
const vite = await createServer({ server: { host: '127.0.0.1', port: 4192, strictPort: true }, logLevel: 'error' });
await vite.listen();
const browser = await chromium.launch({ headless: true, channel: 'msedge' });
const ctx = await browser.newContext({ viewport: { width: 1360, height: 1250 } });
await ctx.addInitScript(() => {
  localStorage.setItem('spield_app_tour_completed_v2', 'true');
  localStorage.setItem('spield.activeSeries', 'testnet-ustry-2');
  localStorage.setItem('spield.series.testnet.ustry', 'testnet-ustry-2');
  localStorage.removeItem('spield.ustry.tradeAsset');
  localStorage.removeItem('spield.ustry.fundAsset');
});
await ctx.exposeFunction('__spieldSign', (xdr, passphrase) => {
  if (passphrase !== Networks.TESTNET) throw new Error('test signer is testnet-only');
  const tx = TransactionBuilder.fromXDR(xdr, passphrase);
  tx.sign(kp);
  return tx.toXDR();
});
await ctx.route('**/src/context/WalletContext.tsx*', (r) =>
  r.fulfill({
    contentType: 'application/javascript',
    body: `export function WalletProvider({children}){return children}; export const useWallet=()=>({address:${JSON.stringify(wallet)},isConnected:true,onCorrectNetwork:true,connecting:false,error:null,openWalletPicker(){},disconnect(){}});`,
  }),
);
await ctx.route('**/src/lib/stellar.ts*', (r) =>
  r.fulfill({
    contentType: 'application/javascript',
    body: `export const activeWallet=()=>null;
export const shortenAddress=(a,l=4,t=4)=>!a?'':a.length<=l+t?a:a.slice(0,l)+'…'+a.slice(-t);
export const restoreConnection=async()=>null;
export const connectWallet=async()=>{throw new Error('test wallet')};
export const disconnectWallet=async()=>{};
export const getWalletNetwork=async()=>'TESTNET';
export const watchWallet=()=>()=>{};
export const signWithWallet=async(xdr,opts)=>{try{return {signedTxXdr: await window.__spieldSign(xdr, opts.networkPassphrase)}}catch(e){return {signedTxXdr:'',error:{message:String(e)}}}};`,
  }),
);
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const panel = page.locator('[data-tour="ustry-trade-panel"]');

/** The node labels of a "How your funds move" strip, in order. Connectors are aria-hidden; each
 *  node is a disc (whose glyph may itself read "PT"/"YT") followed by its label span. */
const routeNodes = async (scope) =>
  (await scope.locator('[data-testid="fund-route"] ol > li:not([aria-hidden]) > span:last-child').allInnerTexts()).map((t) => t.trim());

/**
 * Enter an amount, wait for an enabled action, run it. Returns the action-button texts seen, the
 * route strip's nodes as shown before the run, and the strip's progress state when it finished.
 */
async function run(scope, label, amount, buttonName) {
  const input = scope.locator('input').first();
  await input.fill(amount);
  const button = buttonName ? scope.getByRole('button', { name: buttonName }) : scope.locator('button.w-full').last();
  for (let i = 0; i < 120 && !(await button.isEnabled()); i++) await page.waitForTimeout(500);
  if (!(await button.isEnabled())) {
    if (shots) await page.screenshot({ path: `${shots}/fail-${label}.png` });
    throw new Error(`${label}: action never enabled — ${(await scope.innerText()).slice(0, 600)}`);
  }
  if (shots) await page.screenshot({ path: `${shots}/before-${label}.png` });
  const route = await routeNodes(scope);
  // The label the user clicks, then every label the button shows while the action runs.
  const seen = new Set([(await button.innerText()).trim()]);
  await button.click();
  for (let i = 0; i < 400; i++) {
    const text = (await scope.locator('button.w-full').last().innerText().catch(() => '')).trim();
    if (text) seen.add(text);
    // A panel's action error (not the transient "more than this wallet holds" hint, which can
    // flash while a two-step flow spends the first asset).
    const errLoc = scope.locator('p.leading-relaxed.text-destructive, [role="alert"]');
    const err = (await errLoc.count()) ? (await errLoc.allInnerTexts()).join(' ') : '';
    if (err) throw new Error(`${label}: ${err}`);
    if ((await input.inputValue()) === '' && !text.startsWith('Signature')) break;
    await page.waitForTimeout(500);
  }
  if ((await input.inputValue()) !== '') throw new Error(`${label}: did not finish`);
  const finalState = await scope.locator('[data-testid="fund-route"]').getAttribute('data-progress');
  await page.waitForTimeout(3000); // let balances settle on both RPC and Horizon
  return { seen: [...seen], route, finalState };
}
const routeCheck = (name, r, nodes) =>
  pass(
    name,
    JSON.stringify(r.route) === JSON.stringify(nodes) && r.finalState === 'done',
    `route ${JSON.stringify(r.route)}, progress ${JSON.stringify(r.finalState)}`,
  );

// ---------------------------------------------------------------- Markets helpers
async function select(side, leg, asset) {
  await panel.getByRole('tab', { name: new RegExp(`^${leg}`) }).click();
  await panel.getByRole('tab', { name: new RegExp(`^${side} ${leg}`) }).click();
  await panel.getByRole('combobox', { name: side === 'Buy' ? 'Pay with' : 'Receive in' }).click();
  await page.getByRole('option', { name: new RegExp(`^${asset}`) }).click();
}
const trade = (label, amount) => run(panel, label, amount, /^(Buy|Sell) /);

try {
  await page.goto('http://127.0.0.1:4192/markets');
  await panel.getByText('Trade — PT / YT').waitFor({ timeout: 90_000 });
  await page.getByText('Market — PT Price & Rate').waitFor({ timeout: 90_000 });
  pass('Markets page has the chart and the trade panel, and no USDC/USTRY conversion card', (await page.getByText('Trade — USDC / USTRY').count()) === 0);
  pass('Markets trade panel shows a "How your funds move" strip', (await panel.locator('[data-testid="fund-route"]').count()) === 1);
  await page.waitForTimeout(6000);
  if (shots) await page.screenshot({ path: `${shots}/markets.png` });

  // 1. Buy PT with USTRY — one signature.
  let b0 = await balances();
  await select('Buy', 'PT', 'USTRY');
  let r = await trade('buy-pt-ustry', '5');
  let b1 = await balances();
  pass('1. buy PT with 5 USTRY: paid exactly 5 USTRY', b0.ustry - b1.ustry === 50_000_000n, `${fmt(b0.ustry - b1.ustry)}`);
  pass('1. buy PT: PT received', b1.pt > b0.pt, `+${fmt(b1.pt - b0.pt)} PT`);
  pass('1. one signature: no step counter shown', !r.seen.some((t) => t.startsWith('Signature')), r.seen.join(' | '));
  routeCheck('1. route strip: USTRY → PT, finished', r, ['USTRY', 'PT']);
  const ptBought = b1.pt - b0.pt;

  // Steps 2–3 and Wd deposit into the series, which takes no deposits while its NAV is stale (a
  // testnet relay nobody published to lately). Then the panel must refuse them up front, and the
  // harness checks that instead of failing on the feed.
  const entryOpen = (await retry(() => view(series.series, 'status'))).entry_open;
  let ytBought = 0n;
  if (!entryOpen) {
    console.log('SKIP  2–3 and Wd: the series NAV is stale, so it takes no deposits right now');
    await select('Sell', 'PT', 'sUSTRY');
    await panel.locator('input').first().fill('1');
    await page.waitForTimeout(1500);
    const action = panel.getByRole('button', { name: /^(Buy|Sell) / });
    pass(
      'stale NAV: Sell PT → sUSTRY is refused before anything is signed',
      !(await action.isEnabled()) && (await panel.innerText()).includes('not taking sUSTRY deposits'),
    );
    await panel.locator('input').first().fill('');
  }
  if (entryOpen) {
  // 2. Sell that PT for sUSTRY — sale, then deposit.
  b0 = b1;
  await select('Sell', 'PT', 'sUSTRY');
  r = await trade('sell-pt-sustry', fmt(ptBought));
  b1 = await balances();
  pass('2. sell PT → sUSTRY: PT sold', b0.pt - b1.pt === ptBought, `-${fmt(b0.pt - b1.pt)} PT`);
  pass('2. sell PT → sUSTRY: receipts credited, wallet USTRY unchanged', b1.sustry > b0.sustry && b1.ustry === b0.ustry, `+${fmt(b1.sustry - b0.sustry)} sUSTRY`);
  pass('2. two signatures, counted', r.seen.some((t) => t.includes('Signature 1 of 2')) && r.seen.some((t) => t.includes('Signature 2 of 2')), r.seen.join(' | '));
  routeCheck('2. route strip: PT → USTRY → sUSTRY, finished', r, ['PT', 'USTRY', 'sUSTRY']);

  // 3. Buy YT with an sUSTRY budget — withdrawal, then buy.
  b0 = b1;
  const budget = b0.sustry < 20_000_000n ? b0.sustry : 20_000_000n;
  await select('Buy', 'YT', 'sUSTRY');
  r = await trade('buy-yt-sustry', fmt(budget));
  b1 = await balances();
  pass('3. buy YT with sUSTRY: YT received', b1.yt > b0.yt, `+${fmt(b1.yt - b0.yt)} YT`);
  pass('3. buy YT with sUSTRY: spent no more than the budget', b0.sustry - b1.sustry <= budget && b0.sustry - b1.sustry > 0n, `${fmt(b0.sustry - b1.sustry)} of ${fmt(budget)} sUSTRY`);
  // The withdrawal takes the whole max-in (it includes the slippage allowance); the unused part
  // is deposited straight back, so the wallet ends with sUSTRY, not stray USTRY.
  pass('3. unused allowance went back into sUSTRY: wallet USTRY unchanged', b1.ustry === b0.ustry, `USTRY ${fmt(b0.ustry)} → ${fmt(b1.ustry)}`);
  pass('3. three signatures, counted', r.seen.some((t) => t.includes('Signature 2 of 3')) && r.seen.some((t) => t.includes('Signature 3 of 3')), r.seen.join(' | '));
  routeCheck('3. route strip: sUSTRY → USTRY → YT, finished', r, ['sUSTRY', 'USTRY', 'YT']);
  ytBought = b1.yt - b0.yt;
  const shown = r.seen.map((t) => /^Buy ([\d,.]+) YT for/.exec(t)).find(Boolean);
  const shownYt = shown ? Number(shown[1].replaceAll(',', '')) : NaN;
  pass('3. received exactly the YT the button showed (to 6 decimals)', Math.abs(shownYt - Number(ytBought) / 1e7) < 1e-6, `shown ${shownYt}, received ${fmt(ytBought)}`);
  }

  // 4. Sell all of it for USDC — sale, then DEX swap (the app adds the USDC trustline if missing).
  // With step 3 skipped, sell up to 1 YT the wallet already holds (YT sales need no fresh NAV).
  b0 = b1;
  if (!entryOpen) ytBought = b0.yt < 10_000_000n ? b0.yt : 10_000_000n;
  if (ytBought <= 0n) throw new Error('no YT to sell for step 4');
  if (entryOpen) {
  await select('Sell', 'YT', 'USDC');
  r = await trade('sell-yt-usdc', fmt(ytBought));
  b1 = await balances();
  pass('4. sell YT → USDC: YT sold', b0.yt - b1.yt === ytBought);
  pass('4. sell YT → USDC: USDC received, wallet USTRY unchanged', b1.usdc > b0.usdc && b1.ustry === b0.ustry, `+${fmt(b1.usdc - b0.usdc)} USDC`);
  routeCheck('4. route strip: YT → USTRY → USDC, finished', r, ['YT', 'USTRY', 'USDC']);
  } else {
    // The USDC conversion is NAV-bounded too, so with a stale NAV sell for USTRY directly. The
    // sale is still held to the reviewed quote less slippage.
    console.log('SKIP  USDC routes (4 via USDC, 5, Wa, Wb): the NAV-bounded conversion waits for a fresh NAV');
    await select('Sell', 'YT', 'USTRY');
    r = await trade('sell-yt-ustry', fmt(ytBought));
    b1 = await balances();
    pass('4. sell YT → USTRY: YT sold, USTRY received', b0.yt - b1.yt === ytBought && b1.ustry > b0.ustry, `+${fmt(b1.ustry - b0.ustry)} USTRY`);
    routeCheck('4. route strip: YT → USTRY, finished', r, ['YT', 'USTRY']);
  }

  // 5. Buy PT with USDC — DEX swap, then buy.
  let pt5 = ptBought;
  if (entryOpen) {
  if (b1.usdc < 30_000_000n) {
    await topUpUsdc();
    await page.reload();
    await panel.getByText('Trade — PT / YT').waitFor({ timeout: 90_000 });
    await page.waitForTimeout(6000);
  }
  b0 = await balances();
  const usdcIn = 10_000_000n;
  if (b0.usdc < usdcIn) throw new Error(`not enough USDC for step 5: ${fmt(b0.usdc)}`);
  await select('Buy', 'PT', 'USDC');
  r = await trade('buy-pt-usdc', fmt(usdcIn));
  b1 = await balances();
  pass('5. buy PT with USDC: paid exactly the USDC entered', b0.usdc - b1.usdc === usdcIn, `${fmt(b0.usdc - b1.usdc)} USDC`);
  pass('5. buy PT with USDC: PT received, USTRY not left behind', b1.pt > b0.pt && b1.ustry === b0.ustry, `+${fmt(b1.pt - b0.pt)} PT`);
  pass('5. two signatures, counted', r.seen.some((t) => t.includes('Signature 2 of 2')), r.seen.join(' | '));
  routeCheck('5. route strip: USDC → USTRY → PT, finished', r, ['USDC', 'USTRY', 'PT']);
  pt5 = b1.pt - b0.pt;
  }

  // 6. Sell that PT for USTRY — one signature.
  b0 = b1;
  await select('Sell', 'PT', 'USTRY');
  r = await trade('sell-pt-ustry', fmt(pt5));
  b1 = await balances();
  pass('6. sell PT → USTRY: PT sold, USTRY received', b0.pt - b1.pt === pt5 && b1.ustry > b0.ustry, `+${fmt(b1.ustry - b0.ustry)} USTRY`);
  routeCheck('6. route strip: PT → USTRY, finished', r, ['PT', 'USTRY']);

  // Pool invariants after the whole walk.
  const [ptRes, asRes] = await view(market, 'reserves');
  const ptHeld = await view(series.pt, 'balance', [new Address(market).toScVal()]);
  const asHeld = await view(series.asset, 'balance', [new Address(market).toScVal()]);
  const ytHeld = await view(series.yt, 'balance', [new Address(market).toScVal()]);
  pass('pool backed and no YT stranded after the UI walk', ptHeld >= ptRes && asHeld >= asRes && ytHeld === 0n, `PT ${ptHeld}/${ptRes} USTRY ${asHeld}/${asRes} YT ${ytHeld}`);

  // ================================================================ SR Wrapper
  await page.goto('http://127.0.0.1:4192/srwrap');
  const card = page.getByTestId('ustry-wrapper');
  await card.getByText('sUSTRY Wrapper').waitFor({ timeout: 90_000 });
  await page.waitForTimeout(6000);
  const mode = async (name) => {
    await card.locator('button[aria-pressed]', { hasText: new RegExp(`^${name}`) }).click();
    await page.waitForTimeout(300);
  };
  const pick = async (which, asset) => {
    await card.getByRole('combobox', { name: which }).click();
    await page.getByRole('option', { name: new RegExp(`^${asset}`) }).click();
    await page.waitForTimeout(300);
  };
  // The chip is a disc (USDC's reads "$") then the asset name: the name is the last line.
  const chip = async (which) =>
    (await card.getByRole('combobox', { name: which }).innerText()).split('\n').map((t) => t.trim()).filter(Boolean).at(-1);

  // W0. The pickers never offer USTRY → USTRY.
  await mode('Wrap');
  await pick('Receive in', 'USTRY');
  pass('W0. Wrap: choosing to receive USTRY switches payment to USDC', (await chip('Pay with')) === 'USDC', await chip('Pay with'));
  await pick('Pay with', 'USTRY');
  pass('W0. Wrap: paying with USTRY switches the output back to sUSTRY', (await chip('Receive in')) === 'sUSTRY', await chip('Receive in'));
  await mode('Unwrap');
  await pick('Pay with', 'USTRY');
  pass('W0. Unwrap: paying with USTRY switches the payout to USDC', (await chip('Receive in')) === 'USDC', await chip('Receive in'));
  await pick('Receive in', 'USTRY');
  pass('W0. Unwrap: receiving USTRY switches the input back to sUSTRY', (await chip('Pay with')) === 'sUSTRY', await chip('Pay with'));

  // Wa. Wrap: buy USTRY with USDC — one DEX swap, no receipt.
  b1 = await balances();
  if (entryOpen) {
  b0 = await balances();
  if (b0.usdc < 10_000_000n) {
    await topUpUsdc();
    await page.reload();
    await card.getByText('sUSTRY Wrapper').waitFor({ timeout: 90_000 });
    await page.waitForTimeout(6000);
    b0 = await balances();
  }
  await mode('Wrap');
  await pick('Pay with', 'USDC');
  await pick('Receive in', 'USTRY');
  r = await run(card, 'wrap-usdc-ustry', '1');
  b1 = await balances();
  pass('Wa. Wrap USDC → USTRY: paid exactly 1 USDC', b0.usdc - b1.usdc === 10_000_000n, `${fmt(b0.usdc - b1.usdc)} USDC`);
  pass('Wa. Wrap USDC → USTRY: USTRY received, no receipt minted', b1.ustry > b0.ustry && b1.sustry === b0.sustry, `+${fmt(b1.ustry - b0.ustry)} USTRY`);
  pass('Wa. button named the action', r.seen.includes('Buy USTRY with USDC'), r.seen.join(' | '));
  routeCheck('Wa. route strip: USDC → USTRY, finished', r, ['USDC', 'USTRY']);

  // Wb. Unwrap: sell USTRY for USDC — one DEX swap.
  b0 = b1;
  await mode('Unwrap');
  await pick('Pay with', 'USTRY');
  r = await run(card, 'unwrap-ustry-usdc', '0.5');
  b1 = await balances();
  pass('Wb. Unwrap USTRY → USDC: sold exactly 0.5 USTRY', b0.ustry - b1.ustry === 5_000_000n, `${fmt(b0.ustry - b1.ustry)} USTRY`);
  pass('Wb. Unwrap USTRY → USDC: USDC received, receipts untouched', b1.usdc > b0.usdc && b1.sustry === b0.sustry, `+${fmt(b1.usdc - b0.usdc)} USDC`);
  pass('Wb. button named the action', r.seen.includes('Sell USTRY for USDC'), r.seen.join(' | '));
  routeCheck('Wb. route strip: USTRY → USDC, finished', r, ['USTRY', 'USDC']);
  }

  // Wc. Unwrap: redeem sUSTRY for USTRY, one for one.
  b0 = b1;
  if (b0.sustry < 5_000_000n) throw new Error(`not enough sUSTRY for Wc: ${fmt(b0.sustry)}`);
  await pick('Pay with', 'sUSTRY');
  await pick('Receive in', 'USTRY');
  r = await run(card, 'unwrap-sustry-ustry', '0.5');
  b1 = await balances();
  pass('Wc. Unwrap sUSTRY → USTRY: exactly one for one', b0.sustry - b1.sustry === 5_000_000n && b1.ustry - b0.ustry === 5_000_000n, `-${fmt(b0.sustry - b1.sustry)} sUSTRY, +${fmt(b1.ustry - b0.ustry)} USTRY`);
  routeCheck('Wc. route strip: sUSTRY → USTRY, finished', r, ['sUSTRY', 'USTRY']);

  // Regression: Wa left Wrap on "receive USTRY" and Wc set the shared asset to USTRY. Switching
  // back to Wrap must show (and run) USTRY → sUSTRY, never the impossible USTRY → USTRY.
  await mode('Wrap');
  pass(
    'Wd. tab switch never leaves USTRY → USTRY: Wrap shows USTRY → sUSTRY',
    (await chip('Pay with')) === 'USTRY' &&
      (await chip('Receive in')) === 'sUSTRY' &&
      JSON.stringify(await routeNodes(card)) === JSON.stringify(['USTRY', 'sUSTRY']),
    `${await chip('Pay with')} → ${await chip('Receive in')}, route ${JSON.stringify(await routeNodes(card))}`,
  );

  // Wd. Wrap: USTRY into sUSTRY, one for one (a series deposit: needs a fresh NAV).
  if (entryOpen) {
  b0 = b1;
  await pick('Pay with', 'USTRY');
  r = await run(card, 'wrap-ustry-sustry', '0.5');
  b1 = await balances();
  pass('Wd. Wrap USTRY → sUSTRY: exactly one for one', b0.ustry - b1.ustry === 5_000_000n && b1.sustry - b0.sustry === 5_000_000n, `-${fmt(b0.ustry - b1.ustry)} USTRY, +${fmt(b1.sustry - b0.sustry)} sUSTRY`);
  routeCheck('Wd. route strip: USTRY → sUSTRY, finished', r, ['USTRY', 'sUSTRY']);
  }

  pass('no page errors', errors.length === 0, errors.join(' | '));
} finally {
  if (shots) await page.screenshot({ path: `${shots}/final.png` }).catch(() => {});
  await browser.close();
  await vite.close();
  const failed = results.filter((x) => !x.ok).length;
  console.log(`\n${results.length} checks, ${failed} failed.`);
}
