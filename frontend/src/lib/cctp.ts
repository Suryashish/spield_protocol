import { Account, Contract, Networks, StrKey, TransactionBuilder, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { decodeFunctionData, encodeFunctionData, formatUnits, parseUnits } from 'viem';

import { NETWORK_KEY, type NetworkKey } from './config';
import {
  RestoreFailedError,
  autoRestoredEntryCount,
  emitArchivedState,
  restoreArchivedState,
  simulateWithRestore,
} from './restore';

export type Hex = `0x${string}`;
export type TransferMode = 'standard' | 'fast';
export type CctpStep =
  | 'idle'
  | 'approving'
  | 'burning'
  | 'attesting'
  | 'forwarding'
  | 'complete'
  | 'error';
export type QuoteStatus = 'idle' | 'loading' | 'ready' | 'error';

export type Eip1193Provider = {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
};

type CctpSourceBase = {
  name: string;
  short: string;
  chainId: number;
  domain: number;
  fast: boolean;
  explorer: string;
  explorerSuffix?: string;
  rpcUrl: string;
  nativeSymbol: string;
  nativeDecimals: number;
};

export type EvmCctpSource = CctpSourceBase & { usdc: Hex; family?: 'evm' };
export type SolanaCctpSource = CctpSourceBase & {
  usdc: string;
  family: 'solana';
  genesisHash: string;
  /**
   * WebSocket endpoint for signature subscriptions (confirmations). Always set alongside
   * `rpcUrl`: from `VITE_CCTP_<NET>_SOLANA_WS`, else derived from the HTTP URL.
   */
  wsUrl: string;
};
export type CctpSource = EvmCctpSource | SolanaCctpSource;

export const isSolanaSource = (source: CctpSource): source is SolanaCctpSource =>
  source.family === 'solana';

export type CctpConfig = {
  environment: NetworkKey;
  sources: CctpSource[];
  messenger: Hex;
  forwarder: string;
  stellarRpc: string;
  stellarPassphrase: string;
  stellarNetwork: 'PUBLIC' | 'TESTNET';
  iris: string;
  /**
   * True when `VITE_CCTP_<NET>_STELLAR_RPC` names an explicit Stellar RPC for CCTP. Otherwise the
   * Stellar side (mint, fee stats, nonce reads) runs on the app's failover pool for the active
   * network (`src/lib/soroban.ts`), and `stellarRpc` is only that network's public default.
   */
  stellarRpcExplicit: boolean;
  /**
   * Non-null when the cross-chain configuration for this network failed validation (an override
   * that is not on the allowlist, a malformed URL). Cross-chain is then OFF for the network:
   * `sources` is empty and every burn / attestation / mint helper refuses with this message.
   */
  disabled: string | null;
};

export type SourceGasQuote = {
  status: QuoteStatus;
  approvalRequired: boolean;
  approvalCost: bigint | null;
  burnCost: bigint | null;
  nativeBalance: bigint | null;
  error?: string;
};

export type CircleAttestation = {
  status: string;
  message: Hex;
  attestation: Hex;
};

const rawEnv = (key: string): string => {
  const value = import.meta.env[key as keyof ImportMetaEnv] as string | undefined;
  return typeof value === 'string' ? value.trim() : '';
};

/** A network-scoped CCTP variable: `VITE_CCTP_MAINNET_<SUFFIX>` / `VITE_CCTP_TESTNET_<SUFFIX>`. */
const scopedEnv = (network: NetworkKey, suffix: string): string =>
  rawEnv(`VITE_CCTP_${network.toUpperCase()}_${suffix}`);

/** `https:` → `wss:`, `http:` → `ws:`; same host, port, path and query (API keys survive). */
export const deriveSolanaWsUrl = (httpUrl: string): string =>
  httpUrl.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');

/**
 * Solana's own public mainnet endpoint. It answers HTTP 403 to requests from a browser origin, so
 * it is never used (nor accepted as a configured value) for the mainnet source.
 */
const SOLANA_PUBLIC_MAINNET_RPC = /^https?:\/\/api\.mainnet-beta\.solana\.com\/?$/i;

const SOLANA_DEFAULT_RPC: Record<NetworkKey, string> = {
  mainnet: '',
  testnet: 'https://api.devnet.solana.com',
};

const isHttpUrl = (value: string, allowWs = false): boolean => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ||
      (allowWs && (url.protocol === 'wss:' || url.protocol === 'ws:'));
  } catch {
    return false;
  }
};

/** The Solana RPC for `network` (`''` when none is usable), and its WebSocket endpoint. */
const solanaEndpoints = (network: NetworkKey): { rpcUrl: string; wsUrl: string } => {
  const configured = scopedEnv(network, 'SOLANA_RPC');
  let rpcUrl = configured || SOLANA_DEFAULT_RPC[network];
  if (rpcUrl && (!isHttpUrl(rpcUrl) || (network === 'mainnet' && SOLANA_PUBLIC_MAINNET_RPC.test(rpcUrl)))) {
    console.warn(
      `VITE_CCTP_${network.toUpperCase()}_SOLANA_RPC is not usable from a browser (${rpcUrl}); the Solana source is off.`,
    );
    rpcUrl = '';
  }
  if (!rpcUrl) return { rpcUrl: '', wsUrl: '' };
  const ws = scopedEnv(network, 'SOLANA_WS');
  return { rpcUrl, wsUrl: ws && isHttpUrl(ws, true) ? ws : deriveSolanaWsUrl(rpcUrl) };
};

const SOLANA_ENDPOINTS: Record<NetworkKey, { rpcUrl: string; wsUrl: string }> = {
  mainnet: solanaEndpoints('mainnet'),
  testnet: solanaEndpoints('testnet'),
};

/**
 * Whether Solana is offered as a source on `network` (it is in `getCctpConfig(network).sources`):
 * only with a browser-usable RPC, and only while cross-chain is enabled for the network. Mainnet
 * needs `VITE_CCTP_MAINNET_SOLANA_RPC`; testnet defaults to Solana's public devnet RPC.
 */
export const solanaSourceEnabled = (network: NetworkKey): boolean =>
  SOLANA_ENDPOINTS[network].rpcUrl !== '' && !CCTP_CONFIGS[network].disabled;

const SOURCES: Record<NetworkKey, CctpSource[]> = {
  mainnet: [
    {
      name: 'Ethereum', short: 'ETH', chainId: 1, domain: 0,
      usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', fast: true,
      explorer: 'https://etherscan.io/tx/', rpcUrl: 'https://ethereum-rpc.publicnode.com',
      nativeSymbol: 'ETH', nativeDecimals: 18,
    },
    {
      name: 'Base', short: 'BASE', chainId: 8453, domain: 6,
      usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', fast: true,
      explorer: 'https://basescan.org/tx/', rpcUrl: 'https://mainnet.base.org',
      nativeSymbol: 'ETH', nativeDecimals: 18,
    },
    {
      name: 'Arbitrum', short: 'ARB', chainId: 42161, domain: 3,
      usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', fast: true,
      explorer: 'https://arbiscan.io/tx/', rpcUrl: 'https://arb1.arbitrum.io/rpc',
      nativeSymbol: 'ETH', nativeDecimals: 18,
    },
    {
      name: 'OP Mainnet', short: 'OP', chainId: 10, domain: 2,
      usdc: '0x0b2c639c533813f4aa9d7837caf62653d097ff85', fast: true,
      explorer: 'https://optimistic.etherscan.io/tx/', rpcUrl: 'https://mainnet.optimism.io',
      nativeSymbol: 'ETH', nativeDecimals: 18,
    },
    {
      name: 'Polygon', short: 'POL', chainId: 137, domain: 7,
      usdc: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', fast: false,
      explorer: 'https://polygonscan.com/tx/', rpcUrl: 'https://polygon.drpc.org',
      nativeSymbol: 'POL', nativeDecimals: 18,
    },
    {
      name: 'Avalanche', short: 'AVAX', chainId: 43114, domain: 1,
      usdc: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E', fast: false,
      explorer: 'https://snowtrace.io/tx/', rpcUrl: 'https://api.avax.network/ext/bc/C/rpc',
      nativeSymbol: 'AVAX', nativeDecimals: 18,
    },
    {
      name: 'Solana', short: 'SOL', chainId: 5_000_000, domain: 5,
      usdc: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', fast: true,
      family: 'solana', explorer: 'https://solscan.io/tx/',
      // No public default: Solana's public mainnet RPC answers 403 to browser-origin requests.
      rpcUrl: SOLANA_ENDPOINTS.mainnet.rpcUrl, wsUrl: SOLANA_ENDPOINTS.mainnet.wsUrl,
      genesisHash: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
      nativeSymbol: 'SOL', nativeDecimals: 9,
    },
  ],
  testnet: [
    {
      name: 'Ethereum Sepolia', short: 'ETH', chainId: 11155111, domain: 0,
      usdc: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', fast: true,
      explorer: 'https://sepolia.etherscan.io/tx/', rpcUrl: 'https://ethereum-sepolia-rpc.publicnode.com',
      nativeSymbol: 'ETH', nativeDecimals: 18,
    },
    {
      name: 'Avalanche Fuji', short: 'AVAX', chainId: 43113, domain: 1,
      usdc: '0x5425890298aed601595a70AB815c96711a31Bc65', fast: false,
      explorer: 'https://testnet.snowtrace.io/tx/', rpcUrl: 'https://api.avax-test.network/ext/bc/C/rpc',
      nativeSymbol: 'AVAX', nativeDecimals: 18,
    },
    {
      name: 'OP Sepolia', short: 'OP', chainId: 11155420, domain: 2,
      usdc: '0x5fd84259d66Cd46123540766Be93DFE6D43130D7', fast: true,
      explorer: 'https://sepolia-optimism.etherscan.io/tx/', rpcUrl: 'https://sepolia.optimism.io',
      nativeSymbol: 'ETH', nativeDecimals: 18,
    },
    {
      name: 'Arbitrum Sepolia', short: 'ARB', chainId: 421614, domain: 3,
      usdc: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d', fast: true,
      explorer: 'https://sepolia.arbiscan.io/tx/', rpcUrl: 'https://sepolia-rollup.arbitrum.io/rpc',
      nativeSymbol: 'ETH', nativeDecimals: 18,
    },
    {
      name: 'Base Sepolia', short: 'BASE', chainId: 84532, domain: 6,
      usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', fast: true,
      explorer: 'https://base-sepolia.blockscout.com/tx/', rpcUrl: 'https://sepolia.base.org',
      nativeSymbol: 'ETH', nativeDecimals: 18,
    },
    {
      name: 'Polygon Amoy', short: 'POL', chainId: 80002, domain: 7,
      usdc: '0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582', fast: false,
      explorer: 'https://amoy.polygonscan.com/tx/', rpcUrl: 'https://polygon-amoy.drpc.org',
      nativeSymbol: 'POL', nativeDecimals: 18,
    },
    {
      name: 'Unichain Sepolia', short: 'UNI', chainId: 1301, domain: 10,
      usdc: '0x31d0220469e10c4E71834a79b1f276d740d3768F', fast: true,
      explorer: 'https://unichain-sepolia.blockscout.com/tx/', rpcUrl: 'https://sepolia.unichain.org',
      nativeSymbol: 'ETH', nativeDecimals: 18,
    },
    {
      name: 'Linea Sepolia', short: 'LINEA', chainId: 59141, domain: 11,
      usdc: '0xFEce4462D57bD51A6A552365A011b95f0E16d9B7', fast: true,
      explorer: 'https://sepolia.lineascan.build/tx/', rpcUrl: 'https://rpc.sepolia.linea.build',
      nativeSymbol: 'ETH', nativeDecimals: 18,
    },
    {
      name: 'Arc Testnet', short: 'ARC', chainId: 5042002, domain: 26,
      usdc: '0x3600000000000000000000000000000000000000', fast: false,
      explorer: 'https://testnet.arcscan.app/tx/', rpcUrl: 'https://rpc.testnet.arc.network',
      nativeSymbol: 'USDC', nativeDecimals: 6,
    },
    {
      name: 'Solana Devnet', short: 'SOL', chainId: 5_000_001, domain: 5,
      usdc: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU', fast: true,
      family: 'solana', explorer: 'https://solscan.io/tx/', explorerSuffix: '?cluster=devnet',
      rpcUrl: SOLANA_ENDPOINTS.testnet.rpcUrl, wsUrl: SOLANA_ENDPOINTS.testnet.wsUrl,
      genesisHash: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
      nativeSymbol: 'SOL', nativeDecimals: 9,
    },
  ],
};

/**
 * The only values a build may use, per network. Overrides exist for operators, but a CCTP address
 * decides where users' USDC is burned to, so an override is honoured only when it names one of
 * these (Circle's published values, checked against the live contracts). Anything else turns
 * cross-chain OFF for that network instead of silently using an unverified address.
 */
const ALLOWED: Record<NetworkKey, { messenger: Hex[]; forwarder: string[]; irisHosts: string[] }> = {
  mainnet: {
    messenger: ['0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d'],
    forwarder: ['CBZL2IH7F6BIDAA3WBNXYKIXSATJGMSW7K5P5MJ6STX5RXN47TZJDF5T'],
    irisHosts: ['iris-api.circle.com'],
  },
  testnet: {
    messenger: ['0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA'],
    forwarder: ['CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ'],
    irisHosts: ['iris-api-sandbox.circle.com'],
  },
};

const DEFAULT_STELLAR_RPC: Record<NetworkKey, string> = {
  mainnet: 'https://mainnet.sorobanrpc.com',
  testnet: 'https://soroban-testnet.stellar.org',
};

/** CCTP is locked to the same build-time network as every other protocol module. */
export const DEFAULT_CCTP_ENVIRONMENT: NetworkKey = NETWORK_KEY;

/** Unscoped names from older builds. They are ignored: a value must say which network it is for. */
const LEGACY_UNSCOPED = ['MESSENGER', 'FORWARDER', 'IRIS_URL', 'STELLAR_RPC'];

/** `https://<allowed host>[/v2/messages]` → the canonical messages URL, else null. */
const canonicalIris = (value: string, hosts: string[]): string | null => {
  try {
    const url = new URL(value);
    const path = url.pathname.replace(/\/+$/, '');
    if (url.protocol !== 'https:' || !hosts.includes(url.hostname.toLowerCase())) return null;
    if (url.port || url.search || url.hash || (path !== '' && path !== '/v2/messages')) return null;
    return `https://${url.hostname.toLowerCase()}/v2/messages`;
  } catch {
    return null;
  }
};

const buildConfig = (network: NetworkKey): CctpConfig => {
  const allowed = ALLOWED[network];
  const problems: string[] = [];
  const label = `VITE_CCTP_${network.toUpperCase()}`;

  const messengerRaw = scopedEnv(network, 'MESSENGER');
  const messenger = messengerRaw
    ? allowed.messenger.find((m) => m.toLowerCase() === messengerRaw.toLowerCase())
    : allowed.messenger[0];
  if (!messenger) problems.push(`${label}_MESSENGER (${messengerRaw}) is not Circle's TokenMessengerV2`);

  const forwarderRaw = scopedEnv(network, 'FORWARDER');
  const forwarder = forwarderRaw ? allowed.forwarder.find((f) => f === forwarderRaw) : allowed.forwarder[0];
  if (!forwarder) problems.push(`${label}_FORWARDER (${forwarderRaw}) is not Circle's Stellar CCTP Forwarder`);

  const irisRaw = scopedEnv(network, 'IRIS_URL');
  const iris = canonicalIris(irisRaw || `https://${allowed.irisHosts[0]}/v2/messages`, allowed.irisHosts);
  if (!iris) problems.push(`${label}_IRIS_URL (${irisRaw}) is not Circle's ${network} attestation service`);

  const stellarRaw = scopedEnv(network, 'STELLAR_RPC');
  const stellarOk = !stellarRaw || (() => {
    try {
      return new URL(stellarRaw).protocol === 'https:';
    } catch {
      return false;
    }
  })();
  if (!stellarOk) problems.push(`${label}_STELLAR_RPC (${stellarRaw}) is not an https URL`);

  if (network === DEFAULT_CCTP_ENVIRONMENT) {
    for (const suffix of LEGACY_UNSCOPED) {
      if (rawEnv(`VITE_CCTP_${suffix}`)) {
        console.warn(`VITE_CCTP_${suffix} is ignored: use ${label}_${suffix} (network-scoped).`);
      }
    }
  }

  const disabled = problems.length > 0
    ? `Cross-chain USDC is turned off on ${network}: ${problems.join('; ')}.`
    : null;
  if (disabled) console.error(disabled);

  return {
    environment: network,
    // Disabled: no source is offered, so nothing can be burned against an unverified address.
    sources: disabled
      ? []
      : SOURCES[network].filter((s) => !isSolanaSource(s) || s.rpcUrl !== ''),
    // The fields always hold Circle's own values, never a rejected override.
    messenger: messenger ?? allowed.messenger[0],
    forwarder: forwarder ?? allowed.forwarder[0],
    stellarRpc: stellarRaw && stellarOk ? stellarRaw : DEFAULT_STELLAR_RPC[network],
    stellarRpcExplicit: Boolean(stellarRaw && stellarOk),
    stellarPassphrase: network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET,
    stellarNetwork: network === 'mainnet' ? 'PUBLIC' : 'TESTNET',
    iris: iris ?? `https://${allowed.irisHosts[0]}/v2/messages`,
    disabled,
  };
};

const CCTP_CONFIGS: Record<NetworkKey, CctpConfig> = {
  mainnet: buildConfig('mainnet'),
  testnet: buildConfig('testnet'),
};

/** Throws the configuration error when cross-chain is off for `config`'s network. */
export const assertCctpEnabled = (config: CctpConfig): void => {
  if (config.disabled) throw new Error(config.disabled);
};

/**
 * Any source of `network` by its short symbol, INCLUDING one that is not offered for new
 * transfers (Solana on a build without a Solana RPC). Resuming a transfer only needs Circle's
 * domain, so a journey started on another build can still finish.
 */
export const findCctpSource = (network: NetworkKey, short: string): CctpSource | undefined =>
  SOURCES[network].find((s) => s.short === short);

/** Every source of `network`, including ones not offered for new transfers (see `findCctpSource`). */
export const knownCctpSources = (network: NetworkKey): readonly CctpSource[] => SOURCES[network];

export const getCctpConfig = (environment: NetworkKey): CctpConfig =>
  CCTP_CONFIGS[environment];

/** Backwards-compatible default; interactive bridge routes may select either config. */
export const CCTP_CONFIG = getCctpConfig(DEFAULT_CCTP_ENVIRONMENT);

const ERC20_ABI = [
  {
    type: 'function', name: 'approve', stateMutability: 'nonpayable',
    inputs: [{ name: 'spender', type: 'address' }, { name: 'amount', type: 'uint256' }],
    outputs: [{ type: 'bool' }],
  },
  {
    type: 'function', name: 'allowance', stateMutability: 'view',
    inputs: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }],
    outputs: [{ type: 'uint256' }],
  },
  {
    type: 'function', name: 'balanceOf', stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }], outputs: [{ type: 'uint256' }],
  },
] as const;

const CCTP_ABI = [{
  type: 'function', name: 'depositForBurnWithHook', stateMutability: 'nonpayable',
  inputs: [
    { name: 'amount', type: 'uint256' },
    { name: 'destinationDomain', type: 'uint32' },
    { name: 'mintRecipient', type: 'bytes32' },
    { name: 'burnToken', type: 'address' },
    { name: 'destinationCaller', type: 'bytes32' },
    { name: 'maxFee', type: 'uint256' },
    { name: 'minFinalityThreshold', type: 'uint32' },
    { name: 'hookData', type: 'bytes' },
  ],
  outputs: [],
}] as const;

export const CCTP_DESTINATION_DOMAIN = 27;
export const FAST_FINALITY_THRESHOLD = 1000;
export const STANDARD_FINALITY_THRESHOLD = 2000;
export const MAX_BURN_UNITS = 10_000_000n * 1_000_000n;

const sleep = (ms: number) => new Promise((resolve) => globalThis.setTimeout(resolve, ms));

export const bytesToHex = (bytes: Uint8Array): Hex =>
  `0x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;

export const hexToBytes = (hex: Hex): Uint8Array =>
  Uint8Array.from((hex.slice(2).match(/.{1,2}/g) ?? []).map((byte) => Number.parseInt(byte, 16)));

export const parseUsdcUnits = (amount: string): bigint => {
  if (!/^\d+(\.\d{0,6})?$/.test(amount)) return 0n;
  try {
    return parseUnits(amount, 6);
  } catch {
    return 0n;
  }
};

export const formatTokenUnits = (
  units: bigint,
  decimals: number,
  maximumFractionDigits = decimals,
): string => {
  const raw = formatUnits(units, decimals);
  const [whole, fraction = ''] = raw.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const clippedFraction = fraction.slice(0, maximumFractionDigits).replace(/0+$/, '');
  return clippedFraction ? `${grouped}.${clippedFraction}` : grouped;
};

export const isValidStellarRecipient = (address: string): boolean =>
  StrKey.isValidEd25519PublicKey(address.trim()) ||
  StrKey.isValidMed25519PublicKey(address.trim()) ||
  StrKey.isValidContract(address.trim());

export const calculateProtocolFee = (amount: bigint, bps: string): bigint => {
  if (!/^\d+(\.\d+)?$/.test(bps)) throw new Error('Circle returned an invalid fee rate.');
  const [whole, fraction = ''] = bps.split('.');
  const numerator = BigInt(`${whole}${fraction}`);
  const denominator = 10_000n * (10n ** BigInt(fraction.length));
  return amount * numerator / denominator;
};

export const addFeeBuffer = (fee: bigint): bigint =>
  fee === 0n ? 0n : (fee * 120n + 99n) / 100n;

export const fetchCircleFeeRate = async (
  config: CctpConfig,
  sourceDomain: number,
  finalityThreshold: number,
  signal?: AbortSignal,
): Promise<string> => {
  assertCctpEnabled(config);
  const irisBase = config.iris.replace(/\/v2\/messages\/?$/, '');
  const response = await fetch(
    `${irisBase}/v2/burn/USDC/fees/${sourceDomain}/${CCTP_DESTINATION_DOMAIN}`,
    { signal },
  );
  if (!response.ok) throw new Error(`Circle fee service returned ${response.status}.`);
  const fees = await response.json() as Array<{
    finalityThreshold: number;
    minimumFee: number | string;
  }>;
  const match = fees.find((item) => item.finalityThreshold === finalityThreshold);
  if (!match) throw new Error('Circle did not return a fee for the selected finality.');
  const bps = String(match.minimumFee);
  if (!/^\d+(\.\d+)?$/.test(bps)) throw new Error('Circle returned an invalid fee rate.');
  return bps;
};

export const buildStellarForwarderHookData = (recipient: string): Hex => {
  const trimmedRecipient = recipient.trim();
  if (!isValidStellarRecipient(trimmedRecipient)) {
    throw new Error('The Stellar recipient is invalid.');
  }
  const recipientBytes = new TextEncoder().encode(trimmedRecipient);
  const bytes = new Uint8Array(32 + recipientBytes.length);
  new DataView(bytes.buffer).setUint32(28, recipientBytes.length, false);
  bytes.set(recipientBytes, 32);
  return bytesToHex(bytes);
};

const decodeHookRecipient = (hookData: Hex): string => {
  const bytes = hexToBytes(hookData);
  if (bytes.length < 32) throw new Error('CCTP hook data is too short.');
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .getUint32(28, false);
  if (length !== bytes.length - 32) throw new Error('CCTP hook recipient length is invalid.');
  const recipient = new TextDecoder().decode(bytes.slice(32));
  if (!isValidStellarRecipient(recipient)) {
    throw new Error('CCTP hook contains an invalid Stellar recipient.');
  }
  return recipient;
};

/** The 32-byte CCTP V2 message nonce (header bytes 12..44) of an attested message. */
export const cctpMessageNonce = (message: Hex): Hex => {
  const bytes = hexToBytes(message);
  if (bytes.length < 148) throw new Error('The attested CCTP message is too short.');
  return bytesToHex(bytes.slice(12, 44));
};

/**
 * What an attested message to Stellar carries: the burned amount and the fee Circle took (both
 * 6-decimal) and the Stellar recipient in the forwarder hook. For resuming a transfer known only
 * by its burn hash. Throws when the message is not a forwarder burn.
 */
export const decodeForwarderMessage = (
  message: Hex,
): { amount: bigint; feeExecuted: bigint; recipient: string } => {
  const bytes = hexToBytes(message);
  const body = 148;
  if (bytes.length < body + 228 + 32) throw new Error('The attested message has no Stellar recipient.');
  const word = (offset: number) => BigInt(bytesToHex(bytes.slice(offset, offset + 32)));
  return {
    amount: word(body + 68),
    feeExecuted: word(body + 164),
    recipient: decodeHookRecipient(bytesToHex(bytes.slice(body + 228))),
  };
};

const decodeRecipientFromBurnCalldata = (calldata: Hex): string => {
  const decoded = decodeFunctionData({ abi: CCTP_ABI, data: calldata });
  const hookData = (decoded.args as readonly unknown[] | undefined)?.[7];
  if (typeof hookData !== 'string' || !hookData.startsWith('0x')) {
    throw new Error('Could not read hook data from the CCTP burn calldata.');
  }
  return decodeHookRecipient(hookData as Hex);
};

export const buildBurnCalldata = ({
  config,
  source,
  amount,
  recipient,
  maxFee,
  finalityThreshold,
}: {
  config: CctpConfig;
  source: EvmCctpSource;
  amount: bigint;
  recipient: string;
  maxFee: bigint;
  finalityThreshold: number;
}): Hex => {
  assertCctpEnabled(config);
  const trimmedRecipient = recipient.trim();
  if (!isValidStellarRecipient(trimmedRecipient)) {
    throw new Error('The Stellar recipient is invalid.');
  }
  const forwarder = bytesToHex(StrKey.decodeContract(config.forwarder));
  const hookData = buildStellarForwarderHookData(trimmedRecipient);
  if (decodeHookRecipient(hookData) !== trimmedRecipient) {
    throw new Error('The Stellar recipient changed while preparing CCTP hook data.');
  }
  const calldata = encodeFunctionData({
    abi: CCTP_ABI,
    functionName: 'depositForBurnWithHook',
    args: [
      amount,
      CCTP_DESTINATION_DOMAIN,
      forwarder,
      source.usdc,
      forwarder,
      maxFee,
      finalityThreshold,
      hookData,
    ],
  });
  if (decodeRecipientFromBurnCalldata(calldata) !== trimmedRecipient) {
    throw new Error('The final CCTP burn calldata does not contain the confirmed recipient.');
  }
  return calldata;
};

export const getActiveChainId = async (provider: Eip1193Provider): Promise<number> =>
  Number.parseInt(await provider.request({ method: 'eth_chainId' }) as string, 16);

export const switchEvmNetwork = async (
  provider: Eip1193Provider,
  source: EvmCctpSource,
): Promise<void> => {
  const chainId = `0x${source.chainId.toString(16)}`;
  try {
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] });
  } catch (error) {
    if ((error as { code?: number })?.code !== 4902) throw error;
    const explorerRoot = source.explorer.replace(/\/tx\/$/, '');
    await provider.request({
      method: 'wallet_addEthereumChain',
      params: [{
        chainId,
        chainName: source.name,
        nativeCurrency: {
          name: source.nativeSymbol,
          symbol: source.nativeSymbol,
          decimals: source.nativeDecimals,
        },
        rpcUrls: [source.rpcUrl],
        blockExplorerUrls: [explorerRoot],
      }],
    });
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] });
  }
};

export const getUsdcBalance = async (
  provider: Eip1193Provider,
  address: string,
  source: EvmCctpSource,
): Promise<bigint> => {
  const data = encodeFunctionData({
    abi: ERC20_ABI,
    functionName: 'balanceOf',
    args: [address as Hex],
  });
  const result = await provider.request({
    method: 'eth_call',
    params: [{ to: source.usdc, data }, 'latest'],
  }) as Hex;
  return BigInt(result);
};

export const getAllowance = async (
  provider: Eip1193Provider,
  owner: string,
  token: Hex,
  messenger: Hex,
): Promise<bigint> => {
  const data = encodeFunctionData({
    abi: ERC20_ABI,
    functionName: 'allowance',
    args: [owner as Hex, messenger],
  });
  return BigInt(await provider.request({
    method: 'eth_call',
    params: [{ to: token, data }, 'latest'],
  }) as Hex);
};

export const buildApprovalCalldata = (messenger: Hex, amount: bigint): Hex =>
  encodeFunctionData({
    abi: ERC20_ABI,
    functionName: 'approve',
    args: [messenger, amount],
  });

export const estimateSourceGas = async ({
  provider,
  address,
  config,
  source,
  amount,
  recipient,
  maxFee,
  finalityThreshold,
}: {
  provider: Eip1193Provider;
  address: string;
  config: CctpConfig;
  source: EvmCctpSource;
  amount: bigint;
  recipient: string;
  maxFee: bigint;
  finalityThreshold: number;
}): Promise<SourceGasQuote> => {
  if (await getActiveChainId(provider) !== source.chainId) {
    throw new Error(`Switch to ${source.name} for a gas quote.`);
  }
  const [allowance, gasPriceHex, nativeBalanceHex] = await Promise.all([
    getAllowance(provider, address, source.usdc, config.messenger),
    provider.request({ method: 'eth_gasPrice' }) as Promise<Hex>,
    provider.request({ method: 'eth_getBalance', params: [address, 'latest'] }) as Promise<Hex>,
  ]);
  const gasPrice = BigInt(gasPriceHex);
  const approvalRequired = allowance < amount;
  let approvalCost: bigint | null = null;
  let burnCost: bigint | null = null;

  if (approvalRequired) {
    const data = buildApprovalCalldata(config.messenger, amount);
    const gas = BigInt(await provider.request({
      method: 'eth_estimateGas',
      params: [{ from: address, to: source.usdc, data }],
    }) as Hex);
    approvalCost = gas * gasPrice;
  } else {
    const data = buildBurnCalldata({
      config, source, amount, recipient, maxFee, finalityThreshold,
    });
    const gas = BigInt(await provider.request({
      method: 'eth_estimateGas',
      params: [{ from: address, to: config.messenger, data }],
    }) as Hex);
    burnCost = gas * gasPrice;
  }

  return {
    status: 'ready',
    approvalRequired,
    approvalCost,
    burnCost,
    nativeBalance: BigInt(nativeBalanceHex),
  };
};

/**
 * A transaction that was SENT (its hash is known) but not seen confirmed in time. It may still
 * confirm: never treat it as "nothing happened", and never resend it blindly.
 */
export class TxPendingError extends Error {
  readonly hash: string;
  constructor(
    hash: string,
    message = `Transaction ${hash} was sent but is not confirmed yet. Check your wallet activity before retrying.`,
  ) {
    super(message);
    this.name = 'TxPendingError';
    this.hash = hash;
  }
}

/**
 * The source-chain CCTP burn was sent (`hash`) but its confirmation was not seen in time. The
 * burn may still confirm (slow chain, sped-up or Safe/multisig transaction), so the transfer must
 * stay tracked by `hash`: Circle's attestation is looked up by it.
 */
export class BurnPendingError extends Error {
  readonly hash: string;
  constructor(hash: string, chainName = 'the source chain') {
    super(
      `Your send on ${chainName} was submitted but is not confirmed yet. It is tracked and will finish once ${chainName} confirms it. Do not send it again.`,
    );
    this.name = 'BurnPendingError';
    this.hash = hash;
  }
}

/** How long `sendEvmTransaction` waits for a receipt before reporting the transaction as pending. */
const EVM_CONFIRM_TRIES = 120;
const EVM_CONFIRM_INTERVAL_MS = 1_500;

/**
 * Send one transaction from the connected EVM wallet and wait for its receipt.
 *
 * `onSubmitted` receives the hash as soon as the wallet returns it, BEFORE the wait: a burn must be
 * tracked even if this tab closes or the confirmation is slow. A revert throws a plain `Error`
 * (nothing happened on chain beyond gas); a confirmation not seen in time throws
 * {@link TxPendingError} carrying the hash. A failed receipt poll is retried, never fatal.
 */
export const sendEvmTransaction = async (
  provider: Eip1193Provider,
  from: string,
  to: Hex,
  data: Hex,
  options: { onSubmitted?: (hash: string) => void } = {},
): Promise<string> => {
  const hash = await provider.request({
    method: 'eth_sendTransaction',
    params: [{ from, to, data }],
  }) as string;
  if (typeof hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
    throw new Error('The wallet did not return a transaction hash. Check your wallet activity before retrying.');
  }
  options.onSubmitted?.(hash);
  for (let tries = 0; tries < EVM_CONFIRM_TRIES; tries += 1) {
    let receipt: { status?: Hex } | null = null;
    try {
      receipt = await provider.request({
        method: 'eth_getTransactionReceipt',
        params: [hash],
      }) as { status?: Hex } | null;
    } catch {
      // A wallet / RPC hiccup is not an outcome: keep waiting.
    }
    if (receipt) {
      if (receipt.status === '0x0') throw new Error('Transaction reverted.');
      return hash;
    }
    await sleep(EVM_CONFIRM_INTERVAL_MS);
  }
  throw new TxPendingError(hash);
};

export type SourceTxStatus = 'success' | 'failed' | 'dropped' | 'pending' | 'unknown';

/**
 * A sent transaction the network has not seen for this long is treated as dropped (never mined,
 * replaced, or expired). Far beyond any mempool delay; on Solana the blockhash expires in ~2 min.
 */
export const SOURCE_TX_DROP_AFTER_MS = 30 * 60_000;

const jsonRpc = async (url: string, method: string, params: unknown[]): Promise<unknown> => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!response.ok) throw new Error(`RPC returned ${response.status}.`);
  const body = await response.json() as { result?: unknown; error?: { message?: string } };
  if (body.error) throw new Error(body.error.message ?? 'RPC error');
  return body.result ?? null;
};

/**
 * What an EVM chain says about `hash` (read through the source's public RPC, not the wallet):
 * `success` / `failed` from its receipt; `pending` while the network knows the transaction but has
 * not mined it; `dropped` when it is unknown more than {@link SOURCE_TX_DROP_AFTER_MS} after
 * `sentAtMs`; `unknown` otherwise (including any read failure). Never throws.
 */
export const getEvmTxStatus = async (
  source: EvmCctpSource,
  hash: string,
  sentAtMs: number,
  nowMs = Date.now(),
): Promise<SourceTxStatus> => {
  try {
    const receipt = await jsonRpc(source.rpcUrl, 'eth_getTransactionReceipt', [hash]) as { status?: Hex } | null;
    if (receipt) return receipt.status === '0x0' ? 'failed' : 'success';
    const tx = await jsonRpc(source.rpcUrl, 'eth_getTransactionByHash', [hash]);
    if (tx) return 'pending';
    return nowMs - sentAtMs > SOURCE_TX_DROP_AFTER_MS ? 'dropped' : 'unknown';
  } catch {
    return 'unknown';
  }
};

const abortableSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = globalThis.setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      globalThis.clearTimeout(timer);
      resolve();
    }, { once: true });
  });

const abortError = () => new DOMException('The attestation wait was cancelled.', 'AbortError');

export const getAttestation = async (
  config: CctpConfig,
  source: CctpSource,
  hash: string,
  signal?: AbortSignal,
): Promise<CircleAttestation> => {
  assertCctpEnabled(config);
  // Standard-finality messages can take longer than 15 minutes on Ethereum.
  // Keep polling for up to one hour so a valid burn is not reported as failed.
  for (let tries = 0; tries < 720; tries += 1) {
    if (signal?.aborted) throw abortError();
    try {
      const response = await fetch(
        `${config.iris}/${source.domain}?transactionHash=${encodeURIComponent(hash)}`,
        { signal },
      );
      if (response.ok) {
        const data = await response.json() as { messages?: CircleAttestation[] };
        const message = data.messages?.[0];
        if (message?.status === 'complete' && message.attestation && message.attestation !== '0x') {
          return message;
        }
      }
    } catch {
      if (signal?.aborted) throw abortError();
      // One failed request (offline blip, CORS hiccup, 5xx) is not an answer: keep polling.
    }
    await abortableSleep(5_000, signal);
  }
  throw new Error(
    'Attestation is still pending. Your burn is safe: resume it later from Recent transfers.',
  );
};

// ── Stellar side ────────────────────────────────────────────────────────────────────────────────

/**
 * Circle's Stellar `MessageTransmitter`, read live as the forwarder's `get_message_transmitter`
 * on both networks (2026-11-25). It exposes `is_nonce_used(nonce: BytesN<32>) -> bool`.
 */
export const STELLAR_MESSAGE_TRANSMITTER: Record<NetworkKey, string> = {
  mainnet: 'CACMENFFJPJMSDAJQLX4R7K3SFZIW2LJSE3R2UMLGSWHFHS353FVXAZV',
  testnet: 'CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY',
};

type StellarRpc = Pick<
  rpc.Server,
  'getAccount' | 'getFeeStats' | 'simulateTransaction' | 'sendTransaction' | 'getTransaction'
>;

/**
 * The Stellar RPC for CCTP on `config`'s network. On the app's own network, without an explicit
 * `VITE_CCTP_<NET>_STELLAR_RPC`, this is the app's failover client (`soroban.ts` `server`: the
 * primary plus `VITE_RPC_URL_FALLBACK`, failing over on timeouts, 403/429 and 5xx), so a throttled
 * public endpoint does not strand a receive. Loaded lazily to keep this module light.
 */
const stellarRpcFor = async (config: CctpConfig): Promise<StellarRpc> => {
  if (!config.stellarRpcExplicit && config.environment === NETWORK_KEY) {
    const { server } = await import('./soroban');
    return server as unknown as StellarRpc;
  }
  return new rpc.Server(config.stellarRpc);
};

/** A transport failure (unreachable, throttled), as opposed to a real answer from the network. */
const isNetworkFailure = (error: unknown): boolean => {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  if (typeof status === 'number') return status === 403 || status === 429 || status >= 500;
  const text = String((error as { message?: string } | null)?.message ?? error).toLowerCase();
  return /failed to fetch|fetch failed|load failed|network ?error|timed? ?out|aborted|econn|enotfound/.test(text);
};

/** Re-throw a transport failure as a readable message (the raw one is "Failed to fetch"). */
const readable = (error: unknown, what: string): Error =>
  isNetworkFailure(error)
    ? new Error(`Could not reach the Stellar network to ${what}. Nothing was submitted; try again in a moment.`, { cause: error })
    : error instanceof Error ? error : new Error(String(error));

export const getStellarInclusionFee = async (config: CctpConfig): Promise<string> => {
  const stats = await (await stellarRpcFor(config)).getFeeStats();
  return stats.sorobanInclusionFee.p95;
};

/**
 * Has Circle's Stellar MessageTransmitter already processed `nonce` (the message was received)?
 * Throws when it cannot be read: never "false" on a failed read.
 */
export const stellarNonceUsed = async (config: CctpConfig, nonce: Hex): Promise<boolean> => {
  const nonceBytes = hexToBytes(nonce);
  if (nonceBytes.length !== 32) throw new Error('A CCTP nonce is 32 bytes.');
  const server = await stellarRpcFor(config);
  const transaction = new TransactionBuilder(
    // Any account works as the source of a read-only simulation.
    new Account('GBNK7ZOQIZL3HM2LPY7WWJJL3C5YCOEUIJAF4UBSPIEWCEIC2HFSBVVI', '0'),
    { fee: '100', networkPassphrase: config.stellarPassphrase },
  )
    .addOperation(new Contract(STELLAR_MESSAGE_TRANSMITTER[config.environment]).call(
      'is_nonce_used',
      xdr.ScVal.scvBytes(nonceBytes as unknown as Buffer),
    ))
    .setTimeout(30)
    .build();
  const simulation = await server.simulateTransaction(transaction);
  if (rpc.Api.isSimulationError(simulation) || !simulation.result?.retval) {
    throw new Error('Could not read the Stellar MessageTransmitter.');
  }
  return scValToNative(simulation.result.retval) === true;
};

/** The Stellar `mint_and_forward` was sent (`hash`) but not seen confirmed in time. */
export class StellarMintPendingError extends TxPendingError {
  constructor(hash: string) {
    super(hash, `The Stellar receive (${hash}) was sent and may still confirm. Check again in a minute before retrying.`);
    this.name = 'StellarMintPendingError';
  }
}

const MINT_FAILED = 'Stellar mint-and-forward transaction failed.';

export const mintAndForward = async ({
  config,
  message,
  attestation,
  recipient,
  signTransaction,
  onPreparedFee,
  onSubmitted,
}: {
  config: CctpConfig;
  message: Hex;
  attestation: Hex;
  recipient: string;
  signTransaction: (
    xdr: string,
    options: { networkPassphrase: string; address: string },
  ) => Promise<{ signedTxXdr: string; error?: { message: string } | null }>;
  onPreparedFee?: (fee: string) => void;
  /** The Stellar transaction hash, after signing and BEFORE it is sent. */
  onSubmitted?: (hash: string) => void;
}): Promise<string> => {
  assertCctpEnabled(config);
  const server = await stellarRpcFor(config);
  let prepared: ReturnType<ReturnType<typeof rpc.assembleTransaction>['build']>;
  try {
    let inclusionFee = 100n;
    try {
      const stats = await server.getFeeStats();
      inclusionFee = BigInt(stats.sorobanInclusionFee.p95);
      if (inclusionFee < 100n) inclusionFee = 100n;
    } catch {
      // The network minimum remains a safe fallback outside surge periods.
    }
    // If the RPC asks for expired (archived) contract data to be restored first, the recipient
    // signs a restore, then the receive is rebuilt on the next sequence number. On protocol 23+
    // the receive restores archived entries itself and no extra step is needed. See `restore.ts`.
    const { tx: transaction, sim: simulation } = await simulateWithRestore({
      build: async () => new TransactionBuilder(await server.getAccount(recipient), {
        fee: inclusionFee.toString(),
        networkPassphrase: config.stellarPassphrase,
      })
        .addOperation(
          new Contract(config.forwarder).call(
            'mint_and_forward',
            xdr.ScVal.scvBytes(hexToBytes(message) as unknown as Buffer),
            xdr.ScVal.scvBytes(hexToBytes(attestation) as unknown as Buffer),
          ),
        )
        // The signed transaction stays valid this long; the clock starts before the wallet prompt.
        .setTimeout(180)
        .build(),
      simulate: (tx) => server.simulateTransaction(tx),
      restore: async (preamble) => {
        emitArchivedState({ kind: 'restore-start' });
        try {
          const hash = await restoreArchivedState({
            server,
            preamble,
            address: recipient,
            inclusionFee: inclusionFee.toString(),
            networkPassphrase: config.stellarPassphrase,
            sign: signTransaction,
          });
          emitArchivedState({ kind: 'restore-done', hash });
          return hash;
        } catch (err) {
          emitArchivedState({ kind: 'restore-failed', message: err instanceof Error ? err.message : String(err) });
          throw err;
        }
      },
    });
    if (rpc.Api.isSimulationError(simulation)) {
      throw new Error('Stellar transaction simulation failed.');
    }
    const autoRestored = autoRestoredEntryCount(simulation);
    if (autoRestored > 0) emitArchivedState({ kind: 'auto', entries: autoRestored });
    prepared = rpc.assembleTransaction(transaction, simulation).build();
  } catch (error) {
    // A restore error already says whether anything was sent; do not relabel it "nothing was submitted".
    if (error instanceof RestoreFailedError) throw error;
    throw readable(error, 'prepare the receive');
  }
  onPreparedFee?.(prepared.fee);
  const signed = await signTransaction(prepared.toXDR(), {
    networkPassphrase: config.stellarPassphrase,
    address: recipient,
  });
  if (signed.error || !signed.signedTxXdr) {
    throw new Error(signed.error?.message || 'Stellar signature was rejected.');
  }
  const envelope = TransactionBuilder.fromXDR(signed.signedTxXdr, config.stellarPassphrase);
  const hash = envelope.hash().toString('hex');
  onSubmitted?.(hash);
  let result: Awaited<ReturnType<StellarRpc['sendTransaction']>>;
  try {
    result = await server.sendTransaction(envelope);
  } catch (error) {
    // It may or may not have reached the network: the hash decides, not a blind retry.
    if (isNetworkFailure(error)) throw new StellarMintPendingError(hash);
    throw error;
  }
  if (result.status !== 'PENDING' && result.status !== 'DUPLICATE') {
    throw new Error('Stellar transaction was rejected.');
  }
  for (let tries = 0; tries < 90; tries += 1) {
    try {
      const transactionResult = await server.getTransaction(result.hash);
      if (transactionResult.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return result.hash;
      }
      if (transactionResult.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new Error(MINT_FAILED);
      }
    } catch (error) {
      if (error instanceof Error && error.message === MINT_FAILED) throw error;
      // A lookup that failed (not ingested yet, a throttled endpoint) is not an outcome.
    }
    await sleep(2_000);
  }
  throw new StellarMintPendingError(result.hash);
};
