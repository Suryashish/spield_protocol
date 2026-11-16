// LIVE end-to-end test of the USTRY Markets page against Stellar testnet: the real app (Vite dev
// server, real RPC/Horizon, the deployed PT/USTRY market) driven in a headless browser, signing
// real transactions with a throwaway testnet key. Only the wallet is substituted: signing is done
// in Node with that key, so the app's own hash checks still verify every transaction it signs.
//
//   SPIELD_UI_TRADER_SECRET=S… node scripts/test-ustry-market-ui-live.mjs [screenshot-dir]
//
// Walks every pay/receive asset in both directions and checks balances on chain after each step:
//   buy PT with USTRY · sell PT → sUSTRY · buy YT with sUSTRY · sell YT → USDC · buy PT with USDC ·
//   sell PT → USTRY. Testnet only. Never run it with a key that holds anything of value.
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
const ctx = await browser.newContext({ viewport: { width: 1360, height: 1150 } });
await ctx.addInitScript(() => {
  localStorage.setItem('spield_app_tour_completed_v2', 'true');
  localStorage.setItem('spield.activeSeries', 'testnet-ustry-2');
  localStorage.setItem('spield.series.testnet.ustry', 'testnet-ustry-2');
  localStorage.removeItem('spield.ustry.tradeAsset');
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

async function select(side, leg, asset) {
  await panel.getByRole('tab', { name: new RegExp(`^${leg}`) }).click();
  await panel.getByRole('tab', { name: new RegExp(`^${side} ${leg}`) }).click();
  await panel.getByRole('combobox', { name: side === 'Buy' ? 'Pay with' : 'Receive in' }).click();
  await page.getByRole('option', { name: new RegExp(`^${asset}`) }).click();
}
/** Enter an amount, wait for an enabled action, run it, and return the button texts seen. */
async function trade(label, amount) {
  const input = panel.locator('input').first();
  await input.fill(amount);
  const button = panel.getByRole('button', { name: /^(Buy|Sell) / });
  for (let i = 0; i < 120 && !(await button.isEnabled()); i++) await page.waitForTimeout(500);
  if (!(await button.isEnabled())) {
    await page.screenshot({ path: `${shots}/fail-${label}.png` });
    throw new Error(`${label}: action never enabled — ${(await panel.innerText()).slice(0, 600)}`);
  }
  if (shots) await page.screenshot({ path: `${shots}/before-${label}.png` });
  await button.click();
  const seen = new Set();
  for (let i = 0; i < 400; i++) {
    const text = (await panel.locator('button.w-full').last().innerText().catch(() => '')).trim();
    if (text) seen.add(text);
    // The panel's action error (not the transient "more than this wallet holds" hint, which can
    // flash while a two-step flow spends the first asset).
    const errLoc = panel.locator('p.leading-relaxed.text-destructive');
    const err = (await errLoc.count()) ? await errLoc.innerText() : '';
    if (err) throw new Error(`${label}: ${err}`);
    if ((await input.inputValue()) === '' && !text.startsWith('Signature')) break;
    await page.waitForTimeout(500);
  }
  if ((await input.inputValue()) !== '') throw new Error(`${label}: did not finish`);
  await page.waitForTimeout(3000); // let balances settle on both RPC and Horizon
  return [...seen];
}

try {
  await page.goto('http://127.0.0.1:4192/markets');
  await panel.getByText('Trade — PT / YT').waitFor({ timeout: 90_000 });
  await page.getByText('Market — PT Price & Rate').waitFor({ timeout: 90_000 });
  pass('Markets page has the chart and the trade panel, and no USDC/USTRY conversion card', (await page.getByText('Trade — USDC / USTRY').count()) === 0);
  await page.waitForTimeout(6000);
  if (shots) await page.screenshot({ path: `${shots}/markets.png` });

  // 1. Buy PT with USTRY — one signature.
  let b0 = await balances();
  await select('Buy', 'PT', 'USTRY');
  let seen = await trade('buy-pt-ustry', '5');
  let b1 = await balances();
  pass('1. buy PT with 5 USTRY: paid exactly 5 USTRY', b0.ustry - b1.ustry === 50_000_000n, `${fmt(b0.ustry - b1.ustry)}`);
  pass('1. buy PT: PT received', b1.pt > b0.pt, `+${fmt(b1.pt - b0.pt)} PT`);
  pass('1. one signature: no step counter shown', ![...seen].some((t) => t.startsWith('Signature')), seen.join(' | '));
  const ptBought = b1.pt - b0.pt;

  // 2. Sell that PT for sUSTRY — sale, then deposit.
  b0 = b1;
  await select('Sell', 'PT', 'sUSTRY');
  seen = await trade('sell-pt-sustry', fmt(ptBought));
  b1 = await balances();
  pass('2. sell PT → sUSTRY: PT sold', b0.pt - b1.pt === ptBought, `-${fmt(b0.pt - b1.pt)} PT`);
  pass('2. sell PT → sUSTRY: receipts credited, wallet USTRY unchanged', b1.sustry > b0.sustry && b1.ustry === b0.ustry, `+${fmt(b1.sustry - b0.sustry)} sUSTRY`);
  pass('2. two signatures, counted', seen.some((t) => t.includes('Signature 1 of 2')) && seen.some((t) => t.includes('Signature 2 of 2')), seen.join(' | '));

  // 3. Buy YT with an sUSTRY budget — withdrawal, then buy.
  b0 = b1;
  const budget = b0.sustry < 20_000_000n ? b0.sustry : 20_000_000n;
  await select('Buy', 'YT', 'sUSTRY');
  seen = await trade('buy-yt-sustry', fmt(budget));
  b1 = await balances();
  pass('3. buy YT with sUSTRY: YT received', b1.yt > b0.yt, `+${fmt(b1.yt - b0.yt)} YT`);
  pass('3. buy YT with sUSTRY: spent no more than the budget', b0.sustry - b1.sustry <= budget && b0.sustry - b1.sustry > 0n, `${fmt(b0.sustry - b1.sustry)} of ${fmt(budget)} sUSTRY`);
  pass('3. unused allowance came back as USTRY, never lost', b1.ustry >= b0.ustry, `+${fmt(b1.ustry - b0.ustry)} USTRY`);
  pass('3. two signatures, counted', seen.some((t) => t.includes('Signature 2 of 2')), seen.join(' | '));
  const ytBought = b1.yt - b0.yt;
  const shown = seen.map((t) => /^Buy ([\d,.]+) YT for/.exec(t)).find(Boolean);
  const shownYt = shown ? Number(shown[1].replaceAll(',', '')) : NaN;
  pass('3. received exactly the YT the button showed (to 6 decimals)', Math.abs(shownYt - Number(ytBought) / 1e7) < 1e-6, `shown ${shownYt}, received ${fmt(ytBought)}`);

  // 4. Sell all of it for USDC — sale, then DEX swap (the app adds the USDC trustline if missing).
  b0 = b1;
  await select('Sell', 'YT', 'USDC');
  seen = await trade('sell-yt-usdc', fmt(ytBought));
  b1 = await balances();
  pass('4. sell YT → USDC: YT sold', b0.yt - b1.yt === ytBought);
  pass('4. sell YT → USDC: USDC received, wallet USTRY unchanged', b1.usdc > b0.usdc && b1.ustry === b0.ustry, `+${fmt(b1.usdc - b0.usdc)} USDC`);

  // 5. Buy PT with USDC — DEX swap, then buy. Top the wallet up with test USDC (bought with test
  //    XLM, outside the app) if the YT sale above returned only a few cents.
  if (b1.usdc < 10_000_000n) {
    const acct = await horizon.loadAccount(wallet);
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
    await page.reload();
    await panel.getByText('Trade — PT / YT').waitFor({ timeout: 90_000 });
    await page.waitForTimeout(6000);
  }
  b0 = await balances();
  const usdcIn = 10_000_000n;
  if (b0.usdc < usdcIn) throw new Error(`not enough USDC for step 5: ${fmt(b0.usdc)}`);
  await select('Buy', 'PT', 'USDC');
  seen = await trade('buy-pt-usdc', fmt(usdcIn));
  b1 = await balances();
  pass('5. buy PT with USDC: paid exactly the USDC entered', b0.usdc - b1.usdc === usdcIn, `${fmt(b0.usdc - b1.usdc)} USDC`);
  pass('5. buy PT with USDC: PT received, USTRY not left behind', b1.pt > b0.pt && b1.ustry === b0.ustry, `+${fmt(b1.pt - b0.pt)} PT`);
  pass('5. two signatures, counted', seen.some((t) => t.includes('Signature 2 of 2')), seen.join(' | '));
  const pt5 = b1.pt - b0.pt;

  // 6. Sell that PT for USTRY — one signature.
  b0 = b1;
  await select('Sell', 'PT', 'USTRY');
  await trade('sell-pt-ustry', fmt(pt5));
  b1 = await balances();
  pass('6. sell PT → USTRY: PT sold, USTRY received', b0.pt - b1.pt === pt5 && b1.ustry > b0.ustry, `+${fmt(b1.ustry - b0.ustry)} USTRY`);

  // Pool invariants after the whole walk.
  const [ptRes, asRes] = await view(market, 'reserves');
  const ptHeld = await view(series.pt, 'balance', [new Address(market).toScVal()]);
  const asHeld = await view(series.asset, 'balance', [new Address(market).toScVal()]);
  const ytHeld = await view(series.yt, 'balance', [new Address(market).toScVal()]);
  pass('pool backed and no YT stranded after the UI walk', ptHeld >= ptRes && asHeld >= asRes && ytHeld === 0n, `PT ${ptHeld}/${ptRes} USTRY ${asHeld}/${asRes} YT ${ytHeld}`);
  pass('no page errors', errors.length === 0, errors.join(' | '));
} finally {
  if (shots) await page.screenshot({ path: `${shots}/final.png` }).catch(() => {});
  await browser.close();
  await vite.close();
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length} checks, ${failed} failed.`);
}
