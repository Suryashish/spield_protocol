import { getActiveSeriesRevision } from './config';
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import { DECIMALS, NETWORK, RPC_URLS, RPC_WRITE_URLS } from './config';
import { signWithWallet } from './stellar';
import {
  autoRestoredEntryCount,
  emitArchivedState,
  restoreArchivedState,
  simulateWithRestore,
  type RestoreRpc,
} from './restore';

/**
 * Low-level Soroban helpers shared by the contract clients.
 *
 * Reads are done by *simulating* a transaction (no signature, no fee) and decoding
 * the return value. Writes build a real transaction, simulate it to attach the
 * Soroban footprint/auth, hand it to the connected wallet to sign, then submit and
 * poll for the result. All amounts cross the boundary as `i128` in the underlying's
 * smallest unit (7 decimals).
 */

/**
 * How long any single RPC call may hang before we give up on that endpoint.
 *
 * A timeout, not just an error handler: the failure mode that produced "Couldn't reach the network"
 * was usually a socket that never answered rather than one that refused. Without a deadline the
 * request sits open forever and no fallback is ever reached.
 */
const RPC_TIMEOUT_MS = 15_000;

/** After this long on a fallback, try the primary again — a blip should not demote it forever. */
const STICKY_MS = 5 * 60_000;

const readPool: Pool = RPC_URLS.map((url) => ({ url, server: new rpc.Server(url, { allowHttp: false }) }));

/**
 * A separate pool for writes, ordered by {@link RPC_WRITE_URLS} — dedicated endpoint first.
 * Kept separate (rather than reusing the read pool's sticky index) so a read failing over does not
 * drag the write path onto a load-balanced endpoint, which is the one thing writes cannot tolerate.
 */
const writePool: Pool = RPC_WRITE_URLS.map((url) => ({
  url,
  server: new rpc.Server(url, { allowHttp: false }),
}));

let activeIdx = 0;
let activeSince = 0;
let writeIdx = 0;
let writeSince = 0;

/**
 * Is this a transport failure (retry elsewhere) or a real answer (do not)?
 *
 * The distinction matters: a simulation that reverts, a malformed transaction, an account that does
 * not exist — those are *answers*. Asking a second endpoint the same question returns the same
 * answer, one timeout later. Only unreachability, rate limits and 5xx are worth failing over.
 */
export const isTransportFailure = (e: unknown): boolean => {
  if (e == null) return false;
  // A simulation that ran and reverted is an answer, however its text happens to read.
  if (isContractReadError(e)) return false;
  const err = e as { response?: { status?: number }; status?: number; message?: string };
  const status = err.response?.status ?? err.status;
  // 403 belongs here with 429: proxies in front of these endpoints return it for throttling and
  // bot-heuristic rejections, not just for genuine authorisation failures. Treating it as a real
  // answer meant one throttled read surfaced as "Some wallet data failed to load".
  if (typeof status === 'number') return status === 429 || status === 403 || status >= 500;
  const msg = String(err.message ?? e).toLowerCase();
  return (
    msg.includes('failed to fetch') ||
    msg.includes('fetch failed') ||
    msg.includes('load failed') ||
    msg.includes('networkerror') ||
    msg.includes('network error') ||
    msg.includes('network request failed') ||
    msg.includes('err_network') ||
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('aborted') ||
    msg.includes('econnrefused') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('eai_again') ||
    msg.includes('socket hang up') ||
    msg.includes('enotfound') ||
    // A JSON-RPC error body carries no HTTP status, only text.
    msg.includes('too many requests') ||
    msg.includes('rate limit') ||
    msg.includes('bad gateway') ||
    msg.includes('service unavailable') ||
    msg.includes('gateway timeout')
  );
};

/**
 * A simulation that **ran** and reverted: the contract's own answer, not a transport failure.
 *
 * Thrown by {@link readContract}. The message is unchanged from before (`<method> failed: <host
 * error>`), so existing text matching keeps working; the class exists so read helpers can tell
 * "the chain said no" from "we could not ask", which must never be treated alike: a throttled
 * balance read is not a zero balance, and a dropped receipt read is not a missing receipt.
 */
export class ContractReadError extends Error {
  readonly method: string;
  readonly detail: string;
  constructor(method: string, detail: string) {
    super(`${method} failed: ${detail}`);
    this.name = 'ContractReadError';
    this.method = method;
    this.detail = detail;
  }
}

/** Is `e` a {@link ContractReadError}? Name-checked too, so it survives a second bundle copy. */
export const isContractReadError = (e: unknown): e is ContractReadError =>
  e instanceof ContractReadError || (e as { name?: unknown } | null)?.name === 'ContractReadError';

/**
 * The contract error code a failed simulation reports: the first `Error(Contract, #N)` in its
 * text, which is the one the invoked contract panicked with (later ones are diagnostic events).
 * `null` for anything else, including every transport failure.
 */
export const contractErrorCode = (e: unknown): number | null => {
  if (e == null) return null;
  const text = String((e as { message?: unknown }).message ?? e);
  const m = /Error\(Contract, #(\d+)\)/.exec(text);
  return m ? Number(m[1]) : null;
};

const withTimeout = <T>(work: Promise<T>): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('RPC timed out')), RPC_TIMEOUT_MS);
    work.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });

/**
 * Run `op` against the healthiest endpoint, walking the pool on transport failures.
 *
 * Whichever endpoint answers becomes sticky, so a degraded primary costs one timeout rather than one
 * per call. Failing over a `sendTransaction` is safe on Stellar: the hash is deterministic from the
 * signed envelope, so a resubmission either lands the same transaction or is rejected as a
 * duplicate — it cannot produce two.
 */
/** Is this specifically a throttle, as opposed to an unreachable endpoint? */
const isRateLimited = (e: unknown): boolean => {
  const err = e as { response?: { status?: number }; status?: number; message?: string };
  const status = err.response?.status ?? err.status;
  if (status === 429 || status === 403) return true;
  const msg = String(err.message ?? e).toLowerCase();
  return msg.includes('429') || msg.includes('too many requests') || msg.includes('rate limit');
};

/**
 * Maximum RPC requests in flight at once, across the whole app.
 *
 * One dashboard refresh fans out to ~30 calls: `getMarketStats` alone is 8, the receipt scan walks
 * up to 64 ids six at a time, and five wallet reads run in parallel on top of the protocol reads.
 * Fired all at once that is a burst, and a burst is what gets throttled — measured, QuickNode
 * returned 429 for **10 of 20** simultaneous requests while the public endpoint absorbed all 20.
 * Since the app fails over between them, a burst could exhaust both and surface as
 * "Couldn't reach the network" even though neither endpoint was actually down.
 *
 * Six keeps every endpoint inside its limit while barely affecting wall time, because these calls
 * are latency-bound rather than throughput-bound.
 */
const MAX_INFLIGHT = 6;
let inflight = 0;
const waiting: Array<() => void> = [];

const acquire = (): Promise<void> => {
  if (inflight < MAX_INFLIGHT) {
    inflight += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    waiting.push(() => {
      inflight += 1;
      resolve();
    });
  });
};

const release = () => {
  inflight -= 1;
  waiting.shift()?.();
};

/** Randomise a backoff by up to 50%, so a throttled burst does not retry in lockstep. */
const jitter = (ms: number) => ms + Math.floor(Math.random() * ms * 0.5);

/**
 * Per-endpoint cooldown, shared by the read and write pools (keyed by URL).
 *
 * Why this exists: the public mainnet RPC allows about 55 requests per 10 s, then answers 429 with
 * `Retry-After` of up to 9 s. Retrying a throttled endpoint after 250 ms, as this used to, spends
 * every retry inside that window, and six queued calls each did it independently, so one throttle
 * turned into a whole refresh of failed reads ("Some wallet data failed to load"). Now the first
 * 429 benches the endpoint for the whole window, and every call behind it goes straight to the
 * next healthy endpoint instead of discovering the throttle again for itself.
 */
type Health = { coolUntil: number; fails: number };
const health = new Map<string, Health>();

/** How long a 429 benches an endpoint when we cannot read `Retry-After` (browsers hide it cross-origin). */
const THROTTLE_COOLDOWN_MS = 10_000;
/** Longest we will honour a `Retry-After`, so a hostile or broken header cannot stall the app. */
const MAX_COOLDOWN_MS = 15_000;
/** Other transport failures back off 2 s, 4 s, 8 s ... up to a minute while they keep failing. */
const FAIL_BASE_MS = 2_000;
const FAIL_MAX_MS = 60_000;

const retryAfterMs = (e: unknown): number | null => {
  const h = (e as { response?: { headers?: unknown } } | null)?.response?.headers as
    | { get?: (k: string) => string | null; [k: string]: unknown }
    | undefined;
  if (!h) return null;
  const raw = typeof h.get === 'function' ? h.get('retry-after') : (h['retry-after'] as string | undefined);
  const secs = Number(raw);
  return raw != null && Number.isFinite(secs) && secs >= 0 ? secs * 1000 : null;
};

const bench = (url: string, e: unknown) => {
  const prev = health.get(url) ?? { coolUntil: 0, fails: 0 };
  const fails = prev.fails + 1;
  const ms = isRateLimited(e)
    ? Math.min(MAX_COOLDOWN_MS, retryAfterMs(e) ?? THROTTLE_COOLDOWN_MS)
    : Math.min(FAIL_MAX_MS, FAIL_BASE_MS * 2 ** (fails - 1));
  health.set(url, { coolUntil: Math.max(prev.coolUntil, Date.now() + ms), fails });
};

const coolingFor = (url: string): number => Math.max(0, (health.get(url)?.coolUntil ?? 0) - Date.now());

type Pool = { url: string; server: rpc.Server }[];

const walk = async <T>(
  pool: Pool,
  start: number,
  onStick: (idx: number) => void,
  op: (s: rpc.Server) => Promise<T>,
  /**
   * Attempts before giving up. Reads get several per endpoint: when every endpoint is benched we
   * wait out the shortest cooldown rather than failing, because a throttle that clears in a few
   * seconds should cost a few seconds, not a "Couldn't reach the network" banner.
   */
  maxAttempts = pool.length,
): Promise<T> => {
  let lastErr: unknown = new Error('No RPC endpoint configured');
  let attempts = 0;
  while (attempts < maxAttempts && pool.length > 0) {
    // First endpoint, in preference order from `start`, that is not benched.
    let idx = -1;
    let soonest = Infinity;
    for (let i = 0; i < pool.length; i++) {
      const j = (start + i) % pool.length;
      const wait = coolingFor(pool[j].url);
      if (wait === 0) {
        idx = j;
        break;
      }
      soonest = Math.min(soonest, wait);
    }
    if (idx === -1) {
      // Everything is benched: wait for the first endpoint to come back, then pick again.
      await sleep(jitter(Math.min(soonest, MAX_COOLDOWN_MS) + 50));
      continue;
    }
    await acquire();
    // Another call may have benched this endpoint while we queued for a slot. Pick again rather
    // than spend an attempt confirming what it already found out.
    if (coolingFor(pool[idx].url) > 0) {
      release();
      continue;
    }
    attempts += 1;
    try {
      const out = await withTimeout(op(pool[idx].server));
      health.delete(pool[idx].url);
      if (idx !== start) onStick(idx);
      return out;
    } catch (e) {
      if (!isTransportFailure(e)) throw e;
      lastErr = e;
      bench(pool[idx].url, e);
    } finally {
      release();
    }
  }
  // Always an Error: a JSON-RPC error body is a plain `{ code, message }` object, and rejecting
  // with that loses the stack and prints as "[object Object]" wherever it surfaces.
  throw lastErr instanceof Error
    ? lastErr
    : new Error(String((lastErr as { message?: unknown } | null)?.message ?? lastErr));
};

/** Attempts a read may make before it gives up. See `walk`. */
const READ_ATTEMPTS = Math.max(4, RPC_URLS.length * 2);

const failover = <T>(op: (s: rpc.Server) => Promise<T>): Promise<T> => {
  if (activeIdx !== 0 && Date.now() - activeSince > STICKY_MS) activeIdx = 0;
  return walk(readPool, activeIdx, (i) => {
    activeIdx = i;
    activeSince = Date.now();
  }, op, READ_ATTEMPTS);
};

/** Same, over the write pool. Used by {@link writeContract} for every call in a transaction flow. */
const failoverWrite = <T>(op: (s: rpc.Server) => Promise<T>): Promise<T> => {
  if (writeIdx !== 0 && Date.now() - writeSince > STICKY_MS) writeIdx = 0;
  return walk(writePool, writeIdx, (i) => {
    writeIdx = i;
    writeSince = Date.now();
  }, op);
};

/** The write pool, shaped for `restoreArchivedState`. Its account read is plain, not `freshAccount`. */
const writeRestoreRpc: RestoreRpc = {
  getAccount: (address) => failoverWrite((srv) => srv.getAccount(address)),
  simulateTransaction: (tx) => failoverWrite((srv) => srv.simulateTransaction(tx)),
  sendTransaction: (tx) => failoverWrite((srv) => srv.sendTransaction(tx)),
  getTransaction: (hash) => failoverWrite((srv) => srv.getTransaction(hash)),
};

/**
 * The Soroban RPC client, with automatic failover across {@link RPC_URLS}.
 *
 * Exposes exactly the methods the app uses. It is a plain object rather than an `rpc.Server`
 * subclass because nothing passes `server` around as a value — only its methods are called.
 */
export const server = {
  getAccount: (...a: Parameters<rpc.Server['getAccount']>) => failover((s) => s.getAccount(...a)),
  getEvents: (...a: Parameters<rpc.Server['getEvents']>) => failover((s) => s.getEvents(...a)),
  getFeeStats: (...a: Parameters<rpc.Server['getFeeStats']>) => failover((s) => s.getFeeStats(...a)),
  getLatestLedger: (...a: Parameters<rpc.Server['getLatestLedger']>) =>
    failover((s) => s.getLatestLedger(...a)),
  getTransaction: (...a: Parameters<rpc.Server['getTransaction']>) =>
    failover((s) => s.getTransaction(...a)),
  sendTransaction: (...a: Parameters<rpc.Server['sendTransaction']>) =>
    failover((s) => s.sendTransaction(...a)),
  simulateTransaction: (...a: Parameters<rpc.Server['simulateTransaction']>) =>
    failover((s) => s.simulateTransaction(...a)),
};

const SCALE = 10n ** BigInt(DECIMALS);

/** Convert a human amount (e.g. "10.5") to a base-unit bigint (e.g. 105000000n). */
export const toBaseUnits = (amount: string | number): bigint => {
  const s = String(amount).trim();
  if (!s || Number.isNaN(Number(s))) return 0n;
  const neg = s.startsWith('-');
  const [whole, fracRaw = ''] = s.replace('-', '').split('.');
  const frac = (fracRaw + '0'.repeat(DECIMALS)).slice(0, DECIMALS);
  const value = BigInt(whole || '0') * SCALE + BigInt(frac || '0');
  return neg ? -value : value;
};

/** Convert a base-unit bigint to a human number for display/computation. */
export const fromBaseUnits = (units: bigint | number | string): number => {
  const v = BigInt(units);
  const sign = v < 0n ? -1 : 1;
  const abs = v < 0n ? -v : v;
  const whole = abs / SCALE;
  const frac = abs % SCALE;
  return sign * (Number(whole) + Number(frac) / Number(SCALE));
};

/** Format a base-unit amount as a `$1,234.56`-style USD string. */
export const formatUsd = (units: bigint | number | string, maxFrac = 2): string =>
  fromBaseUnits(units).toLocaleString(undefined, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: maxFrac,
  });

/** Format a base-unit amount as a plain token quantity, e.g. `12.4200`. */
export const formatAmount = (units: bigint | number | string, frac = 4): string =>
  fromBaseUnits(units).toLocaleString(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits: frac,
  });

/** Build an i128 ScVal from a base-unit bigint. */
export const i128 = (v: bigint): xdr.ScVal => nativeToScVal(v, { type: 'i128' });

/** Build a u64 ScVal. */
export const u64 = (v: bigint | number): xdr.ScVal => nativeToScVal(BigInt(v), { type: 'u64' });

/** Build a u32 ScVal. */
export const u32 = (v: number): xdr.ScVal => nativeToScVal(v, { type: 'u32' });

/** Build an address ScVal from a G… or C… string. */
export const addr = (a: string): xdr.ScVal => new Address(a).toScVal();

/**
 * Simulate a contract method and decode its return value to a native JS value.
 * Used for all read-only views (position_value, solvency, balance, …). Throws a
 * readable error if the simulation fails.
 */
export const readContract = async <T = unknown>(
  contractId: string,
  method: string,
  args: xdr.ScVal[] = [],
  /** Any funded account works as the simulation source; reads don't need the user. */
  source = 'GBNK7ZOQIZL3HM2LPY7WWJJL3C5YCOEUIJAF4UBSPIEWCEIC2HFSBVVI',
): Promise<T> => {
  // Identical reads already in flight share one request. A dashboard refresh asks for
  // `exchange_rate` four times, `getPortfolio` twice and the PT balance three times; each copy
  // spent rate-limit budget on the same answer. Only in-flight promises are shared, never settled
  // results, so nothing here can serve a value older than the request that asked for it.
  const key = `${NETWORK.passphrase}|${source}|${contractId}|${method}|${args.map((a) => a.toXDR('base64')).join(',')}`;
  const pending = inflightReads.get(key);
  if (pending) return pending as Promise<T>;
  const p = simulateRead<T>(contractId, method, args, source).finally(() => inflightReads.delete(key));
  inflightReads.set(key, p);
  return p;
};

const inflightReads = new Map<string, Promise<unknown>>();

const simulateRead = async <T>(
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  source: string,
): Promise<T> => {
  const contract = new Contract(contractId);
  const account = new Account(source, '0');
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK.passphrase,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new ContractReadError(method, sim.error);
  }
  const retval = sim.result?.retval;
  if (!retval) return undefined as T;
  return scValToNative(retval) as T;
};

export type WriteResult = {
  hash: string;
};

/**
 * Invoke a state-changing contract method: build → simulate (to attach footprint &
 * auth) → sign with the connected wallet → submit → poll until applied. Returns the
 * tx hash.
 *
 * `walletAddress` is the connected account; it both sources the tx and signs it. The
 * Soroban auth entries required by `user.require_auth()` are produced during
 * simulation and signed as part of the envelope by the wallet.
 */
/**
 * **Simulate a value-moving entry point and return what it would actually pay.**
 *
 * The `quote_*` views cannot synchronize SR — they are views, and a view cannot write. So they
 * price on SR's stored high-water rate, which lags whenever nothing has synced since the last
 * mutation. The real entry points *do* synchronize (`FINAL_CHECK.md` V2-01), which means a quote
 * can OVERSTATE a sale: size `min_out` from it and the trade reverts on its own slippage bound.
 *
 * Simulating the real function instead runs the same synchronized code path the submission will,
 * so the number it returns is the number that executes. Nothing is signed and nothing is sent —
 * `simulateTransaction` only evaluates.
 *
 * Returns `null` when the simulation cannot run (insufficient balance, a route the pool cannot
 * fill, an older deployment); callers fall back to the view rather than blocking the trade.
 */
export const simulateCall = async (
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  /** The real user — the amounts and balances the trade depends on are theirs. */
  invoker: string,
): Promise<bigint | null> => {
  try {
    const contract = new Contract(contractId);
    // The sequence number is irrelevant to simulation; the RPC never checks it.
    const tx = new TransactionBuilder(new Account(invoker, '0'), {
      fee: BASE_FEE,
      networkPassphrase: NETWORK.passphrase,
    })
      .addOperation(contract.call(method, ...args))
      .setTimeout(30)
      .build();

    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) return null;
    const retval = sim.result?.retval;
    if (!retval) return null;
    const native = scValToNative(retval);
    return typeof native === 'bigint' ? native : BigInt(String(native));
  } catch {
    return null;
  }
};

/**
 * The **inclusion fee** to bid, in stroops — what buys a slot in the ledger.
 *
 * A Soroban transaction's fee has two parts: the resource fee (computed by simulation, non-negotiable)
 * and the inclusion fee (a surge-priced auction). `assembleTransaction` fills in the first and leaves
 * the second at whatever the builder was given.
 *
 * That used to be `BASE_FEE` — **100 stroops**. Measured against live mainnet, the Soroban inclusion
 * fee over the last 50 ledgers ran `min 100, p50 200, p90 200, max 200`: every percentile above the
 * bid. Underbid transactions are simply not included; they sit until the transaction expires and the
 * app reports a timeout it cannot explain. That is the "deposit / liquidity / vault all time out on
 * mainnet, but other apps are fast" report — other apps bid the market rate.
 *
 * Testnet never showed it because there is nothing to outbid there.
 *
 * The floor is deliberately ~50x the observed market rate. At 0.001 XLM it is roughly 6% on top of a
 * typical resource fee, which is nothing next to a failed deposit, and Stellar's surge pricing
 * charges the clearing rate rather than the full bid.
 */
const INCLUSION_FEE_FLOOR = 10_000n;
/** Ceiling, so a bad stats response can never turn into a wildly overpriced transaction. */
const INCLUSION_FEE_CAP = 200_000n;

let feeCache: { at: number; fee: string } | null = null;

const inclusionFee = async (): Promise<string> => {
  if (feeCache && Date.now() - feeCache.at < 30_000) return feeCache.fee;
  let bid = INCLUSION_FEE_FLOOR;
  try {
    const stats = await failoverWrite((srv) => srv.getFeeStats());
    const p90 = BigInt(stats.sorobanInclusionFee?.p90 ?? '0');
    const surge = p90 * 5n;
    if (surge > bid) bid = surge;
  } catch {
    // Fee stats are an optimisation, not a dependency — the floor already clears the market.
  }
  if (bid > INCLUSION_FEE_CAP) bid = INCLUSION_FEE_CAP;
  const fee = bid.toString();
  feeCache = { at: Date.now(), fee };
  return fee;
};

/**
 * The account sequence each address last built a transaction on.
 *
 * Multi-step flows (`buildMintSteps`, `buildAddLiquiditySteps`) submit two transactions back to
 * back. Step 2 must not build until the ledger reflects step 1, or it reuses the same sequence and
 * is rejected — which is precisely the "first attempt fails, retrying works" report from the Deposit
 * and Liquidity pages, the only two panels that run more than one transaction.
 */
const lastUsedSeq = new Map<string, bigint>();

/**
 * Load the account, waiting until its sequence has actually moved past the last one we consumed.
 *
 * Confirming a transaction is not the same as the account reflecting it: `getTransaction` and
 * `getAccount` can be answered by different nodes behind one URL, and even a single node updates
 * its indexes a moment apart. Polling here is far better than letting the user sign a transaction
 * that is already invalid.
 */
const freshAccount = async (address: string): Promise<Account> => {
  const prev = lastUsedSeq.get(address);
  let acc = await failoverWrite((srv) => srv.getAccount(address));
  if (prev == null) return acc;
  // `prev` is the sequence number the last transaction USED (`build()` bumps the account to it),
  // and an account that applied it reports exactly that number. So wait while it is below,
  // not "at or below": the old `<=` waited the full 6 s before every second step.
  for (let i = 0; i < 12 && BigInt(acc.sequenceNumber()) < prev; i++) {
    await sleep(500);
    acc = await failoverWrite((srv) => srv.getAccount(address));
  }
  return acc;
};

export const writeContract = async (
  walletAddress: string,
  contractId: string,
  method: string,
  args: xdr.ScVal[] = [],
  formatSimulationError?: (raw: string, method: string) => string,
  /**
   * Called with the transaction hash after the wallet signs and BEFORE it is sent. For flows that
   * must never lose the hash of a transaction that may land (a CCTP burn can only be found by it).
   */
  onSigned?: (hash: string) => void,
  /**
   * `ignoreSeriesChange`: do not refuse when the UI's selected series changes during the wallet
   * prompt. Only for callers that name every contract explicitly and do not depend on the
   * selection (cross-chain journeys acting on their stored ids). Default: refuse, as before.
   */
  options?: { ignoreSeriesChange?: boolean },
): Promise<WriteResult> => {
  const selectedSeries = getActiveSeriesRevision();
  const contract = new Contract(contractId);
  const fee = await inclusionFee();

  // Build on a fresh account, then simulate to obtain the Soroban resource footprint + required
  // auth. If an RPC asks for expired (archived) contract data to be restored first, restore it in
  // its own wallet-signed transaction and build + simulate again. See `restore.ts`.
  const { tx: built, sim } = await simulateWithRestore({
    build: async () => {
      const sourceAccount = await freshAccount(walletAddress);
      const tx = new TransactionBuilder(sourceAccount, {
        fee,
        networkPassphrase: NETWORK.passphrase,
      })
        .addOperation(contract.call(method, ...args))
        // 180s, not 60. This is the window the SIGNED transaction stays valid, and the clock starts
        // before the wallet prompt opens. A first-time user reading a Freighter dialog can easily
        // burn 60s, after which the transaction expires and the submission fails for a reason that
        // looks nothing like "you took too long".
        .setTimeout(180)
        .build();
      // Remember the sequence this flow consumed, so the NEXT write waits for the ledger to
      // reflect it rather than racing ahead on a stale read. See `freshAccount`.
      lastUsedSeq.set(walletAddress, BigInt(sourceAccount.sequenceNumber()));
      return tx;
    },
    simulate: (tx) => failoverWrite((srv) => srv.simulateTransaction(tx)),
    restore: async (preamble) => {
      emitArchivedState({ kind: 'restore-start' });
      try {
        const hash = await restoreArchivedState({
          server: writeRestoreRpc,
          preamble,
          address: walletAddress,
          inclusionFee: fee,
          networkPassphrase: NETWORK.passphrase,
          sign: signWithWallet,
        });
        emitArchivedState({ kind: 'restore-done', hash });
        return hash;
      } catch (err) {
        emitArchivedState({ kind: 'restore-failed', message: err instanceof Error ? err.message : String(err) });
        throw err;
      }
    },
  });
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error((formatSimulationError ?? parseContractError)(sim.error, method));
  }
  // Protocol 23+: the transaction restores archived entries itself; the fee includes that.
  const autoRestored = autoRestoredEntryCount(sim);
  if (autoRestored > 0) emitArchivedState({ kind: 'auto', entries: autoRestored });
  const prepared = rpc.assembleTransaction(built, sim).build();

  const { signedTxXdr, error } = await signWithWallet(prepared.toXDR(), {
    networkPassphrase: NETWORK.passphrase,
    address: walletAddress,
  });
  if (error) {
    throw new Error(error.message || 'Transaction was rejected in the wallet.');
  }

  if (!options?.ignoreSeriesChange && getActiveSeriesRevision() !== selectedSeries) throw new Error('Series changed while signing. Review the selected series and try again.');
  const signed = TransactionBuilder.fromXDR(signedTxXdr, NETWORK.passphrase);
  const requestedHash = prepared.hash();
  const signedHash = signed.hash();
  if (signedHash.length !== requestedHash.length || signedHash.some((byte, index) => byte !== requestedHash[index])) {
    throw new Error('Wallet changed the requested transaction. Review and try again.');
  }
  onSigned?.(signedHash.toString('hex'));
  const sent = await failoverWrite((srv) => srv.sendTransaction(signed));
  if (sent.status === 'ERROR') {
    throw new Error(`Submission failed: ${JSON.stringify(sent.errorResult)}`);
  }

  // Poll until the network applies (or rejects) the transaction.
  //
  // `getTransaction` can transiently throw (a 404 while the tx is still being
  // ingested) right after submission. If we let that propagate, the whole
  // tx lifecycle aborts *after* the user already signed — the success toast
  // never fires and the button stays stuck in its busy/spinner state ("nothing
  // happens"). So we swallow per-poll errors and keep polling; only a definitive
  // FAILED status or a real timeout ends the loop.
  const hash = sent.hash;
  for (let i = 0; i < 30; i++) {
    try {
      const result = await failoverWrite((srv) => srv.getTransaction(hash));
      if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return { hash };
      }
      if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new Error(`Transaction failed on-chain. See ${hash}`);
      }
      // NOT_FOUND → not yet ingested; fall through and retry.
    } catch (err) {
      // A definitive on-chain failure should surface; a transient lookup error
      // (not-yet-ingested) should not — keep polling in that case.
      if (err instanceof Error && err.message.startsWith('Transaction failed on-chain')) {
        throw err;
      }
    }
    await sleep(1000);
  }
  throw new Error(`Timed out waiting for ${hash} to confirm. Check the explorer for hash ${hash}.`);
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Map raw simulation errors to friendlier messages for the most common cases. */
const parseContractError = (raw: string, method: string): string => {
  const text = raw || '';
  const lower = text.toLowerCase();

  if (text.includes('NotMatured')) {
    return 'PT can only be redeemed after maturity. Use “Combine & Redeem” to exit early.';
  }
  // Missing PT/YT trustline: minting a SAC to an account with no trustline panics
  // with the token contract's error #13 ("balance entry / trustline missing"). This
  // is the most common first-deposit failure, so map it to an actionable message.
  if (
    lower.includes('trustline') ||
    lower.includes('no trust') ||
    lower.includes('not authorized') ||
    /Error\(Contract, #1[13]\)/.test(text)
  ) {
    return 'Your wallet needs a PT trustline first. Click “Enable PT”, approve it, then deposit. (YT needs no trustline — it is a contract, not a classic asset.)';
  }
  // Underlying balance too low for the requested amount (SAC error #10).
  if (lower.includes('insufficient') || lower.includes('balance') || /Error\(Contract, #10\)/.test(text)) {
    return 'Insufficient USDC balance for this deposit.';
  }
  if (lower.includes('paused')) {
    return 'The protocol is currently paused.';
  }
  return `${method} simulation failed: ${text.slice(0, 200)}`;
};
