// Copy of frontend/src/lib/restore.ts (this app is a separate package). Keep the two in step.
/**
 * Expired (archived) Soroban state, handled before a user transaction is signed.
 *
 * Persistent contract data that nobody renews is archived when its TTL runs out. A transaction
 * that touches archived data cannot run until the data is restored. Two cases exist:
 *
 * 1. **Automatic restore (protocol 23 and later; testnet and mainnet are on 30).** The RPC
 *    simulation succeeds and marks the archived entries in the transaction's own Soroban data
 *    (`SorobanTransactionData.ext.v1.archivedSorobanEntries`). `assembleTransaction` keeps that
 *    marking, so the user's single transaction restores the entries and then runs. Nothing extra
 *    to send, but the resource fee includes the restore, which can be several XLM when contract
 *    code is involved. {@link autoRestoredEntryCount} reports it so the UI can say why the fee
 *    is high.
 *
 * 2. **Restore preamble (older RPC software).** The simulation succeeds but carries a
 *    `restorePreamble`. The data must be restored by a separate `RestoreFootprint` transaction
 *    first; then the original call is simulated again. {@link restoreArchivedState} does that:
 *    it builds the restore from the preamble, simulates and assembles it, has the same wallet
 *    sign it, submits it and waits for it. Callers then rebuild their transaction on the fresh
 *    sequence number and simulate again.
 *
 * Verified against testnet on 2026-12-11 (`scripts/test-restore.mjs --live`): case 1 restored an
 * archived contract instance and its code inside one ordinary call; case 2's restore transaction
 * brought back an archived instance on its own.
 */
import {
  Account,
  Operation,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  rpc,
} from '@stellar/stellar-sdk';

export type RestoreSigner = (
  xdr: string,
  options: { networkPassphrase: string; address: string },
) => Promise<{ signedTxXdr: string; error?: { message?: string } | null }>;

/** The RPC calls the restore needs. Any `rpc.Server` or the app's failover client fits. */
export type RestoreRpc = {
  getAccount(address: string): Promise<Account>;
  simulateTransaction(tx: Transaction): Promise<rpc.Api.SimulateTransactionResponse>;
  sendTransaction(tx: Transaction): Promise<rpc.Api.SendTransactionResponse>;
  getTransaction(hash: string): Promise<rpc.Api.GetTransactionResponse>;
};

export type RestorePreamble = { minResourceFee: string; transactionData: SorobanDataBuilder };

/** The simulation asks for a separate restore transaction before the call can run. */
export const needsRestoreFirst = (
  sim: rpc.Api.SimulateTransactionResponse,
): sim is rpc.Api.SimulateTransactionRestoreResponse => rpc.Api.isSimulationRestore(sim);

/**
 * How many archived entries the simulated transaction restores by itself (protocol 23+), or 0.
 * A positive count means the fee includes a restore; it is not an error.
 */
export const autoRestoredEntryCount = (sim: rpc.Api.SimulateTransactionResponse): number => {
  if (!rpc.Api.isSimulationSuccess(sim)) return 0;
  try {
    const ext = sim.transactionData.build().ext();
    return ext.switch() === 1 ? ext.resourceExt().archivedSorobanEntries().length : 0;
  } catch {
    return 0;
  }
};

/** Message for a failed or rejected restore. The user's own transaction was not sent. */
export class RestoreFailedError extends Error {
  readonly hash?: string;
  constructor(message: string, hash?: string) {
    super(message);
    this.name = 'RestoreFailedError';
    this.hash = hash;
  }
}

/** Build the unsigned `RestoreFootprint` transaction a preamble describes. */
export const buildRestoreTransaction = (
  account: Account,
  preamble: RestorePreamble,
  inclusionFee: string,
  networkPassphrase: string,
  timeoutSeconds = 180,
): Transaction => {
  // `build()` adds the Soroban resource fee to `fee`; make sure it is at least the preamble's.
  const data = new SorobanDataBuilder(preamble.transactionData.build().toXDR());
  const declared = BigInt(data.build().resourceFee().toString());
  const required = BigInt(preamble.minResourceFee);
  if (declared < required) data.setResourceFee(required);
  return new TransactionBuilder(account, { fee: inclusionFee, networkPassphrase })
    .setSorobanData(data.build())
    .addOperation(Operation.restoreFootprint({}))
    .setTimeout(timeoutSeconds)
    .build();
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait (briefly) until `address`'s account reports `sequence`, so the caller's next transaction
 * is built on the number after the restore's rather than reusing it. An RPC node can confirm a
 * transaction a moment before its account read reflects it.
 */
const waitForSequence = async (server: RestoreRpc, address: string, sequence: bigint, intervalMs: number) => {
  for (let i = 0; i < 12; i += 1) {
    try {
      if (BigInt((await server.getAccount(address)).sequenceNumber()) >= sequence) return;
    } catch {
      // A failed read is not an answer; try again.
    }
    await sleep(Math.min(intervalMs, 500));
  }
};

/**
 * Restore the archived state a simulation reported, as its own transaction, signed by `address`.
 * Resolves with the restore's hash once it is applied; throws {@link RestoreFailedError} if it is
 * refused, fails or does not confirm in time. The caller must then rebuild its own transaction
 * (the account's sequence number moved) and simulate it again.
 */
export const restoreArchivedState = async ({
  server,
  preamble,
  address,
  inclusionFee,
  networkPassphrase,
  sign,
  onRestoreSubmitted,
  pollIntervalMs = 1_000,
  maxPolls = 60,
}: {
  server: RestoreRpc;
  preamble: RestorePreamble;
  address: string;
  inclusionFee: string;
  networkPassphrase: string;
  sign: RestoreSigner;
  /** The restore's hash, after signing and before it is sent. */
  onRestoreSubmitted?: (hash: string) => void;
  pollIntervalMs?: number;
  maxPolls?: number;
}): Promise<string> => {
  const account = await server.getAccount(address);
  const draft = buildRestoreTransaction(account, preamble, inclusionFee, networkPassphrase);
  // Simulate the restore itself, as the SDK does, so its resources and fee are the network's.
  const sim = await server.simulateTransaction(draft);
  if (rpc.Api.isSimulationError(sim)) {
    throw new RestoreFailedError(`Could not prepare the restore of expired contract data: ${sim.error.slice(0, 200)}`);
  }
  const prepared = rpc.assembleTransaction(draft, sim).build();

  const { signedTxXdr, error } = await sign(prepared.toXDR(), { networkPassphrase, address });
  if (error || !signedTxXdr) {
    throw new RestoreFailedError(error?.message || 'The restore of expired contract data was rejected in the wallet.');
  }
  const signed = TransactionBuilder.fromXDR(signedTxXdr, networkPassphrase) as Transaction;
  if (!signed.hash().equals(prepared.hash())) {
    throw new RestoreFailedError('Wallet changed the restore transaction. Review and try again.');
  }
  const hash = signed.hash().toString('hex');
  onRestoreSubmitted?.(hash);

  let sent: rpc.Api.SendTransactionResponse;
  try {
    sent = await server.sendTransaction(signed);
  } catch {
    throw new RestoreFailedError(`The restore (${hash}) may or may not have been sent. Check it, then try again.`, hash);
  }
  if (sent.status !== 'PENDING' && sent.status !== 'DUPLICATE') {
    throw new RestoreFailedError(`The network refused the restore transaction (${sent.status}).`, hash);
  }
  for (let i = 0; i < maxPolls; i += 1) {
    try {
      const result = await server.getTransaction(hash);
      if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        await waitForSequence(server, address, BigInt(prepared.sequence), pollIntervalMs);
        return hash;
      }
      if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new RestoreFailedError(`The restore of expired contract data failed on-chain (${hash}).`, hash);
      }
    } catch (err) {
      if (err instanceof RestoreFailedError) throw err;
      // Not ingested yet, or a throttled lookup: keep polling.
    }
    await sleep(pollIntervalMs);
  }
  throw new RestoreFailedError(`The restore (${hash}) did not confirm in time. Check it, then try again.`, hash);
};

/**
 * Simulate `build()`'s transaction; if the RPC asks for a separate restore first, run it and
 * simulate a freshly built transaction again. Returns the final transaction and its simulation.
 * At most `maxRestores` restores run, so a misbehaving RPC cannot loop the wallet.
 */
export const simulateWithRestore = async <T extends Transaction>({
  build,
  simulate,
  restore,
  maxRestores = 1,
}: {
  /** Builds the transaction from a freshly loaded account. Called again after a restore. */
  build: () => Promise<T>;
  simulate: (tx: T) => Promise<rpc.Api.SimulateTransactionResponse>;
  restore: (preamble: RestorePreamble) => Promise<string>;
  maxRestores?: number;
}): Promise<{ tx: T; sim: rpc.Api.SimulateTransactionResponse; restoreHashes: string[] }> => {
  const restoreHashes: string[] = [];
  for (;;) {
    const tx = await build();
    const sim = await simulate(tx);
    if (!needsRestoreFirst(sim)) return { tx, sim, restoreHashes };
    if (restoreHashes.length >= maxRestores) {
      throw new RestoreFailedError('Expired contract data is still archived after a restore. Try again shortly.');
    }
    restoreHashes.push(await restore(sim.restorePreamble));
  }
};

/** What the UI is told about archived state, so a higher fee or an extra wallet prompt is explained. */
export type ArchivedStateEvent =
  /** The transaction about to be signed restores `entries` archived entries itself (fee includes it). */
  | { kind: 'auto'; entries: number }
  /** A separate restore transaction is about to be signed; the original call follows. */
  | { kind: 'restore-start' }
  | { kind: 'restore-done'; hash: string }
  | { kind: 'restore-failed'; message: string };

const listeners = new Set<(event: ArchivedStateEvent) => void>();

/** Subscribe to {@link ArchivedStateEvent}s. Returns the unsubscribe function. */
export const onArchivedState = (listener: (event: ArchivedStateEvent) => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const emitArchivedState = (event: ArchivedStateEvent): void => {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // A UI listener must never break a transaction flow.
    }
  }
};
