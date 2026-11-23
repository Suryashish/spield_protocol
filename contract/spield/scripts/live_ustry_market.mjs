// Live Stellar-testnet test of spield-ustry-market, with real signatures and real transactions.
//
//   node live_ustry_market.mjs series-2   Part A: deploy the market on USTRY Series 2 (genuine
//                                         sandbox USTRY, live NAV relay) and exercise every trade
//                                         and LP path. Leaves the pool seeded for the app.
//   node live_ustry_market.mjs fixture    Part B (~100 min): a controlled fixture — our own NAV
//                                         oracle, series and market on a clawback-enabled test
//                                         asset — to drive on chain what Series 2 cannot: NAV
//                                         drawdown, stale NAV, series pause/cap, clawback from the
//                                         pool and from the series, and maturity through redemption.
//
// Keys are fresh throwaway testnet accounts (Friendbot-funded), journalled privately under
// ~/.spield (mode 600) so a rerun resumes rather than redeploys. Secrets are never printed.
// Public evidence (hashes, amounts, checks — no secrets) goes to research/ustry/.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Asset, Horizon, Keypair, Operation, TransactionBuilder, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { address, client, i128, json, u32, u64 } from './ustry_v2.mjs';

const mode = process.argv[2];
if (!['series-2', 'fixture'].includes(mode)) throw new Error('usage: live_ustry_market.mjs series-2|fixture');
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const c = client('testnet');
const p = c.profile;
const horizon = new Horizon.Server('https://horizon-testnet.stellar.org');
const UNIT = 10_000_000n;
const SCALAR_12 = 1_000_000_000_000n;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SANDBOX_USTRY = new Asset('USTRY', 'GC3CW7EDYRTWQ635VDIGY6S4ZUF5L6TQ7AA4MWS7LEQDBLUSZXV7UPS4');

// ---------------------------------------------------------------- journal and evidence
const journalDir = path.join(os.homedir(), '.spield');
fs.mkdirSync(journalDir, { recursive: true, mode: 0o700 });
const journalFile = path.join(journalDir, `live-ustry-market-${mode}.json`);
const j = fs.existsSync(journalFile) ? JSON.parse(fs.readFileSync(journalFile, 'utf8')) : { keys: {}, done: {} };
const save = () => fs.writeFileSync(journalFile, json(j), { mode: 0o600 });
const evidenceFile = path.join(root, `research/ustry/live-ustry-market-${mode}.json`);
// A resumed run appends to the evidence of the run it resumes, so no passed check is lost.
const resuming = Object.keys(j.done ?? {}).length > 0 && fs.existsSync(evidenceFile);
const evidence = resuming
  ? { ...JSON.parse(fs.readFileSync(evidenceFile, 'utf8')), error: undefined }
  : { network: 'testnet', mode, startedAt: new Date().toISOString(), contracts: {}, steps: [], checks: [] };
if (resuming) (evidence.resumedAt ??= []).push(new Date().toISOString());
const writeEvidence = () => fs.writeFileSync(evidenceFile, json(evidence) + '\n');
function log(step, data = {}) {
  evidence.steps.push({ step, at: new Date().toISOString(), ...data });
  writeEvidence();
  console.log(`✓ ${step}${data.hash ? `  ${data.hash}` : ''}${data.note ? `  (${data.note})` : ''}`);
}
function check(name, ok, detail = '') {
  evidence.checks.push({ name, ok, detail: String(detail) });
  writeEvidence();
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? `  — ${detail}` : ''}`);
  if (!ok) throw new Error(`check failed: ${name}`);
}

// ---------------------------------------------------------------- accounts and classic ops
async function account(name) {
  if (!j.keys[name]) {
    j.keys[name] = Keypair.random().secret();
    save();
  }
  const kp = Keypair.fromSecret(j.keys[name]);
  try {
    await horizon.loadAccount(kp.publicKey());
  } catch {
    const r = await fetch(`https://friendbot.stellar.org?addr=${kp.publicKey()}`);
    if (!r.ok) throw new Error(`friendbot ${name}: ${r.status}`);
    log(`fund ${name}`, { account: kp.publicKey() });
  }
  return kp;
}
async function classic(kp, ops, label) {
  const acct = await horizon.loadAccount(kp.publicKey());
  let b = new TransactionBuilder(acct, { fee: '1000', networkPassphrase: p.passphrase });
  for (const op of ops) b = b.addOperation(op);
  const tx = b.setTimeout(120).build();
  tx.sign(kp);
  try {
    const r = await horizon.submitTransaction(tx);
    return r.hash;
  } catch (e) {
    const codes = e?.response?.data?.extras?.result_codes;
    throw new Error(`${label}: ${JSON.stringify(codes ?? e.message)}`);
  }
}
async function trust(kp, asset) {
  const acct = await horizon.loadAccount(kp.publicKey());
  if (acct.balances.some((b) => b.asset_code === asset.code && b.asset_issuer === asset.issuer)) return;
  const hash = await classic(kp, [Operation.changeTrust({ asset })], 'changeTrust');
  log(`trustline ${asset.code}`, { account: kp.publicKey(), hash });
}
/** Buy sandbox USTRY with test XLM over the testnet DEX (a strict-send path payment). */
async function buyUstry(kp, xlm) {
  const q = new URLSearchParams({
    source_asset_type: 'native',
    source_amount: String(xlm),
    destination_assets: `${SANDBOX_USTRY.code}:${SANDBOX_USTRY.issuer}`,
  });
  const recs = (await (await fetch(`https://horizon-testnet.stellar.org/paths/strict-send?${q}`)).json())._embedded?.records ?? [];
  if (!recs.length) throw new Error('no XLM→USTRY path on the testnet DEX');
  const best = recs.sort((a, b) => Number(b.destination_amount) - Number(a.destination_amount))[0];
  const pathAssets = best.path.map((a) => (a.asset_type === 'native' ? Asset.native() : new Asset(a.asset_code, a.asset_issuer)));
  const destMin = (Number(best.destination_amount) * 0.98).toFixed(7);
  const hash = await classic(
    kp,
    [Operation.pathPaymentStrictSend({ sendAsset: Asset.native(), sendAmount: String(xlm), destination: kp.publicKey(), destAsset: SANDBOX_USTRY, destMin, path: pathAssets })],
    'pathPaymentStrictSend',
  );
  log(`buy USTRY with ${xlm} XLM`, { account: kp.publicKey(), hash, note: `quoted ${best.destination_amount}` });
}

// ---------------------------------------------------------------- contract helpers
const v = (contract, method, args = []) => c.view(contract, method, args);
async function call(kp, contract, method, args, label = method) {
  const r = await c.send(kp, contract, method, args);
  log(label, { hash: r.hash, value: r.value === null ? null : String(r.value) });
  return r.value;
}
/** Simulate as `kp` and return the contract error code the call is refused with. */
async function refusal(kp, contract, method, args) {
  try {
    await c.view(contract, method, args, kp.publicKey());
  } catch (e) {
    const m = /Error\(Contract, #(\d+)\)/.exec(e.message);
    return m ? Number(m[1]) : e.message;
  }
  return null;
}
async function expectRefusal(kp, contract, method, args, code, name) {
  const got = await refusal(kp, contract, method, args);
  check(name, got === code, `got ${got}, expected #${code}`);
}
const bal = (token, who) => v(token, 'balance', [address(who)]);
const mulDivFloor = (a, b, d) => (a * b) / d;

function marketClient(m, s) {
  return {
    m,
    async invariants(tag) {
      const [ptRes, asRes] = await v(m.market, 'reserves');
      const ptHeld = await bal(s.pt, m.market);
      const asHeld = await bal(s.asset, m.market);
      const ytHeld = await bal(s.yt, m.market);
      const st = await v(s.series, 'state');
      const seriesHeld = await bal(s.asset, s.series);
      check(`[${tag}] pool backed: PT ${ptHeld} ≥ ${ptRes}, asset ${asHeld} ≥ ${asRes}`, ptHeld >= ptRes && asHeld >= asRes);
      check(`[${tag}] no YT stranded in the market`, ytHeld === 0n, ytHeld);
      check(`[${tag}] series solvent: ${seriesHeld} ≥ ${st.receipts + st.backing}`, seriesHeld >= st.receipts + st.backing);
    },
  };
}

// ---------------------------------------------------------------- shared trade walkthrough
async function tradeWalkthrough(s, m, trader, tag) {
  const M = m.market;
  const mc = marketClient(m, s);
  // Buy PT.
  const spend = 20n * UNIT;
  const qPt = await v(M, 'quote_buy_pt', [i128(spend)]);
  check(`[${tag}] buy-PT quote is positive`, qPt > 0n, qPt);
  const a0 = await bal(s.asset, trader.publicKey());
  const ptOut = BigInt(await call(trader, M, 'swap_exact_asset_for_pt', [address(trader.publicKey()), i128(spend), i128((qPt * 995n) / 1000n), u32(0)], `[${tag}] buy PT with 20 USTRY`));
  check(`[${tag}] buy PT delivered ≥ 99.5% of quote`, ptOut >= (qPt * 995n) / 1000n, `${ptOut} vs quote ${qPt}`);
  check(`[${tag}] buy PT: wallet PT == amount returned`, (await bal(s.pt, trader.publicKey())) >= ptOut);
  check(`[${tag}] buy PT: paid exactly 20 USTRY`, a0 - (await bal(s.asset, trader.publicKey())) === spend);
  await mc.invariants(`${tag} after buy PT`);
  // Sell PT.
  const qSell = await v(M, 'quote_sell_pt', [i128(ptOut)]);
  const a1 = await bal(s.asset, trader.publicKey());
  const back = BigInt(await call(trader, M, 'swap_exact_pt_for_asset', [address(trader.publicKey()), i128(ptOut), i128((qSell * 995n) / 1000n), u32(0)], `[${tag}] sell PT`));
  check(`[${tag}] sell PT credited the returned USTRY`, (await bal(s.asset, trader.publicKey())) - a1 === back, back);
  check(`[${tag}] PT round trip lost a little (fee), never gained`, back < spend, `${spend - back} stroops`);
  await mc.invariants(`${tag} after sell PT`);
  // Buy YT.
  const n = 30n * UNIT;
  const qYt = await v(M, 'quote_buy_yt', [i128(n)]);
  const qFace = await v(M, 'quote_buy_yt_face', [i128(n)]);
  check(`[${tag}] buy-YT quote and face are sane`, qYt > 0n && qFace >= n, `cost ${qYt}, face ${qFace}`);
  const maxIn = qYt + (qYt * 5n) / 1000n + 1n;
  const y0 = await bal(s.yt, trader.publicKey());
  const a2 = await bal(s.asset, trader.publicKey());
  const paid = BigInt(await call(trader, M, 'buy_yt_exact_out', [address(trader.publicKey()), i128(n), i128(maxIn), u32(0)], `[${tag}] buy 30 face of YT`));
  const gotYt = (await bal(s.yt, trader.publicKey())) - y0;
  check(`[${tag}] buy YT: received ≥ requested face`, gotYt >= n, `${gotYt} ≥ ${n}`);
  check(`[${tag}] buy YT: paid ≤ signed ceiling, rest refunded`, paid <= maxIn && a2 - (await bal(s.asset, trader.publicKey())) === paid, `paid ${paid}, ceiling ${maxIn}`);
  await mc.invariants(`${tag} after buy YT`);
  // Claim (exercises the YT holder path; may be 0 if no NAV step since).
  await call(trader, s.series, 'claim_yield', [address(trader.publicKey())], `[${tag}] claim YT yield`);
  // Sell YT.
  const qSy = await v(M, 'quote_sell_yt', [i128(gotYt)]);
  const a3 = await bal(s.asset, trader.publicKey());
  const got = BigInt(await call(trader, M, 'sell_yt_exact_in', [address(trader.publicKey()), i128(gotYt), i128((qSy * 995n) / 1000n), u32(0)], `[${tag}] sell all YT`));
  check(`[${tag}] sell YT credited the returned USTRY`, (await bal(s.asset, trader.publicKey())) - a3 === got, got);
  check(`[${tag}] sell YT emptied the trader's YT`, (await bal(s.yt, trader.publicKey())) === y0);
  check(`[${tag}] YT round trip lost a little (fee + impact), never gained`, got < paid, `${paid - got} stroops`);
  await mc.invariants(`${tag} after sell YT`);
}

async function seed(s, m, lp, splitUstry, sideUstry, tag) {
  const face = BigInt(await call(lp, s.series, 'deposit_split', [address(lp.publicKey()), i128(splitUstry), i128(0)], `[${tag}] split ${splitUstry / UNIT} USTRY into PT+YT`));
  const total = await v(m.market, 'total_shares');
  let minShares = 0n;
  let assetIn = sideUstry;
  if (total > 0n) {
    const [ptRes, asRes] = await v(m.market, 'reserves');
    assetIn = (face * asRes + ptRes - 1n) / ptRes;
    minShares = (mulDivFloor(face, total, ptRes) * 995n) / 1000n;
  }
  const shares = BigInt(await call(lp, m.market, 'add_liquidity', [address(lp.publicKey()), i128(face), i128(assetIn), i128(minShares)], `[${tag}] add liquidity`));
  check(`[${tag}] LP shares minted`, shares > 0n && shares >= minShares, shares);
  return shares;
}

// ================================================================ Part A — Series 2
async function partA() {
  const sFile = path.join(root, '../../frontend/src/lib/ustry-v2-testnet-series-2.json');
  const s = JSON.parse(fs.readFileSync(sFile, 'utf8'));
  const st = await v(s.series, 'status');
  check('Series 2 NAV is fresh and entry is open', st.entry_open && st.fresh, `last NAV ${st.state.last_observation.timestamp}`);

  const admin = await account('admin');
  const lp = await account('lp');
  const trader = await account('trader');
  const stranger = await account('stranger');
  for (const kp of [admin, lp, trader]) await trust(kp, SANDBOX_USTRY);
  if (!j.done.bought) {
    await buyUstry(lp, 1500);
    await buyUstry(trader, 300);
    j.done.bought = true;
    save();
  }
  console.log(`lp ${await bal(s.asset, lp.publicKey())} / trader ${await bal(s.asset, trader.publicKey())} USTRY stroops`);

  // Deploy through the real deploy script (it verifies on chain and writes the app's JSON).
  if (!j.done.deployed) {
    const r = spawnSync(process.execPath, [path.join(here, 'deploy_ustry_market.mjs'), 'testnet', '--admin', 'env:SPIELD_LIVE_ADMIN', '--treasury', admin.publicKey(), '--series-label', 'series-2'], {
      stdio: 'inherit',
      env: { ...process.env, SPIELD_LIVE_ADMIN: j.keys.admin },
    });
    if (r.status !== 0) throw new Error('deploy_ustry_market.mjs failed');
    j.done.deployed = true;
    save();
  }
  const m = JSON.parse(fs.readFileSync(path.join(root, '../../frontend/src/lib/ustry-market-testnet-series-2.json'), 'utf8'));
  evidence.contracts = { series: s.series, market: m.market, pt: s.pt, yt: s.yt, asset: s.asset };
  log('market deployed and verified by deploy_ustry_market.mjs', { market: m.market });
  const M = m.market;
  const mc = marketClient(m, s);

  // Seed: any ratio opens at the configured rate.
  if (!j.done.seeded) {
    await seed(s, m, lp, 300n * UNIT, 300n * UNIT, 'A');
    j.done.seeded = true;
    save();
  }
  const apy = await v(M, 'implied_apy');
  check('pool opened at the configured 3.50% (± 1e-9)', apy > 34_999_999_000n && apy < 35_000_001_000n, apy);
  check('PT price is below par before maturity', (await v(M, 'pt_price')) < SCALAR_12);
  check('yt_entry_open reports the series state', (await v(M, 'yt_entry_open')) === true);
  await mc.invariants('A after seed');

  await tradeWalkthrough(s, m, trader, 'A');

  // Refusals, by exact code.
  const tp = trader.publicKey();
  const qPt = await v(M, 'quote_buy_pt', [i128(10n * UNIT)]);
  await expectRefusal(trader, M, 'swap_exact_asset_for_pt', [address(tp), i128(10n * UNIT), i128(qPt * 2n), u32(0)], 81, '[A] slippage guard refuses (#81 SlippageExceeded)');
  await expectRefusal(trader, M, 'swap_exact_asset_for_pt', [address(tp), i128(10n * UNIT), i128(0), u32(1)], 101, '[A] stale deadline refuses (#101)');
  await expectRefusal(trader, M, 'swap_exact_asset_for_pt', [address(tp), i128(0), i128(0), u32(0)], 5, '[A] zero amount refuses (#5 InvalidAmount)');
  const qYt = await v(M, 'quote_buy_yt', [i128(10n * UNIT)]);
  await expectRefusal(trader, M, 'buy_yt_exact_out', [address(tp), i128(10n * UNIT), i128(qYt - 1n), u32(0)], 81, '[A] YT ceiling below cost refuses (#81)');

  // A stranger cannot sell someone else's YT: the trader's signature is required.
  await call(trader, M, 'buy_yt_exact_out', [address(tp), i128(10n * UNIT), i128(qYt + qYt / 100n + 1n), u32(0)], '[A] buy YT (for the stranger test)');
  const ytBefore = await bal(s.yt, tp);
  let strangerBlocked = false;
  try {
    await c.send(stranger, M, 'sell_yt_exact_in', [address(tp), i128(ytBefore), i128(0), u32(0)]);
  } catch {
    strangerBlocked = true;
  }
  check("[A] a stranger's transaction cannot sell the trader's YT", strangerBlocked && (await bal(s.yt, tp)) === ytBefore);
  let strangerPause = false;
  try {
    await c.send(stranger, M, 'pause', []);
  } catch {
    strangerPause = true;
  }
  check('[A] a stranger cannot pause the market', strangerPause && (await v(M, 'is_paused')) === false);

  // Admin pause blocks trades, never LP exits.
  await call(admin, M, 'pause', [], '[A] admin pauses the market');
  await expectRefusal(trader, M, 'swap_exact_asset_for_pt', [address(tp), i128(UNIT), i128(0), u32(0)], 4, '[A] paused market refuses trades (#4 Paused)');
  const [lpShares] = await v(M, 'lp_position', [address(lp.publicKey())]);
  const part = lpShares / 20n;
  const out = await call(lp, M, 'remove_liquidity', [address(lp.publicKey()), i128(part), i128(0), i128(0)], '[A] LP exits 5% while paused');
  check('[A] LP exit works while paused', Array.isArray(out) && BigInt(out[0]) > 0n && BigInt(out[1]) > 0n, out);
  await call(admin, M, 'unpause', [], '[A] admin unpauses');
  await mc.invariants('A after pause cycle');

  // Sell the stranger-test YT back, then a proportional second LP in and out.
  await call(trader, M, 'sell_yt_exact_in', [address(tp), i128(ytBefore), i128(0), u32(0)], '[A] sell the remaining YT');
  const shares2 = await seed(s, m, trader, 5n * UNIT, 0n, 'A second LP');
  const r2 = await call(trader, M, 'remove_liquidity', [address(tp), i128(shares2), i128(0), i128(0)], '[A] second LP exits fully');
  check('[A] second LP got both legs back', BigInt(r2[0]) > 0n && BigInt(r2[1]) > 0n, r2);
  await mc.invariants('A final');

  const [ptRes, asRes] = await v(M, 'reserves');
  evidence.finalPool = { ptReserve: String(ptRes), assetReserve: String(asRes), impliedApy: String(await v(M, 'implied_apy')), ptPrice: String(await v(M, 'pt_price')) };
  evidence.finishedAt = new Date().toISOString();
  writeEvidence();
  console.log(`\nPart A complete. Market ${M} is live on Series 2 and left seeded for the app.`);
}

// ================================================================ Part B — controlled fixture
const wasmFile = (n) => path.join(root, 'target/wasm32v1-none/release', `${n}.wasm`);
const sha = (n) => createHash('sha256').update(fs.readFileSync(wasmFile(n))).digest('hex');
const str = (s) => nativeToScVal(s, { type: 'string' });
const sym = (s) => xdr.ScVal.scvSymbol(s);
function seriesParams({ max_age, grace, max_apr_bps, cap, split_cap, window }) {
  // A contracttype struct is a symbol-keyed map with keys in sorted order.
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: sym('cap'), val: i128(cap) }),
    new xdr.ScMapEntry({ key: sym('grace'), val: u64(grace) }),
    new xdr.ScMapEntry({ key: sym('max_age'), val: u64(max_age) }),
    new xdr.ScMapEntry({ key: sym('max_apr_bps'), val: u32(max_apr_bps) }),
    new xdr.ScMapEntry({ key: sym('split_cap'), val: i128(split_cap) }),
    new xdr.ScMapEntry({ key: sym('window'), val: u32(window) }),
  ]);
}

async function partB() {
  const admin = await account('admin');
  const publisher = await account('publisher');
  const issuer = await account('issuer');
  const lp1 = await account('lp1');
  const lp2 = await account('lp2');
  const trader = await account('trader');
  const T = new Asset('TUSTRY', issuer.publicKey());
  const assetC = T.contractId(p.passphrase);

  if (!j.done.asset) {
    // Clawback, like genuine USTRY. Set before any trustline so every balance inherits it.
    await classic(issuer, [Operation.setOptions({ setFlags: 2 | 8 })], 'setOptions'); // revocable | clawback
    for (const kp of [admin, lp1, lp2, trader]) await trust(kp, T);
    await classic(issuer, [admin, lp1, lp2, trader].map((kp) => Operation.payment({ destination: kp.publicKey(), asset: T, amount: '10000' })), 'payments');
    await c.invoke(issuer, Operation.createStellarAssetContract({ asset: T }), 'createStellarAssetContract');
    j.done.asset = true;
    save();
    log('test asset TUSTRY issued with clawback, SAC deployed', { asset: assetC });
  }

  const P0 = 108_000_000n;
  let lastPublish = j.lastPublish ?? 0;
  async function publish(price, label) {
    const now = await c.ledgerTime();
    const wait = lastPublish + 65 - now;
    if (wait > 0) await sleep(wait * 1000);
    const t = (await c.ledgerTime()) - 5;
    await call(publisher, j.nav, 'publish', [i128(price), u64(t)], label);
    lastPublish = t;
    j.lastPublish = t;
    save();
  }

  if (!j.series) {
    const hashes = {};
    for (const n of ['spield_ustry_nav', 'spield_ustry_series', 'spield_rwa_token', 'spield_ustry_market']) {
      hashes[n] = await c.upload(admin, fs.readFileSync(wasmFile(n)));
      if (hashes[n] !== sha(n)) throw new Error(`${n}: installed hash differs from local build`);
    }
    const t0 = (await c.ledgerTime()) - 5;
    j.nav = await c.create(admin, hashes.spield_ustry_nav, [address(admin.publicKey()), address(publisher.publicKey()), address(assetC), i128(P0), u64(t0), u64(60), u32(5000)]);
    j.lastPublish = lastPublish = t0;
    j.expiry = t0 + 100 * 60;
    save();
    j.series = await c.create(admin, hashes.spield_ustry_series, [address(admin.publicKey()), address(assetC), address(j.nav), u64(j.expiry), seriesParams({ max_age: 3600, grace: 86_400, max_apr_bps: 2000, cap: 1_000_000n * UNIT, split_cap: 1_000_000n * UNIT, window: 16 })]);
    save();
    j.tokens = [];
    for (const [kind, name] of ['receipt', 'PT', 'YT'].entries())
      j.tokens.push(await c.create(admin, hashes.spield_rwa_token, [address(j.series), u32(kind), str(`Fixture ${name}`), str(`F${name}`)]));
    save();
    await call(admin, j.series, 'bind_tokens', j.tokens.map(address), 'bind claim tokens');
    j.market = await c.create(admin, hashes.spield_ustry_market, [address(admin.publicKey()), address(admin.publicKey())]);
    save();
    await call(admin, j.market, 'initialize', [address(j.series), i128(160n * SCALAR_12), i128(SCALAR_12 / 1000n), i128((SCALAR_12 * 35n) / 1000n), u32(2000)], 'initialize market');
    log('fixture deployed', { nav: j.nav, series: j.series, market: j.market, expiry: j.expiry });
  }
  const s = { series: j.series, asset: assetC, receipt: j.tokens[0], pt: j.tokens[1], yt: j.tokens[2] };
  const m = { market: j.market };
  const M = m.market;
  const mc = marketClient(m, s);
  evidence.contracts = { asset: assetC, nav: j.nav, series: j.series, market: M, pt: s.pt, yt: s.yt, expiry: j.expiry };
  writeEvidence();
  const tp = trader.publicKey();

  // The admin opens the pool (market 0.2.0+: only the admin can seed an empty pool, as
  // deploy_ustry_market.mjs does), then two equal LPs add in proportion; then the trade walkthrough.
  if (!j.done.seeded) {
    await seed(s, m, admin, 1000n * UNIT, 1000n * UNIT, 'B admin opens');
    await seed(s, m, lp1, 1000n * UNIT, 0n, 'B lp1');
    await seed(s, m, lp2, 1000n * UNIT, 0n, 'B lp2');
    j.done.seeded = true;
    save();
  }
  await mc.invariants('B after seed');
  if (!j.done.walk) {
    await tradeWalkthrough(s, m, trader, 'B');
    j.done.walk = true;
    save();
  }

  // Each stage below is journalled when it passes, so a run interrupted by a network error resumes
  // at the stage it was in instead of repeating (and re-timing) the ones already proven.
  const stage = (name) => !j.done[name];
  const passed = (name) => {
    j.done[name] = true;
    save();
  };
  // Ledger time, retried through transient network errors during the long waits.
  const ledgerNow = async () => {
    for (let i = 0; ; i++) {
      try {
        return await c.ledgerTime();
      } catch (e) {
        if (i >= 20) throw e;
        await sleep(15_000);
      }
    }
  };

  // The trader keeps some YT and PT for the failure-mode checks below.
  if (stage('holdYt')) {
    const qYt = await v(M, 'quote_buy_yt', [i128(20n * UNIT)]);
    await call(trader, M, 'buy_yt_exact_out', [address(tp), i128(20n * UNIT), i128(qYt + qYt / 50n + 1n), u32(0)], '[B] buy YT to hold');
    j.ytHeld = String(await bal(s.yt, tp));
    passed('holdYt');
  }
  const ytHeld = BigInt(j.ytHeld ?? (await bal(s.yt, tp)));
  const buyYtArgs = (max) => [address(tp), i128(5n * UNIT), i128(max), u32(0)];
  const big = 100n * UNIT;
  let pt1 = 0n;

  // ---- NAV drawdown: YT buys refused (#122); PT trades and YT sales still work.
  if (stage('drawdown')) {
  await publish((P0 * 995n) / 1000n, '[B] publish NAV −0.5% (drawdown)');
  check('[B] yt_entry_open is false in a drawdown', (await v(M, 'yt_entry_open')) === false);
  await expectRefusal(trader, M, 'buy_yt_exact_out', buyYtArgs(big), 122, '[B] drawdown refuses YT buys (#122 NavDrawdown)');
  pt1 = BigInt(await call(trader, M, 'swap_exact_asset_for_pt', [address(tp), i128(5n * UNIT), i128(0), u32(0)], '[B] PT buy works in a drawdown'));
  await call(trader, M, 'sell_yt_exact_in', [address(tp), i128(ytHeld / 2n), i128(0), u32(0)], '[B] YT sale works in a drawdown');
  await publish((P0 * 1001n) / 1000n, '[B] publish NAV recovery (+0.1% over the old high)');
  check('[B] yt_entry_open again after recovery', (await v(M, 'yt_entry_open')) === true);
  await call(trader, M, 'buy_yt_exact_out', buyYtArgs((await v(M, 'quote_buy_yt', [i128(5n * UNIT)])) * 2n), '[B] YT buy works again after recovery');
  await mc.invariants('B after drawdown cycle');
  passed('drawdown');
  }

  // ---- Series pause and cap: specific errors, everything else open.
  if (stage('seriesPauseCap')) {
  await call(admin, s.series, 'set_paused', [nativeToScVal(true)], '[B] series admin pauses new exposure');
  await expectRefusal(trader, M, 'buy_yt_exact_out', buyYtArgs(big), 123, '[B] series pause refuses YT buys (#123 SeriesPaused)');
  const ptToSell = pt1 > 0n ? pt1 : (await bal(s.pt, tp)) / 2n;
  await call(trader, M, 'swap_exact_pt_for_asset', [address(tp), i128(ptToSell), i128(0), u32(0)], '[B] PT sale works while the series is paused');
  await call(admin, s.series, 'set_paused', [nativeToScVal(false)], '[B] series unpaused');
  // Separate caps (USTRY-ISSUES #11): a full receipt cap leaves YT buys open, a full split cap closes them.
  let st = await v(s.series, 'state');
  await call(admin, s.series, 'set_cap', [i128(st.receipts > 0n ? st.receipts : 1n)], '[B] series receipt cap set to current receipts');
  await call(trader, M, 'buy_yt_exact_out', buyYtArgs((await v(M, 'quote_buy_yt', [i128(5n * UNIT)])) * 2n), '[B] YT buy still works with the receipt cap full');
  st = await v(s.series, 'state');
  await call(admin, s.series, 'set_split_cap', [i128(st.backing + 1n)], '[B] series split cap set to current backing');
  await expectRefusal(trader, M, 'buy_yt_exact_out', buyYtArgs(big), 124, '[B] full split cap refuses YT buys (#124 SeriesCapReached)');
  await call(admin, s.series, 'set_split_cap', [i128(1_000_000n * UNIT)], '[B] series split cap restored');
  await call(admin, s.series, 'set_cap', [i128(1_000_000n * UNIT)], '[B] series receipt cap restored');
  passed('seriesPauseCap');
  }

  // ---- Clawback from the series: YT trades freeze (#125), PT swaps continue, restore reopens.
  if (stage('seriesClawback')) {
  await call(issuer, assetC, 'clawback', [address(s.series), i128(1n)], '[B] issuer claws 1 stroop back from the series');
  await expectRefusal(trader, M, 'buy_yt_exact_out', buyYtArgs(big), 125, '[B] series clawback freezes YT buys (#125 SeriesCustodyFrozen)');
  await expectRefusal(trader, M, 'sell_yt_exact_in', [address(tp), i128(UNIT), i128(0), u32(0)], 125, '[B] series clawback freezes YT sales (#125)');
  const pt2 = BigInt(await call(trader, M, 'swap_exact_asset_for_pt', [address(tp), i128(2n * UNIT), i128(0), u32(0)], '[B] PT buy works during a series clawback'));
  await call(issuer, assetC, 'mint', [address(s.series), i128(1n)], '[B] issuer restores the series shortfall');
  await call(trader, M, 'swap_exact_pt_for_asset', [address(tp), i128(pt2), i128(0), u32(0)], '[B] PT sale after restoration');
  await mc.invariants('B after series clawback');
  passed('seriesClawback');
  }

  // ---- Clawback from the pool: trading fails closed (#126); both LPs exit at the same haircut.
  if (stage('poolClawback')) {
  const [, asRes] = await v(M, 'reserves');
  const lost = asRes / 10n;
  await call(issuer, assetC, 'clawback', [address(M), i128(lost)], '[B] issuer claws 10% of the pool USTRY back');
  check('[B] custody_ok reports the shortfall', (await v(M, 'custody_ok')) === false);
  await expectRefusal(trader, M, 'swap_exact_asset_for_pt', [address(tp), i128(UNIT), i128(0), u32(0)], 126, '[B] pool clawback freezes trading (#126 PoolCustodyShortfall)');
  const [s1] = await v(M, 'lp_position', [address(lp1.publicKey())]);
  const [s2] = await v(M, 'lp_position', [address(lp2.publicKey())]);
  const o1 = await call(lp1, M, 'remove_liquidity', [address(lp1.publicKey()), i128(s1 / 2n), i128(0), i128(0)], '[B] lp1 exits half during the shortfall');
  const o2 = await call(lp2, M, 'remove_liquidity', [address(lp2.publicKey()), i128(s2 / 2n), i128(0), i128(0)], '[B] lp2 exits half after lp1');
  const r1 = Number(BigInt(o1[1])) / Number(s1 / 2n);
  const r2 = Number(BigInt(o2[1])) / Number(s2 / 2n);
  check('[B] both LPs got the same USTRY per share (no race to exit)', Math.abs(r1 - r2) / r1 < 1e-6, `${r1} vs ${r2}`);
  const [, asRes2] = await v(M, 'reserves');
  const short = asRes2 - (await bal(assetC, M));
  await call(issuer, assetC, 'mint', [address(M), i128(short)], '[B] issuer restores the pool shortfall');
  check('[B] custody_ok after restoration', (await v(M, 'custody_ok')) === true);
  await call(trader, M, 'swap_exact_asset_for_pt', [address(tp), i128(UNIT), i128(0), u32(0)], '[B] trading resumes after restoration');
  await mc.invariants('B after pool clawback');
  passed('poolClawback');
  }

  // ---- Stale NAV: wait past max_age (1h) with no publication.
  if (stage('stale')) {
  const staleAt = lastPublish + 3600 + 30;
  if (staleAt > j.expiry - 300) throw new Error('fixture too short to observe staleness before expiry');
  for (let now = await ledgerNow(); now < staleAt; now = await ledgerNow()) {
    console.log(`… waiting ${Math.ceil((staleAt - now) / 60)} min for the NAV to go stale`);
    await sleep(Math.min(300, staleAt - now + 5) * 1000);
  }
  check('[B] yt_entry_open is false on stale NAV', (await v(M, 'yt_entry_open')) === false);
  await expectRefusal(trader, M, 'buy_yt_exact_out', buyYtArgs(big), 121, '[B] stale NAV refuses YT buys (#121 NavStale)');
  const pt3 = BigInt(await call(trader, M, 'swap_exact_asset_for_pt', [address(tp), i128(2n * UNIT), i128(0), u32(0)], '[B] PT buy works on stale NAV'));
  await call(trader, M, 'swap_exact_pt_for_asset', [address(tp), i128(pt3), i128(0), u32(0)], '[B] PT sale works on stale NAV');
  await call(trader, M, 'sell_yt_exact_in', [address(tp), i128(UNIT), i128(0), u32(0)], '[B] YT sale works on stale NAV');
  await mc.invariants('B on stale NAV');
  passed('stale');
  }

  // ---- Maturity: trading stops, the series finalizes, LPs exit and redeem.
  for (let now = await ledgerNow(); now < j.expiry + 30; now = await ledgerNow()) {
    console.log(`… waiting ${Math.ceil((j.expiry + 30 - now) / 60)} min for expiry`);
    await sleep(Math.min(300, j.expiry + 35 - now) * 1000);
  }
  await expectRefusal(trader, M, 'swap_exact_asset_for_pt', [address(tp), i128(UNIT), i128(0), u32(0)], 101, '[B] trading refused at expiry (#101 SeriesExpired)');
  check('[B] yt_entry_open is false at expiry', (await v(M, 'yt_entry_open')) === false);
  await publish((P0 * 1002n) / 1000n, '[B] publish a post-expiry NAV sample (the boundary)');
  const fin = await call(trader, s.series, 'finalize', [], '[B] anyone finalizes the series');
  check('[B] series finalized', (await v(s.series, 'state')).finalized === true, fin ? 'ok' : '');
  for (const [name, kp] of [['admin', admin], ['lp1', lp1], ['lp2', lp2]]) {
    const [sh] = await v(M, 'lp_position', [address(kp.publicKey())]);
    await call(kp, M, 'remove_liquidity', [address(kp.publicKey()), i128(sh), i128(0), i128(0)], `[B] ${name} exits the rest after expiry`);
  }
  for (const [name, kp] of [['admin', admin], ['lp1', lp1], ['lp2', lp2], ['trader', trader]]) {
    const pt = await bal(s.pt, kp.publicKey());
    if (pt > 0n) {
      const a0 = await bal(assetC, kp.publicKey());
      await call(kp, s.series, 'redeem', [address(kp.publicKey()), i128(pt), i128(0)], `[B] ${name} redeems all PT after finalization`);
      check(`[B] ${name} PT fully redeemed for USTRY`, (await bal(s.pt, kp.publicKey())) === 0n && (await bal(assetC, kp.publicKey())) > a0);
    }
    await call(kp, s.series, 'claim_yield', [address(kp.publicKey())], `[B] ${name} claims remaining YT yield`);
  }
  const stEnd = await v(s.series, 'state');
  const seriesHeld = await bal(assetC, s.series);
  check('[B] series still solvent at the end', seriesHeld >= stEnd.receipts + stEnd.backing, `${seriesHeld} ≥ ${stEnd.receipts + stEnd.backing}`);
  const [ptEnd, asEnd] = await v(M, 'reserves');
  check('[B] pool emptied to the locked minimum only', ptEnd < UNIT && asEnd < UNIT, `PT ${ptEnd}, asset ${asEnd}`);
  evidence.finishedAt = new Date().toISOString();
  writeEvidence();
  console.log('\nPart B complete.');
}

try {
  await (mode === 'series-2' ? partA() : partB());
  const failed = evidence.checks.filter((x) => !x.ok).length;
  console.log(`\n${evidence.checks.length} checks, ${failed} failed. Evidence: ${evidenceFile}`);
} catch (e) {
  evidence.error = String(e.message ?? e);
  writeEvidence();
  console.error(`\nSTOPPED: ${e.message}\nEvidence so far: ${evidenceFile}`);
  process.exit(1);
}
