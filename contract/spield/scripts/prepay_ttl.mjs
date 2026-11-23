#!/usr/bin/env node
// OPT-IN. Buys extra contract lifetime up front, for a series that runs past what deploy includes
// (USTRY-ISSUES decision 4). Not needed for a 60-day USTRY series: see "When to use it" below.
//
//   node prepay_ttl.mjs <testnet|mainnet> --key <stellar-keys name | env:VAR> --contracts C…,C… \
//        --expiry <unix secs> [--exit-days 30] [--margin-days 7] [--max-fee-xlm N] [--dry-run] \
//        [--confirm-mainnet]
//   (or --days N instead of --expiry, for a fixed lifetime from now)
//
// When to use it: mainnet gives every new contract and code entry 120 days, included in the deploy.
// The USTRY contracts (series 0.4.0+, claim token, market 0.4.0+) renew themselves only in their
// final 7 days, so with no prepay every user is rent-free until day 113 after deploy: a 60-day
// term, the 7-day grace and about 46 days of exits. Use this only for a longer series or exit
// window, before day 113. The live Blend contracts renew in their final 30 days instead, so pass
// --margin-days 30 for them; their reused code also starts with less than 120 days.
//
// Why: a contract's instance and its WASM code are ledger entries that pay rent per day of life,
// paid by whichever transaction extends them. Our contracts renew themselves only as a last
// resort (USTRY 0.4.0+: in the final 7 days, to 30; Blend: under 30 days, to 60), and the user
// whose call crosses that line pays that rent in one fee, several XLM on mainnet. So every instance and code entry is extended to
//
//     expiry + exit window + renewal margin (7 days for USTRY, 30 for Blend)
//
// which keeps every call in the term, the grace and the exit window clear of that line. Rent is
// paid per day either way; this only makes the deployer pay it, once, instead of a user.
//
// Cost: an entry that already lives long enough costs nothing; only missing days are paid. Mainnet rent, simulated 2026-11-23: about
// 62 XLM per 30 days for the six Blend code entries; USTRY about 40 to 55.
//
// Extending is permissionless and only ever lengthens a lifetime, so any funded key can pay. One
// ExtendFootprintTTL per entry (a code entry shared by several contracts is extended once). Prints
// every entry's lifetime and the fee before sending; --dry-run sends nothing.
import { Keypair } from '@stellar/stellar-sdk';
import { buildExtendTx, codeKey, instanceKey, LEDGERS_PER_DAY, MAX_EXTEND_TO, readEntryTtl, simAccount, stroopsToXlm, xlmToStroops } from './ustry_ttl.mjs';
import { client, keypair } from './ustry_v2.mjs';

/** USTRY 0.4.0+ contracts renew only in their final 7 days (Blend: 30, pass --margin-days 30). */
export const RENEWAL_MARGIN_DAYS = 7;
export const DEFAULT_EXIT_DAYS = 30;

/** The entries to prepay for these contracts: each instance, and each distinct code hash once. */
export function prepayEntries(infos) {
  const out = [];
  const seen = new Set();
  for (const { contract, wasmHash } of infos) {
    out.push({ label: `${contract.slice(0, 8)}… instance`, key: instanceKey(contract) });
    if (!seen.has(wasmHash)) {
      seen.add(wasmHash);
      out.push({ label: `code ${wasmHash.slice(0, 8)}…`, key: codeKey(wasmHash) });
    }
  }
  return out;
}

/**
 * Lifetime to prepay, in ledgers from now: `expiry + exitDays + 30` days, or `days` from now.
 * Capped at the network maximum, which is reported so a caller can see a window it cannot get.
 */
export function prepayTarget({ now, expiry = null, exitDays = DEFAULT_EXIT_DAYS, marginDays = RENEWAL_MARGIN_DAYS, days = null }) {
  let d;
  if (days != null) d = Number(days);
  else {
    if (expiry == null) throw new Error('give --expiry (the series expiry, unix seconds) or --days');
    d = (Number(expiry) - Number(now)) / 86_400 + Number(exitDays) + Number(marginDays);
  }
  if (!(d > 0)) throw new Error(`prepay target must be in the future (got ${d.toFixed(1)} days)`);
  const wanted = Math.ceil(d * LEDGERS_PER_DAY);
  return { extendTo: Math.min(wanted, MAX_EXTEND_TO), wantedDays: d, capped: wanted > MAX_EXTEND_TO };
}

/** Refuses an unsafe invocation before any network call. Returns the parsed options. */
export function parseArgs(argv) {
  const network = argv[0];
  const arg = (n, f) => {
    const i = argv.indexOf(`--${n}`);
    return i > 0 && argv[i + 1] ? argv[i + 1] : f;
  };
  const flag = (n) => argv.includes(`--${n}`);
  if (!['testnet', 'mainnet'].includes(network)) throw new Error('usage: prepay_ttl.mjs <testnet|mainnet> --key K --contracts C…,C… --expiry T');
  const contracts = String(arg('contracts', '')).split(',').filter(Boolean);
  if (!contracts.length || !contracts.every((c) => /^C[A-Z2-7]{55}$/.test(c))) throw new Error('--contracts C…[,C…] is required');
  const dryRun = flag('dry-run');
  const key = arg('key');
  if (!key && !dryRun) throw new Error('--key is required (or --dry-run)');
  if (network === 'mainnet' && !dryRun && !flag('confirm-mainnet')) throw new Error('mainnet sends real XLM: pass --confirm-mainnet');
  const expiry = arg('expiry', null);
  const days = arg('days', null);
  if (expiry == null && days == null) throw new Error('give --expiry (the series expiry, unix seconds) or --days');
  const maxFee = arg('max-fee-xlm') == null ? null : xlmToStroops(arg('max-fee-xlm'));
  return { network, contracts: [...new Set(contracts)], dryRun, key, expiry, days, exitDays: Number(arg('exit-days', String(DEFAULT_EXIT_DAYS))), marginDays: Number(arg('margin-days', String(RENEWAL_MARGIN_DAYS))), maxFee };
}

/**
 * Extend each contract's instance and code to the target (see prepayTarget). Entries already at or
 * past it are skipped. Throws, sending nothing, when the total would exceed `maxFee` stroops.
 * Returns `{ total, sent, skipped }`.
 */
export async function prepay({ network, keySpec = null, contracts, expiry = null, days = null, exitDays = DEFAULT_EXIT_DAYS, marginDays = RENEWAL_MARGIN_DAYS, maxFee = null, dryRun = false, log = console.log }) {
  const c = client(network);
  const p = c.profile;
  const kp = keySpec ? keypair(keySpec) : null;
  const now = await c.ledgerTime();
  const { extendTo, wantedDays, capped } = prepayTarget({ now, expiry, exitDays, marginDays, days });
  log(`prepay: each instance and code entry to ${(extendTo / LEDGERS_PER_DAY).toFixed(1)} days from now` + (expiry != null ? ` (expiry + ${exitDays} d exit window + ${marginDays} d renewal margin)` : ''));
  if (capped) log(`  note: wanted ${wantedDays.toFixed(1)} days, the network maximum is lower; a renewal can fall inside the exit window`);
  const infos = [];
  for (const contract of [...new Set(contracts)]) infos.push({ contract, wasmHash: (await c.contractInfo(contract)).wasmHash });
  let total = 0n;
  const plan = [];
  let skipped = 0;
  for (const e of prepayEntries(infos)) {
    const t = await readEntryTtl(c.server, e.key);
    if (!t.exists) throw new Error(`${e.label} is not on chain (archived?): restore it first`);
    const left = t.liveUntil - t.latest;
    if (left >= extendTo) {
      skipped++;
      log(`  ${e.label.padEnd(22)} ${(left / LEDGERS_PER_DAY).toFixed(1)} d: already long enough`);
      continue;
    }
    const source = kp && !dryRun ? await c.server.getAccount(kp.publicKey()) : simAccount(p.reader);
    const built = await buildExtendTx({ server: c.server, passphrase: p.passphrase, source, keys: [e.key], extendTo });
    total += built.fee;
    plan.push(e);
    log(`  ${e.label.padEnd(22)} ${(left / LEDGERS_PER_DAY).toFixed(1)} d -> ${(extendTo / LEDGERS_PER_DAY).toFixed(1)} d: fee up to ${stroopsToXlm(built.fee)} XLM`);
    await new Promise((r) => setTimeout(r, 300));
  }
  log(`prepay total: up to ${stroopsToXlm(total)} XLM for ${plan.length} entr${plan.length === 1 ? 'y' : 'ies'} (${network})`);
  if (maxFee != null && total > BigInt(maxFee)) throw new Error(`prepay would cost ${stroopsToXlm(total)} XLM, over the ${stroopsToXlm(maxFee)} XLM cap: nothing sent`);
  if (dryRun || !plan.length) return { total, sent: 0, skipped };
  if (!kp) throw new Error('a key is required to send');
  for (const e of plan) {
    // Rebuild against the current sequence number just before each send.
    const built = await buildExtendTx({ server: c.server, passphrase: p.passphrase, source: await c.server.getAccount(kp.publicKey()), keys: [e.key], extendTo });
    built.tx.sign(Keypair.fromSecret(kp.secret()));
    const sent = await c.server.sendTransaction(built.tx);
    if (!['PENDING', 'DUPLICATE'].includes(sent.status)) throw new Error(`${e.label}: not accepted (${sent.status})`);
    let ok = false;
    for (let n = 0; n < 40 && !ok; n++) {
      const r = await c.server.getTransaction(sent.hash);
      if (r.status === 'FAILED') throw new Error(`${e.label}: transaction ${sent.hash} failed`);
      ok = r.status === 'SUCCESS';
      if (!ok) await new Promise((res) => setTimeout(res, 1500));
    }
    if (!ok) throw new Error(`${e.label}: ${sent.hash} unconfirmed; check it before re-running`);
    const after = await readEntryTtl(c.server, e.key);
    log(`  prepaid ${e.label}: now ${((after.liveUntil - after.latest) / LEDGERS_PER_DAY).toFixed(1)} d (${sent.hash})`);
  }
  return { total, sent: plan.length, skipped };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  Promise.resolve()
    .then(() => {
      const o = parseArgs(process.argv.slice(2));
      return prepay({ network: o.network, keySpec: o.key, contracts: o.contracts, expiry: o.expiry, days: o.days, exitDays: o.exitDays, marginDays: o.marginDays, maxFee: o.maxFee, dryRun: o.dryRun });
    })
    .catch((err) => {
      console.error(`prepay_ttl: ${err.message}`);
      process.exit(1);
    });
}
