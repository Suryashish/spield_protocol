import {
  ALL_SERIES,
  getDefaultSeriesId,
  getSeriesById,
  getSeriesForNetwork,
  getSeriesStatus,
  isSeriesEnded,
  type SeriesConfig,
  type SeriesStatus,
  type SrContractSet,
} from './series';
export type { SrContractSet, SeriesConfig, SeriesStatus };
export { ALL_SERIES, getDefaultSeriesId, getSeriesById, getSeriesForNetwork, getSeriesStatus, isSeriesEnded };

// The two Stellar network passphrases, inlined as literals rather than imported
// from `@stellar/stellar-sdk`. These are canonical, immutable constants (see
// .env.example / SEP-0002), and importing them from the SDK would pull the entire
// multi-hundred-KB Stellar SDK into every module that reads a config value —
// including modules that need none of it. Keeping them as strings lets
// `config.ts` stay dependency-free. If Stellar ever changes a passphrase (it
// won't), update here.
const STELLAR_NETWORKS = {
  PUBLIC: 'Public Global Stellar Network ; September 2015',
  TESTNET: 'Test SDF Network ; September 2015',
} as const;

/**
 * Spield v2 — on-chain configuration (env-driven, multi-network).
 *
 * The active network is chosen by the `VITE_NETWORK` build-time env var
 * (`testnet` | `mainnet`, default `testnet`). For each network we ship the known
 * deployed addresses as defaults, and every value can be overridden via `VITE_*`
 * env vars (see `.env.example`) — so the same build supports both testnet (staging)
 * and mainnet (production) just by changing the env.
 *
 * Everything below keeps the SAME export names/shapes the rest of the app already
 * imports (`NETWORK`, `CONTRACTS`, `ASSETS`, `DECIMALS`, `VAULT_DEPLOYED`,
 * `MARKET_DEPLOYED`, `explorerTx`, …) — only how the values are sourced changed.
 */

/** Supported networks. The string also drives explorer paths + wallet checks. */
export type NetworkKey = 'testnet' | 'mainnet';

type NetworkMeta = {
  /** Key used internally + for env selection. */
  key: NetworkKey;
  /**
   * Network name as the WALLET reports it (Freighter et al. return `PUBLIC` /
   * `TESTNET`). `WalletContext.onCorrectNetwork` compares against this exactly, so
   * it MUST match the wallet's value — mainnet is `PUBLIC`, not `MAINNET`.
   */
  name: 'PUBLIC' | 'TESTNET';
  /** Passphrase the wallet must be on to sign our transactions. */
  passphrase: string;
  /** Soroban RPC endpoint used to simulate reads and submit writes. */
  rpcUrl: string;
  /** Horizon endpoint used for classic ops (trustlines). */
  horizonUrl: string;
  /** Block explorer base for linking out to txs / contracts. */
  explorer: string;
  /**
   * Extra Soroban RPC endpoints, tried in order when the primary is unreachable.
   *
   * **Mainnet only.** The public `mainnet.sorobanrpc.com` rate-limits and times out under ordinary
   * dashboard load, which the UI surfaces as "Couldn't reach the network — showing the last data we
   * have". A second endpoint turns that from a visible failure into a retry nobody notices.
   *
   * Populated from `VITE_RPC_URL_FALLBACK` (comma-separated) rather than hardcoded, because a
   * provider URL usually carries an API key. See `.env.example`.
   */
  fallbackRpcUrls: string[];
};

type ContractSet = {
  wrapper: string;
  strategy: string;
  vault: string;
  market: string;
  pt: string;
  yt: string;
  usdc: string;
};

type NetworkProfile = NetworkMeta & {
  contracts: ContractSet;
  /** The v2 SR stack. `null` where it is not deployed yet. */
  sr: SrContractSet | null;
};

/** Read a `VITE_*` env var, falling back to a default when unset/empty. */
const env = (key: string, fallback: string): string => {
  const v = import.meta.env[key as keyof ImportMetaEnv] as string | undefined;
  return v && v.length > 0 ? v : fallback;
};

/** Per-network defaults (the verified live deployments). Overridable via env. */
const PROFILES: Record<NetworkKey, NetworkProfile> = {
  testnet: {
    key: 'testnet',
    name: 'TESTNET',
    passphrase: STELLAR_NETWORKS.TESTNET,
    rpcUrl: 'https://soroban-testnet.stellar.org',
    horizonUrl: 'https://horizon-testnet.stellar.org',
    explorer: 'https://stellar.expert/explorer/testnet',
    // Testnet keeps a single endpoint on purpose — a flaky testnet read is not worth a second
    // provider, and failover would only mask problems worth seeing during development.
    fallbackRpcUrls: [],
    // v2 (post-update) PT/YT issuer — fresh assets for the redeployed contracts.
    // Live testnet deployment — REDEPLOYED 2026-06-09 with the updated contracts (optimized WASMs,
    // fresh issuer spield_issuer_v2) vs the real Blend TestnetV2 pool. Seeded: vault 5 USDC capacity,
    // market 5 PT / 5 USDC at par. See contract/spield/TESTNET.md "Updated contracts (v2 redeploy)".
    contracts: {
      wrapper: 'CDH7ZGX7QJYIIAUW6Z6LORTLJ7VW7KR4B2INITTSUZL4O22QTMVSYIV4',
      strategy: 'CCTSIOSOVXPACHX2E4KXK4QH2CJKVFFWJHBBVLPB6X3XE3EQXKS3KYIT',
      vault: 'CDEPQKWCBW4Z7XGKPDG2GHNBQ54MOCMCF6PXJFJ5EJM4VJPP6Y4A3ECN',
      market: 'CBY7LGWONKPIRRFSK4BFHK2YLDFPYJ4SLMQJIDVKVXCQZFHYUKJXUFNU',
      pt: 'CCT4VJ32RBT2Q6UH5UH5QCCCZIRYKXYJX44IDLXUMVFUTLZDXBPBJLUW',
      yt: 'CA2QLQDSJUR6H5QNZSYURGGMZPGJI7D4WEYPXBSXWDLX7FCFZF7FD2OU',
      usdc: 'CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU',
    },
    // ── SR stack (v2). Redeployed 2026-08-30 against the real Blend TestnetV2 pool, seeded to the
    // planned MAINNET shape: 50 USDC deposit cap, 30-day series, 5 USDC per AMM side, 5 USDC of
    // vault coupon capacity. Opened at 3.0000% implied APY, PT price 0.997574.
    // Source of truth: contract/spield/scripts/deploy_sr_testnet.state — see TESTNET_SR.md.
    sr: {
      // Redeployed 2026-08-30. The previous deployment predates the whole `FINAL_CHECK.md` round:
      // V2-01 (the market prices on a SYNCHRONIZED index via `yield.py_index_current`), V2-03 (the
      // router compares against its entry snapshot, so a 1-stroop donation can no longer deny every
      // route), RISK-01 (`sr.realizable_rate`) and ECO-02 (`strategy.claim_emissions`). None can be
      // added in place. Old addresses: scripts/deploy_sr_testnet.state.bak.pre-eco02-20260830-210750.
      sr: 'CDYAM3NGY5I3SUGPCDQUS25MGCIWT2YOBDSWYT6SJNIPN6A6OOUSSCZY',
      strategy: 'CDPNSWSBVBRF52SED6UD7T2VQH6XODLEHXSCFTZHQP73SNYTKIHP5R2B',
      yieldEngine: 'CDS2Q6L3QCUK4KX633M7QH53GC76EVOUAK7WJ54T3AP3J6IGXIM3LURD',
      market: 'CBL7Z3BONITNSWO7NJLT67464HLVVQF5G3REI3XT6KUCK7YNHPICJX5A',
      vault: 'CDKV7Z7FF3DA57LSO2JA6GFKAIDDIDMZD5XWCMV7G5I3E4ZA3NN2NMH7',
      router: 'CDP3VUYH3GEGNOF4XUHKMP5GBTH3SBCL5R3GM5ZTVQAGV7FOAPAQJTGE',
      pt: 'CB3T6FOMAH77Z2FMSA2IEVLQEIYOQRRFP7JMJMJGMUCO6HGOOZJZJ7OC',
      ptAsset: 'SPLDPT7:GDTM2UMJEO6LV5HE2SI56IEWNX5OAF5HV2XNZMVZEDXMMPHZUWXSSLQU',
      usdc: 'CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU',
    },
  },
  mainnet: {
    key: 'mainnet',
    name: 'PUBLIC',
    passphrase: STELLAR_NETWORKS.PUBLIC,
    rpcUrl: 'https://mainnet.sorobanrpc.com',
    horizonUrl: 'https://horizon.stellar.org',
    explorer: 'https://stellar.expert/explorer/public',
    // Keyless public endpoints, tried after the primary and any VITE_RPC_URL_FALLBACK. Measured
    // 2026-11-30 with one dashboard refresh (43 reads) fired three times back to back: the primary
    // throttles the third (about 55 requests per 10 s, then 429 with Retry-After up to 9 s), Ankr
    // answered all of them, gateway.fm about three refreshes per window. Both send
    // `access-control-allow-origin: *`. Without these, a throttled primary had only the
    // QuickNode fallback behind it, and when that endpoint died every read failed.
    fallbackRpcUrls: [
      'https://rpc.ankr.com/stellar_soroban',
      'https://soroban-rpc.mainnet.stellar.gateway.fm',
    ],
    // Live MAINNET deployment (2026-06-08 vs the real Blend FixedV2 pool + Circle USDC).
    // See contract/spield/MAINNETCONTRACTADDRESSES.md.
    contracts: {
      wrapper: 'CDLQY72EFRTNGNXT4PSINHGA4ET5CW3I6FHUSYUOL2HIWV6I55WW46WW',
      strategy: 'CCTRXF5U2P2IMANRH5B54UJGV53APU4IID2QTINFQBZZWOPB765QZVW4',
      vault: 'CDWNGJDYZ7VUYRG73WOU6PR6HCYPHO77UICJO642OWSP7LQGRRYPFLX6',
      market: 'CBTO72XLCM2HV2MW64GMGWQB57NQFDXO3BZJTW3Y5ENTXBAJQ7Z7G5FV',
      pt: 'CDDYIUGAZBSJNYAR2WYPRNHEGOFS25GPY22W7SHHQHIMTMKX5WQ25IXD',
      yt: 'CDGQLIJVMKRFTYUXOMQAG4YFUN22OKXMOT2K4JA33KDM6P2FCBZTV6CU',
      usdc: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
    },
    // The current mainnet SR stack: Series 3, deployed 2026-11-27 from the pinned Series 2
    // WASMs. See scripts/deploy_mainnet_series3.state. 30-day series expiring 1798393289,
    // vault fixed rate 300bps, SR deposit cap 500000000 (50 USDC). The app reads the active
    // series from series.ts; this block is reference data only.
    sr: {
      sr: 'CDAYFUITKOEVBHBRFOVEVFARYBNW3DRUS2WVKUD25ATQ4MZKNBFMEUTD',
      strategy: 'CA5O6ZTY4DN5FSQ3HOZCTHSS35DU3NTVJIGNTGIGQXR5ZZ2ZWTX2IORP',
      yieldEngine: 'CD3KTKCMQ6OZ6H7T66TDUGCFJZJQMPQFB7ESZGX6ULJONXDFOGUXF2ZR',
      market: 'CCPZ64XUKZ43PE2ZYKZTNU6C22NTOYAXEG5C2X277LOXNUAX4MNJO4HM',
      vault: 'CDIBJVASMQJJG6QE4FZO6GWPKRQPYIXCA2MBTBLW6OS7EC5DXNMWVGED',
      router: 'CCQKAYTRIKB6FUI5FLVZZ3SD3ZNFNSWUKLGL2YVODJPOSS2KJFG5XGPJ',
      pt: 'CDYL4VN6ZCBOTAOZV4IV2ZMNADY4RKKRCIIVSLS56SWU4Y5Q6RY6Q23P',
      ptAsset: 'SPLDPT3:GDGTA5KJEWWLI6DR746WOMMCL7L76F5AAKFYG5YIYQ7VPY5WOB4CIOL2',
      usdc: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
    },
  },
};

/** Which network this build targets — `VITE_NETWORK`, defaulting to testnet. */
export const NETWORK_KEY: NetworkKey =
  env('VITE_NETWORK', 'testnet').toLowerCase() === 'mainnet' ? 'mainnet' : 'testnet';

/**
 * The **90-minute demo series** — a second, throwaway mainnet deployment.
 *
 * Deployed 2026-09-01 purely to walk a full deposit -> maturity -> redeem cycle inside 90 minutes,
 * because the live series cannot be redeemed until 2026-09-30. Same code, separate contract
 * instances, its own PT asset (`SPLDPTD`) under its own issuer, and its own state file
 * (`scripts/deploy_mainnet_demo.state`). See `contract/spield/90MINUTEMARKET.md`.
 *
 * **This is deliberately a flag rather than a third `NetworkKey`.** `NETWORK_KEY` stays `'mainnet'`,
 * so every `NETWORK_KEY === 'mainnet'` branch elsewhere keeps behaving correctly — Solana chain
 * selection, the EVM chain list, the event indexer network, the bridge's default source. A third
 * enum value would have silently sent all four down their *testnet* paths while the app still spoke
 * to mainnet contracts.
 *
 * Deployed 2026-09-01 04:44:32 UTC expiry (`1788237872`), vault 300bps, cap 20 USDC,
 * vault seed 0.1 USDC, AMM 0.25/side. Set `VITE_MAINNET_DEMO=true` to point a build at it.
 */
export const MAINNET_DEMO_SR: SrContractSet | null = {
  sr: 'CAC5KUVAJENSRWLXH56JYKATIPLQPBYPABRGQERYQWZD4LNAHJZCRFQA',
  strategy: 'CDWLAKWQ3OEIBRHNUN3KHS2WS7SCJF7RY372ZLUQFKJKU4H7XTJKKWTI',
  yieldEngine: 'CDAQBKP2AAJJPHAHAUDDLNHIWIVTTWAE3VOKPAWLS3LJCIZHHH6D7P7P',
  market: 'CDBVFJ4JAF7EPA4Y54FZKBOEU2WJV5VRJGSZP7JMZHYDQV7S7IPGBSNQ',
  vault: 'CBBHJYH4I2IEJINCOAVUE3NRLVLMAXCYKKCCT3APV6D5KG32XJLG37WQ',
  router: 'CBZSOMWSXLNVGU6NXME6TLQUGGWHIE4SEWP2PMEJH5GVX7YN5U2VAOGZ',
  pt: 'CBYMGIRO4VTTMWRN7G44GLEFPC2QXRWIVVGLBYOX2QW5WLBD34UMMRUY',
  // A DIFFERENT issuer from the live series, which also uses the code `SPLDPT`. Compare the full
  // CODE:ISSUER, never the code alone — that is exactly how v1 and v2 got confused.
  ptAsset: 'SPLDPTD:GBNXYAM46QXDKPWKHJLONJQFJJMYOAXCHOPL7G344OIKPGSTVD4FPP7P',
  usdc: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
};

/**
 * Is this build pointed at the throwaway demo series?
 *
 * Only meaningful on mainnet — on testnet the flag is ignored rather than being an error.
 */
export const IS_MAINNET_DEMO: boolean =
  NETWORK_KEY === 'mainnet' &&
  env('VITE_MAINNET_DEMO', '').toLowerCase() === 'true';

const baseProfile = PROFILES[NETWORK_KEY];
const profile = baseProfile;

/** Active series tracking with localStorage persistence. */
const initialSeriesId = (() => {
  if (typeof window !== 'undefined') {
    try {
      const saved = localStorage.getItem('spield.activeSeries');
      if (saved) {
        const s = getSeriesById(saved);
        if (s && s.network === NETWORK_KEY) return s.id;
      }
    } catch {}
  }
  return getDefaultSeriesId(NETWORK_KEY, IS_MAINNET_DEMO);
})();

let currentActiveSeriesId: string = initialSeriesId;
let seriesRevision = 0;
export const getActiveSeriesRevision = (): number => seriesRevision;

export const getActiveSeriesId = (): string => currentActiveSeriesId;

export const setActiveSeriesId = (id: string): void => {
  const s = getSeriesById(id);
  if (s && s.network === NETWORK_KEY) {
    if (currentActiveSeriesId !== id) seriesRevision++;
    currentActiveSeriesId = id;
    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem('spield.activeSeries', id);
      } catch {}
    }
  }
};

export const getActiveSeries = (): SeriesConfig => {
  const s = getSeriesById(currentActiveSeriesId);
  if (s) return s;
  return getSeriesById(getDefaultSeriesId(NETWORK_KEY, IS_MAINNET_DEMO))!;
};

export const getActiveSrContracts = (): SrContractSet => {
  const series = getActiveSeries();
  if (series.source !== 'blend' || !series.contracts) throw new Error('Blend contracts unavailable for this source.');
  // Overrides belong only to the configured default Blend series, never historical selections.
  if (series.id !== getDefaultSeriesId(NETWORK_KEY, IS_MAINNET_DEMO)) return series.contracts;
  return {
    sr: env('VITE_SR', series.contracts.sr),
    strategy: env('VITE_SR_STRATEGY', series.contracts.strategy),
    yieldEngine: env('VITE_SR_YIELD', series.contracts.yieldEngine),
    market: env('VITE_SR_MARKET', series.contracts.market),
    vault: env('VITE_SR_VAULT', series.contracts.vault),
    router: env('VITE_SR_ROUTER', series.contracts.router),
    pt: env('VITE_SR_PT', series.contracts.pt),
    ptAsset: env('VITE_SR_PT_ASSET', series.contracts.ptAsset),
    usdc: env('VITE_SR_USDC', series.contracts.usdc),
  };
};

/** Active network metadata (passphrase, RPC, Horizon, explorer, wallet name). */
export const NETWORK = {
  name: profile.name,
  passphrase: env('VITE_NETWORK_PASSPHRASE', profile.passphrase),
  rpcUrl: env('VITE_RPC_URL', profile.rpcUrl),
  horizonUrl: env('VITE_HORIZON_URL', profile.horizonUrl),
  explorer: env('VITE_EXPLORER_URL', profile.explorer),
} as const;

/**
 * Every Soroban RPC endpoint for this network, primary first.
 */
export const RPC_URLS: readonly string[] = [
  ...new Set(
    [
      NETWORK.rpcUrl,
      ...(NETWORK_KEY === 'mainnet'
        ? env('VITE_RPC_URL_FALLBACK', '')
            .split(',')
            .map((u) => u.trim())
        : []),
      ...profile.fallbackRpcUrls,
    ].filter((u) => u.length > 0),
  ),
];

/**
 * RPC endpoints for **writes**, in preference order — the dedicated endpoint first.
 */
export const RPC_WRITE_URLS: readonly string[] = [
  // Dedicated (env) endpoints, then the primary, then the public load-balanced fallbacks last:
  // a write's send and its status polls should land on the same backend wherever possible.
  ...new Set([
    ...RPC_URLS.filter((u) => u !== NETWORK.rpcUrl && !profile.fallbackRpcUrls.includes(u)),
    NETWORK.rpcUrl,
    ...RPC_URLS,
  ]),
];

/**
 * The v2 **SR stack** addresses for the active network.
 * Uses a Proxy over `getActiveSrContracts()` so every module importing `SR_CONTRACTS`
 * transparently accesses the currently selected series!
 */
export const SR_CONTRACTS: SrContractSet = new Proxy({} as SrContractSet, {
  get(_target, prop) {
    const active = getActiveSrContracts();
    return (active as Record<string | symbol, any>)[prop];
  },
  has(_target, prop) {
    const active = getActiveSrContracts();
    return prop in active;
  },
  ownKeys(_target) {
    const active = getActiveSrContracts();
    return Reflect.ownKeys(active);
  },
  getOwnPropertyDescriptor(_target, prop) {
    const active = getActiveSrContracts();
    if (!active || !(prop in active)) return undefined;
    return {
      value: (active as Record<string | symbol, any>)[prop],
      writable: false,
      enumerable: true,
      configurable: true,
    };
  },
});

/** Whether the v2 SR stack is available on this network. */
export const SR_DEPLOYED: boolean = true;

/** Deployed Spield contract + asset addresses for the active network. */
export const CONTRACTS = {
  /** The tokenization engine — the wrapper the dashboard calls for raw PT/YT flows. */
  wrapper: env('VITE_WRAPPER', profile.contracts.wrapper),
  /** Blend strategy adapter (read indirectly via the wrapper). */
  strategy: env('VITE_STRATEGY', profile.contracts.strategy),
  /** Fixed-Rate Vault — the flagship "deposit USDC, lock a fixed %" product. */
  vault: env('VITE_VAULT', profile.contracts.vault),
  /** Market — the PT/USDC time-decay AMM (trading venue). */
  market: env('VITE_MARKET', profile.contracts.market),
  /** Principal Token SAC — the fixed-rate bond leg. */
  pt: env('VITE_PT', profile.contracts.pt),
  /** Yield Token SAC — the variable yield leg. */
  yt: env('VITE_YT', profile.contracts.yt),
  /** The underlying deposit asset: USDC (SAC). */
  usdc: env('VITE_USDC', profile.contracts.usdc),
} as const;

/** Whether the Fixed-Rate Vault has been deployed + wired (gates the vault UI). */
export const VAULT_DEPLOYED = CONTRACTS.vault.length > 0;

/** Whether the Market (PT/USDC AMM) has been deployed + wired (gates the Markets/Trade/LP UI). */
export const MARKET_DEPLOYED = CONTRACTS.market.length > 0;

/** USDC, PT and YT all use 7 decimals (Stellar standard / Circle USDC / Blend USDC). */
export const DECIMALS = 7;

/**
 * Smallest deposit the wrapper will accept, in base units (stroops).
 *
 * Blend credits `floor(amount / b_rate)` bToken shares, so once the pool has accrued
 * (`b_rate > 1` — mainnet's is ≈1.124) a 1-stroop deposit floors to **0 shares** and is
 * rejected. `wrapper::mint` refuses anything below `ceil(b_rate)` stroops up front with
 * `InvalidAmount`, which makes the real minimum **2 stroops, not 1**.
 *
 * This mirrors that floor so the UI can say so before asking the user to sign. It is a
 * static 2 because `b_rate` would have to exceed 2.0 for the contract's floor to move to
 * 3 — a doubling of the Blend pool's cumulative index, far outside any near-term range.
 * If it ever does, the contract still refuses correctly; only this hint goes stale.
 */
export const MIN_MINT_BASE_UNITS = 2n;

/** Waitlist API URL (same for both networks unless overridden). */
export const BACKEND_URL = env('VITE_BACKEND_URL', 'https://api.spield.live');

/**
 * WalletConnect / Reown Cloud project id for the optional EVM wallet modal used by
 * the CCTP bridge. When unset, the bridge falls back to an injected EVM wallet
 * (MetaMask, Rabby, Coinbase Wallet, etc.).
 */
export const REOWN_PROJECT_ID = env('VITE_REOWN_PROJECT_ID', '');

/** Token display metadata, keyed by contract address. */
export const TOKEN_META: Record<string, { symbol: string; label: string }> = {
  [CONTRACTS.usdc]: { symbol: 'USDC', label: 'USD Coin' },
  [CONTRACTS.pt]: { symbol: 'PT', label: 'Principal Token' },
  [CONTRACTS.yt]: { symbol: 'YT', label: 'Yield Token' },
};

/** Link to a contract on the active network's explorer. */
export const explorerContract = (id: string) => `${NETWORK.explorer}/contract/${id}`;

/** Link to a transaction on the active network's explorer. */
export const explorerTx = (hash: string) => `${NETWORK.explorer}/tx/${hash}`;
