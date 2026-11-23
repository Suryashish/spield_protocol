// Ledger-entry TTL helpers for the USTRY keeper: read how long a contract instance, a code entry
// or a single data entry lives, decide whether it is due for a bump, and build the permissionless
// ExtendFootprintTTL transaction that bumps it. Nothing here signs or submits.
import {
  Account,
  Address,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';

export const LEDGERS_PER_DAY = 17_280;
// Stellar mainnet caps an entry's TTL at 3,110,400 ledgers (180 days) from the current ledger.
export const MAX_EXTEND_TO = 3_110_000;

const persistent = () =>
  typeof xdr.ContractDataDurability.persistent === 'function'
    ? xdr.ContractDataDurability.persistent()
    : xdr.ContractDataDurability.persistent;

/** Ledger key of a contract's instance entry (what holds its code pointer and instance storage). */
export const instanceKey = (contractId) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: persistent(),
    }),
  );

/** Ledger key of an uploaded WASM (the code entry), from its hex hash. */
export const codeKey = (hashHex) =>
  xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(hashHex, 'hex') }));

/** Ledger key of a persistent contract-data entry under an arbitrary ScVal key. */
export const dataKey = (contractId, scKey) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key: scKey,
      durability: persistent(),
    }),
  );

/**
 * How many days an entry has left, and whether it is under the extension threshold.
 * A missing `liveUntil` (entry not found or already archived) always needs attention.
 */
export function ttlDecision({ liveUntil, latest, thresholdDays }) {
  if (!Number.isFinite(liveUntil) || !Number.isFinite(latest))
    return { days: null, needsExtend: true, missing: true };
  const days = (liveUntil - latest) / LEDGERS_PER_DAY;
  return { days, needsExtend: days < thresholdDays, missing: false };
}

/** Stable identity of a ledger key (its XDR), so one entry is never extended twice in a run. */
export const keyId = (key) => (typeof key?.toXDR === 'function' ? key.toXDR('base64') : String(key));

/** Who is served first when the fee cap cannot cover everything: our own entries, then RedStone's. */
export const GROUP_ORDER = ['ours', 'redstone'];

/** Keep only the entries that are due, preserving label and key. */
export function planExtensions(entries, thresholdDays) {
  return entries
    .map((e) => ({ ...e, ...ttlDecision({ liveUntil: e.liveUntil, latest: e.latest, thresholdDays }) }))
    .filter((e) => e.needsExtend && !e.missing);
}

/**
 * Entries to extend now, in the order to spend a capped budget on them: due entries only, ours before
 * anyone else's (`groupOrder`), and within a group the lowest TTL first, so the most urgent entry is
 * never starved by a less urgent one. The same ledger key listed twice (a code entry shared by
 * several contracts) appears once, at its first (most urgent) position.
 */
export function orderForExtension(entries, thresholdDays, groupOrder = GROUP_ORDER) {
  const rank = (g) => {
    const i = groupOrder.indexOf(g);
    return i < 0 ? groupOrder.length : i;
  };
  const seen = new Set();
  return planExtensions(entries, thresholdDays)
    .sort((a, b) => rank(a.group) - rank(b.group) || a.days - b.days || String(a.label).localeCompare(String(b.label)))
    .filter((e) => {
      const id = keyId(e.key);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
}

/**
 * Extend the due entries one at a time under one fee budget. A single ExtendFootprintTTL per entry
 * means hitting the cap skips only what does not fit: a big entry that no longer fits is skipped
 * and cheaper ones behind it are still extended.
 *
 * If a due entry does not fit in what is left, it is extended by FEWER days instead of not at all
 * (rent is linear in the days added), as long as that adds at least a day: a code entry that fell
 * far behind during an outage must not be abandoned because lifting it all the way costs more than
 * the cap. The next run lifts it further.
 *
 *   estimate(entry, extendTo)   -> { fee } (stroops, the simulated maximum fee) for lifting the entry
 *                                  to `extendTo` ledgers from now
 *   submit(entry, estimate)     -> transaction hash
 *   extendTo                    the target in ledgers (see extendToLedgers)
 *   dryRun                      nothing is submitted; fees count toward the budget as if they had been
 *
 * Returns `{ results, spent }`; each result is `{ entry, status, fee, hash, reason, partialDays }` with
 * status `extended`, `would-extend` (dry run), `skipped` (over the remaining cap) or `failed`.
 * A failed submit still counts its fee: the transaction may have landed, so the cap stays honest.
 */
export async function extendWithinCap({ entries, thresholdDays, capStroops, extendTo, estimate, submit, dryRun = false, pause = async () => {}, groupOrder = GROUP_ORDER }) {
  const cap = BigInt(capStroops);
  let spent = 0n;
  const results = [];
  for (const entry of orderForExtension(entries, thresholdDays, groupOrder)) {
    const r = { entry, status: null, fee: null, hash: null, reason: null, partialDays: null };
    results.push(r);
    let est;
    try {
      await pause();
      est = await estimate(entry, extendTo);
      r.fee = BigInt(est.fee);
      const left = cap - spent;
      if (!feeWithinCap(r.fee, left)) {
        // Shrink the extension to what the remaining budget buys (with a 10% margin for rounding).
        const ttl = entry.liveUntil - entry.latest;
        const added = extendTo - ttl;
        const fit = Math.floor((added * Number(left) * 0.9) / Number(r.fee));
        if (left > 0n && fit >= LEDGERS_PER_DAY) {
          const shrunk = await estimate(entry, ttl + fit);
          if (feeWithinCap(shrunk.fee, left)) {
            est = shrunk;
            r.fee = BigInt(shrunk.fee);
            r.partialDays = fit / LEDGERS_PER_DAY;
          }
        }
      }
      if (!feeWithinCap(r.fee, left)) {
        r.status = 'skipped';
        r.reason =
          r.fee > cap
            ? `needs up to ${stroopsToXlm(r.fee)} XLM, more than the whole per-run cap of ${stroopsToXlm(cap)} XLM: raise --max-extend-fee-xlm`
            : `needs up to ${stroopsToXlm(r.fee)} XLM, only ${stroopsToXlm(left)} XLM left of the per-run cap`;
        continue;
      }
    } catch (e) {
      r.status = 'failed';
      r.reason = String(e.message).split('\n')[0];
      continue;
    }
    if (dryRun) {
      r.status = 'would-extend';
      spent += r.fee;
      continue;
    }
    try {
      r.hash = await submit(entry, est);
      r.status = 'extended';
    } catch (e) {
      r.status = 'failed';
      r.reason = String(e.message).split('\n')[0];
    }
    spent += r.fee;
  }
  return { results, spent };
}

/** Sum the estimated fees (stroops) by entry kind (`code`, `instance`, `mapping`): what drives the cost. */
export function feeByKind(results) {
  const out = new Map();
  for (const r of results) if (r.fee != null) out.set(r.entry.kind ?? 'other', (out.get(r.entry.kind ?? 'other') ?? 0n) + r.fee);
  return out;
}

/** The `extendTo` for measuring `days` more days of rent on an entry, never past the network cap. */
export function measureExtendTo(entry, days = 30) {
  const left = Number.isFinite(entry.liveUntil) && Number.isFinite(entry.latest) ? Math.max(0, entry.liveUntil - entry.latest) : 0;
  const extendTo = Math.min(left + Math.round(days * LEDGERS_PER_DAY), MAX_EXTEND_TO);
  return { extendTo, addedLedgers: Math.max(0, extendTo - left) };
}

/** Scale the fee of an `addedLedgers` extension to a 30-day figure (stroops), or null if nothing was added. */
export function perThirtyDays(feeStroops, addedLedgers) {
  return addedLedgers > 0 ? (BigInt(feeStroops) * BigInt(30 * LEDGERS_PER_DAY)) / BigInt(addedLedgers) : null;
}

/** Convert a day count to the `extendTo` ledger count, never above the network cap. */
export function extendToLedgers(days) {
  const n = Math.round(Number(days) * LEDGERS_PER_DAY);
  if (!(n > 0)) throw new Error('extend-to days must be positive');
  return Math.min(n, MAX_EXTEND_TO);
}

/** Whether a fee (stroops, bigint or number) is within the cap (stroops). */
export function feeWithinCap(feeStroops, capStroops) {
  return BigInt(feeStroops) <= BigInt(capStroops);
}

export const xlmToStroops = (xlm) => BigInt(Math.round(Number(xlm) * 1e7));
export const stroopsToXlm = (s) => (Number(s) / 1e7).toFixed(7);

/** Read an entry's live-until ledger. Returns `{ exists, liveUntil, latest }`. */
export async function readEntryTtl(server, key) {
  const r = await server.getLedgerEntries(key);
  const e = r.entries?.[0];
  return { exists: !!e, liveUntil: e?.liveUntilLedgerSeq, latest: r.latestLedger, entry: e };
}

/**
 * Build and simulate an ExtendFootprintTTL transaction for `keys`, extending each to `extendTo`
 * ledgers from now. `source` is a funded account for a real run, or any account for a dry run
 * (simulation needs no signature). Returns `{ tx, fee, minResourceFee }` where `tx` is assembled
 * (and unsigned) and `fee` is its total maximum fee in stroops as a bigint.
 */
export async function buildExtendTx({ server, passphrase, source, keys, extendTo }) {
  if (!keys.length) throw new Error('no keys to extend');
  const data = new SorobanDataBuilder().setReadOnly(keys).build();
  const tx = new TransactionBuilder(source, { fee: '100', networkPassphrase: passphrase })
    .addOperation(Operation.extendFootprintTtl({ extendTo }))
    .setSorobanData(data)
    .setTimeout(120)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`extend simulation: ${sim.error.split('\n')[0]}`);
  const assembled = rpc.assembleTransaction(tx, sim).build();
  return { tx: assembled, fee: BigInt(assembled.fee), minResourceFee: BigInt(sim.minResourceFee) };
}

/** A throwaway account object for read-only simulation (sequence is irrelevant there). */
export const simAccount = (g) => new Account(g, '0');
