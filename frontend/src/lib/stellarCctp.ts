import { xdr } from '@stellar/stellar-sdk';
import { decodeFunctionResult, encodeFunctionData, getAddress, isAddress, keccak256, pad, parseAbi } from 'viem';

import {
  TxPendingError,
  addFeeBuffer,
  assertCctpEnabled,
  calculateProtocolFee,
  hexToBytes,
  sendEvmTransaction,
  type CctpConfig,
  type Eip1193Provider,
  type Hex,
} from './cctp';
import { addr, i128, readContract, server, u32, writeContract } from './soroban';
import { cctpUsdcContract } from './bridgeJourney';
import type { NetworkKey } from './series';

/**
 * **Circle CCTP V2 with Stellar as the SOURCE**: burn USDC on Stellar, mint it on an EVM chain.
 *
 * Every constant here was checked, not assumed (2026-11-24):
 *  - `deposit_for_burn(caller, amount, destination_domain, mint_recipient: BytesN<32>, burn_token,
 *    destination_caller: BytesN<32>, max_fee, min_finality_threshold)` read from the live
 *    TokenMessengerMinter interface on BOTH networks (identical);
 *  - its burn token is Circle's USDC: on mainnet the same contract the vaults pay out
 *    (`CCW67…`), on testnet Circle's test USDC (`CBIELT…`);
 *  - amounts are 7-decimal; the CCTP message is 6-decimal, so only multiples of 10 burn and "anything
 *    in the seventh decimal place stays in the user's account" (Circle, CCTP on Stellar);
 *  - Circle's fee from Stellar is 0 bps to every supported chain on both networks, and the
 *    contract's own minimum fee is 0 — read live at run time anyway;
 *  - `MessageTransmitterV2` answers at Circle's documented addresses on all six mainnet EVM chains
 *    and the Sepolia testnets, with the right `localDomain` each, and exposes `usedNonces`.
 */

export const STELLAR_DOMAIN = 27;

export const STELLAR_TOKEN_MESSENGER: Record<NetworkKey, string> = {
  mainnet: 'CAE2G5Z77UP7GYPYGFOWFGW7C7J6I4YP2AFGSADRKQY62SYUFLPNFTXL',
  testnet: 'CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP',
};

/** `MessageTransmitterV2` — one address on every mainnet EVM chain, another on every testnet. */
export const EVM_MESSAGE_TRANSMITTER: Record<NetworkKey, Hex> = {
  mainnet: '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64',
  testnet: '0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275',
};

/** Fast transfer (Circle attests before full finality). The fee from Stellar is 0 either way. */
export const FAST_FINALITY = 1000;

const MT_ABI = parseAbi([
  'function receiveMessage(bytes message, bytes attestation) returns (bool)',
  'function usedNonces(bytes32 nonce) view returns (uint256)',
]);

/** Only whole 6-decimal CCTP units can burn; the 7th decimal stays in the wallet. */
export const burnableUnits = (units7: bigint): bigint => (units7 > 0n ? units7 - (units7 % 10n) : 0n);

/** An EVM address as CCTP's 32-byte `mint_recipient`: left-padded with zeros. */
export const evmMintRecipient = (address: string): Hex => {
  if (!isAddress(address)) throw new Error('That is not a valid EVM address.');
  return pad(getAddress(address).toLowerCase() as Hex, { size: 32 });
};

const bytes32 = (hex: Hex): xdr.ScVal => {
  const b = hexToBytes(hex);
  if (b.length !== 32) throw new Error('Expected 32 bytes.');
  return xdr.ScVal.scvBytes(b as unknown as Buffer);
};
const ZERO32 = `0x${'00'.repeat(32)}` as Hex;

/** Circle's fee from Stellar to `destDomain`, in bps (a decimal string). */
export const fetchStellarSourceFeeBps = async (
  config: CctpConfig,
  destDomain: number,
  finalityThreshold: number = FAST_FINALITY,
): Promise<string> => {
  assertCctpEnabled(config);
  const base = config.iris.replace(/\/v2\/messages\/?$/, '');
  const res = await fetch(`${base}/v2/burn/USDC/fees/${STELLAR_DOMAIN}/${destDomain}`);
  if (!res.ok) throw new Error(`Circle fee service returned ${res.status}.`);
  const fees = (await res.json()) as Array<{ finalityThreshold: number; minimumFee: number | string }>;
  const match = fees.find((f) => f.finalityThreshold === finalityThreshold);
  if (!match) throw new Error('Circle did not return a fee for this route.');
  const bps = String(match.minimumFee);
  if (!/^\d+(\.\d+)?$/.test(bps)) throw new Error('Circle returned an invalid fee rate.');
  return bps;
};

/** The fee on `units7` at `bps`, and the buffered maximum the burn may pay (both 7-decimal). */
export const stellarBurnFee = (units7: bigint, bps: string) => {
  const fee = calculateProtocolFee(units7, bps);
  return { fee, maxFee: addFeeBuffer(fee) };
};

const toBig = (v: unknown): bigint => {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(Math.trunc(v));
  if (typeof v === 'string' && /^-?\d+$/.test(v)) return BigInt(v);
  throw new Error('Unexpected contract value.');
};

/** The most USDC one burn may move (7-decimal), or null when the contract does not say. */
export const maxBurnPerMessage = async (network: NetworkKey): Promise<bigint | null> => {
  try {
    const v = toBig(await readContract(STELLAR_TOKEN_MESSENGER[network], 'get_max_burn_amount_per_message', [addr(cctpUsdcContract(network))]));
    return v > 0n ? v : null;
  } catch {
    return null;
  }
};

/** How much of the owner's Circle USDC the TokenMessengerMinter may currently pull. */
export const burnAllowance = async (owner: string, network: NetworkKey): Promise<bigint> =>
  toBig(await readContract(cctpUsdcContract(network), 'allowance', [addr(owner), addr(STELLAR_TOKEN_MESSENGER[network])]));

/** Let the TokenMessengerMinter take exactly `amount` for the burn (Circle's own flow approves first). */
export const approveBurn = async (owner: string, amount: bigint, network: NetworkKey): Promise<string> => {
  const latest = await server.getLatestLedger();
  // ~5.8 days of ledgers: ample for the burn that follows, far below the allowance TTL cap.
  return (await writeContract(owner, cctpUsdcContract(network), 'approve', [
    addr(owner),
    addr(STELLAR_TOKEN_MESSENGER[network]),
    i128(amount),
    u32(latest.sequence + 100_000),
  ])).hash;
};

/**
 * Burn `amount` (7-decimal, a multiple of 10) of the owner's Circle USDC for `recipient` on the EVM
 * chain with CCTP domain `destDomain`. `onSigned` receives the hash BEFORE it is sent: Circle can
 * only find a burn by that hash, so it must never be lost to a closed tab.
 */
export const burnOnStellar = async ({
  owner,
  amount,
  destDomain,
  recipient,
  maxFee,
  network,
  onSigned,
}: {
  owner: string;
  amount: bigint;
  destDomain: number;
  recipient: string;
  maxFee: bigint;
  network: NetworkKey;
  onSigned: (hash: string) => void;
}): Promise<string> => {
  if (amount <= 0n || amount % 10n !== 0n) throw new Error('The burn amount must be a positive multiple of 10 units.');
  return (await writeContract(
    owner,
    STELLAR_TOKEN_MESSENGER[network],
    'deposit_for_burn',
    [
      addr(owner),
      i128(amount),
      u32(destDomain),
      bytes32(evmMintRecipient(recipient)),
      addr(cctpUsdcContract(network)),
      // Anyone may submit the destination mint; the USDC can only ever go to `recipient`.
      bytes32(ZERO32),
      i128(maxFee),
      u32(FAST_FINALITY),
    ],
    undefined,
    onSigned,
  )).hash;
};

/** A Stellar transaction's outcome, without throwing on "not found". */
export const stellarTxStatus = async (hash: string): Promise<'SUCCESS' | 'FAILED' | 'NOT_FOUND'> => {
  const r = await server.getTransaction(hash);
  return r.status === 'SUCCESS' ? 'SUCCESS' : r.status === 'FAILED' ? 'FAILED' : 'NOT_FOUND';
};

/** One look at Circle's attestation for a Stellar burn; null while it is not ready yet. */
export const fetchStellarAttestation = async (
  config: CctpConfig,
  burnHash: string,
): Promise<{ message: Hex; attestation: Hex } | null> => {
  assertCctpEnabled(config);
  const res = await fetch(`${config.iris}/${STELLAR_DOMAIN}?transactionHash=${burnHash}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Circle's attestation service returned ${res.status}.`);
  const data = (await res.json()) as { messages?: Array<{ status: string; message: Hex; attestation: Hex }> };
  const m = data.messages?.[0];
  return m && m.status === 'complete' && m.attestation && m.attestation !== '0x' ? { message: m.message, attestation: m.attestation } : null;
};

export type DecodedBurn = {
  sourceDomain: number;
  destinationDomain: number;
  nonce: Hex;
  destinationCaller: Hex;
  mintRecipient: Hex;
  /** 6-decimal. */
  amount: bigint;
  /** 6-decimal. */
  feeExecuted: bigint;
};

/**
 * Decode a CCTP V2 message: the 148-byte header (version, source, destination, nonce, sender,
 * recipient, destinationCaller, minFinality, finalityExecuted) and the BurnMessageV2 body (version,
 * burnToken, mintRecipient, amount, messageSender, maxFee, feeExecuted, expirationBlock, hook).
 * Circle's API nulls address fields for Stellar messages, so the raw bytes are the source of truth.
 */
export const decodeBurnMessage = (message: Hex): DecodedBurn => {
  const b = hexToBytes(message);
  if (b.length < 148 + 228) throw new Error('The attested message is too short.');
  const u32At = (o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  const hexAt = (o: number, n: number) => `0x${Array.from(b.slice(o, o + n), (x) => x.toString(16).padStart(2, '0')).join('')}` as Hex;
  const body = 148;
  return {
    sourceDomain: u32At(4),
    destinationDomain: u32At(8),
    nonce: hexAt(12, 32),
    destinationCaller: hexAt(108, 32),
    mintRecipient: hexAt(body + 36, 32),
    amount: BigInt(hexAt(body + 68, 32)),
    feeExecuted: BigInt(hexAt(body + 164, 32)),
  };
};

const ethCall = async (rpcUrl: string, to: Hex, data: Hex, from?: Hex): Promise<{ result?: Hex; error?: string }> => {
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data, ...(from ? { from } : {}) }, 'latest'] }),
  });
  const json = (await res.json()) as { result?: Hex; error?: { message?: string } };
  return json.error ? { error: json.error.message ?? 'eth_call failed' } : { result: json.result };
};

/** Has this CCTP message already been received on the destination chain? (Never received twice.) */
export const evmNonceUsed = async (rpcUrl: string, network: NetworkKey, nonce: Hex): Promise<boolean> => {
  const r = await ethCall(rpcUrl, EVM_MESSAGE_TRANSMITTER[network], encodeFunctionData({ abi: MT_ABI, functionName: 'usedNonces', args: [nonce] }));
  if (r.error || !r.result) throw new Error(`Could not read the destination chain: ${r.error ?? 'no result'}`);
  return (decodeFunctionResult({ abi: MT_ABI, functionName: 'usedNonces', data: r.result }) as bigint) !== 0n;
};

const receiveCalldata = (message: Hex, attestation: Hex): Hex =>
  encodeFunctionData({ abi: MT_ABI, functionName: 'receiveMessage', args: [message, attestation] });

/** Dry-run the destination mint (no gas, no signature); returns an error message or null. */
export const simulateEvmReceive = async (
  rpcUrl: string,
  network: NetworkKey,
  message: Hex,
  attestation: Hex,
  from: Hex,
): Promise<string | null> => {
  const r = await ethCall(rpcUrl, EVM_MESSAGE_TRANSMITTER[network], receiveCalldata(message, attestation), from);
  return r.error ?? null;
};

/**
 * The destination mint was SENT (`hash`) but not seen confirmed in time. It may still confirm, so
 * a retry must not send a second one while it is pending: check again in a minute. (A second send
 * could never mint twice — `usedNonces` — but it would cost gas and confuse the record.)
 */
export class ReceivePendingError extends TxPendingError {
  constructor(hash: string) {
    super(hash, `The receive (${hash}) was sent and may still confirm. Check again in a minute; it will not be sent twice.`);
    this.name = 'ReceivePendingError';
  }
}

/** A sent receive that the chain no longer knows after this long may be sent again. */
const RECEIVE_DROP_AFTER_MS = 10 * 60_000;
const PENDING_RECEIVES_KEY = 'spield.cctp.pendingEvmReceives.v1';
const pendingMemory = new Map<string, { hash: string; at: number }>();

const readPendingReceives = (): Record<string, { hash: string; at: number }> => {
  try {
    if (typeof window === 'undefined') return {};
    const parsed = JSON.parse(window.localStorage.getItem(PENDING_RECEIVES_KEY) ?? '{}') as unknown;
    return parsed && typeof parsed === 'object' ? parsed as Record<string, { hash: string; at: number }> : {};
  } catch {
    return {};
  }
};

const writePendingReceive = (key: string, value: { hash: string; at: number } | null) => {
  if (value) pendingMemory.set(key, value);
  else pendingMemory.delete(key);
  try {
    if (typeof window === 'undefined') return;
    const all = readPendingReceives();
    if (value) all[key] = value;
    else delete all[key];
    window.localStorage.setItem(PENDING_RECEIVES_KEY, JSON.stringify(all));
  } catch {
    // Storage unavailable: the in-memory record still guards this tab.
  }
};

/**
 * Submit the destination mint from the user's EVM wallet. Returns the transaction hash.
 *
 * The hash is recorded (per message, in this browser) the moment the wallet returns it. A later
 * call for the same message first asks the chain about that hash: confirmed → returns it; still
 * known / unreadable / sent under 10 minutes ago → throws {@link ReceivePendingError} WITHOUT
 * sending; reverted or long gone → sends again. A confirmation not seen in time also throws
 * {@link ReceivePendingError} with the hash, instead of a generic failure.
 */
export const receiveOnEvm = async (
  provider: Eip1193Provider,
  from: string,
  network: NetworkKey,
  message: Hex,
  attestation: Hex,
): Promise<string> => {
  const key = `${network}:${keccak256(message)}`;
  const prior = pendingMemory.get(key) ?? readPendingReceives()[key];
  if (prior && typeof prior.hash === 'string') {
    const receipt = await (provider.request({ method: 'eth_getTransactionReceipt', params: [prior.hash] }) as Promise<{ status?: Hex } | null>)
      .catch(() => undefined);
    if (receipt === undefined) throw new ReceivePendingError(prior.hash);
    if (receipt && receipt.status !== '0x0') {
      writePendingReceive(key, null);
      return prior.hash;
    }
    if (!receipt) {
      const known = await provider.request({ method: 'eth_getTransactionByHash', params: [prior.hash] }).catch(() => undefined);
      if (known !== null || Date.now() - prior.at < RECEIVE_DROP_AFTER_MS) throw new ReceivePendingError(prior.hash);
    }
    // Reverted, or dropped long ago: nothing is pending, so a new receive may be sent.
    writePendingReceive(key, null);
  }
  try {
    const hash = await sendEvmTransaction(provider, from, EVM_MESSAGE_TRANSMITTER[network], receiveCalldata(message, attestation), {
      onSubmitted: (h) => writePendingReceive(key, { hash: h, at: Date.now() }),
    });
    writePendingReceive(key, null);
    return hash;
  } catch (error) {
    if (error instanceof TxPendingError) throw new ReceivePendingError(error.hash);
    // Reverted (or never sent): nothing is pending.
    writePendingReceive(key, null);
    throw error;
  }
};
