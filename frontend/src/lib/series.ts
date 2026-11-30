import ustryDeployment from './ustry-deployment.json';
import ustrySeries2 from './ustry-v2-testnet-series-2.json';

/**
 * Spield Multi-Series Registry & Configuration.
 *
 * Spield supports running and viewing multiple series concurrently:
 * - Live Now series: active, open for deposits, AMM swaps, and LP.
 * - Ended series: matured, closed for new deposits/swaps, but open for
 *   historical inspection and 1:1 par redemption of PT and Vault receipts.
 */

export type SrContractSet = {
  sr: string;
  strategy: string;
  yieldEngine: string;
  market: string;
  vault: string;
  router: string;
  pt: string;
  ptAsset: string;
  usdc: string;
};

export type NetworkKey = 'testnet' | 'mainnet';

export type SeriesStatus = 'live' | 'ended';

export type YieldSource = 'blend' | 'ustry';
/**
 * A USTRY series deployment. `version` 1 is Series 1 (`spield-rwa`, custom history oracle, every
 * priced action needs a fresh NAV). `version` 2 is `spield-ustry-series` on a SEP-40 feed, where
 * only new deposits need a fresh NAV and maturity always finalizes.
 */
export type UstryContractSet = {
  version?: 1 | 2;
  network?: NetworkKey;
  series: string;
  oracle: string;
  receipt: string;
  pt: string;
  yt: string;
  asset: string;
  expiry: number;
  maxAge: number;
  /** v1 only: cap in whole USTRY. */
  capUstry?: number;
  /** v2 only: cap in token units (7 decimals), as a decimal string. */
  cap?: string;
  /** v2 only: seconds after expiry before finalization no longer needs a post-expiry sample. */
  grace?: number;
  /** v2 only: high-water growth bound, bps per year. */
  maxAprBps?: number;
  /** v2 only: the `spield-ustry-market` PT/USTRY pool, when one is deployed for this series. */
  market?: string;
};
export type SeriesConfig = {
  source: YieldSource;
  ustry?: UstryContractSet;
  /** Unique identifier, e.g. 'mainnet-series-2' */
  id: string;
  /** Primary name, e.g. 'Series 2' */
  name: string;
  /** Duration badge, e.g. '15 Days', '30 Days', '90 Mins' */
  durationLabel: string;
  /** Network this series lives on */
  network: NetworkKey;
  /** Maturity / expiry unix timestamp in seconds */
  expiry: number;
  /** Formatted maturity date string, e.g. 'Oct 26, 2026' */
  maturityDate: string;
  /** Quoted or configured fixed rate in percent, e.g. 3.0 */
  fixedAprPct: number;
  /** Launch TVL deposit cap in USDC, e.g. 160 */
  depositCapUsdc?: number;
  /** PT classic asset code, e.g. 'SPLDPT' */
  ptCode: string;
  /** Descriptive overview of the series */
  description: string;
  /** Full SR stack contract addresses */
  contracts?: SrContractSet;
};

/** `termDays` is added to a mainnet record after its deploy; records without it are 30-day series. */
type UstryV2Deployment = UstryContractSet & { network: NetworkKey; label: string; termDays?: number };

/**
 * PT/USTRY markets written by `deploy_ustry_market.mjs` (`ustry-market-<network>-<label>.json`).
 * Each names the series it is bound to; the registry attaches it to that series by address and
 * network, so a market can never be shown against a series it does not trade.
 */
type UstryMarketDeployment = { network: NetworkKey; label: string; series: string; market: string };
const USTRY_MARKETS: UstryMarketDeployment[] = Object.values(
  import.meta.glob<UstryMarketDeployment>('./ustry-market-*.json', { eager: true, import: 'default' }),
);
const withMarket = <T extends UstryContractSet>(c: T, network: NetworkKey): T => {
  const m = USTRY_MARKETS.find((d) => d.network === network && d.series === c.series);
  return m ? { ...c, market: m.market } : c;
};
const shortDate = (expiry: number) =>
  new Date(expiry * 1000).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });

/**
 * Mainnet USTRY series, registered from whatever `deploy_ustry_v2.mjs --network mainnet` wrote
 * (`ustry-v2-mainnet-<label>.json`). None exists until the mainnet deploy runs, so this is empty
 * today and a mainnet build shows only Blend series. Newest expiry first.
 */
const MAINNET_USTRY_SERIES: SeriesConfig[] = Object.values(
  import.meta.glob<UstryV2Deployment>('./ustry-v2-mainnet-*.json', { eager: true, import: 'default' }),
)
  .filter((d) => d.network === 'mainnet')
  .sort((a, b) => b.expiry - a.expiry)
  .map((d) => ({
    source: 'ustry',
    id: `mainnet-ustry-${d.label.replace(/^series-/, '')}`,
    name: `USTRY ${d.label.replace(/^series-/, 'Series ')}`,
    durationLabel: `${d.termDays ?? 30} Days`,
    network: 'mainnet',
    expiry: d.expiry,
    maturityDate: shortDate(d.expiry),
    fixedAprPct: 0,
    ptCode: 'PT-USTRY',
    description:
      'Tokenized Treasury series on Etherfuse USTRY, priced by the RedStone SEP-40 NAV feed. Only new deposits need a fresh NAV; exits and maturity never wait on the oracle. USD face is not a principal guarantee.',
    ustry: withMarket({ ...d, version: 2, network: 'mainnet' }, 'mainnet'),
  }));

/**
 * All known series across Mainnet and Testnet.
 */
export const ALL_SERIES: SeriesConfig[] = [
  ...MAINNET_USTRY_SERIES,
  {
    source: 'ustry', id: 'testnet-ustry-2', name: 'USTRY Series 2', durationLabel: '30 Days', network: 'testnet',
    expiry: ustrySeries2.expiry,
    maturityDate: new Date(ustrySeries2.expiry * 1000).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }),
    fixedAprPct: 0, ptCode: 'PT-USTRY',
    description: 'Tokenized Treasury sandbox series on a SEP-40 NAV feed. Only new deposits need a fresh NAV; exits and maturity never wait on the oracle. USD face is not a principal guarantee.',
    ustry: withMarket({ ...ustrySeries2, version: 2, network: 'testnet' }, 'testnet'),
  },
  {
    source: 'ustry', id: 'testnet-ustry-1', name: 'USTRY Series 1', durationLabel: '14 Days', network: 'testnet',
    expiry: ustryDeployment.expiry,
    maturityDate: new Date(ustryDeployment.expiry * 1000).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }),
    fixedAprPct: 0, ptCode: 'PT-USTRY',
    description: 'Tokenized Treasury sandbox series. Deposits and payouts in USTRY; USD face is not a principal guarantee.',
    ustry: { ...ustryDeployment, version: 1, network: 'testnet' },
  },
  // ── Mainnet Series ────────────────────────────────────────────────────────
  {
    source: 'blend',
    id: 'mainnet-series-4',
    name: 'Series 4',
    durationLabel: '60 Days',
    network: 'mainnet',
    expiry: 1801246835, // 2027-01-29 18:20:35 UTC
    maturityDate: 'Jan 29, 2027',
    fixedAprPct: 3.0,
    depositCapUsdc: 50,
    ptCode: 'SPLDPT4',
    description: '60-day mainnet series backed by Blend FixedV2 and Circle USDC. Matures Jan 29, 2027; PT and vault receipts redeem at par after maturity.',
    contracts: {
      sr: 'CC6JYHXTKPH6K4NO2RG7DDQHGHJ5HTNXUFGA2X2T6SI5T3F5ABKJHEIO',
      strategy: 'CDRUNTUZS6X3DZDPSQAMQNNMW3WN3ITPDCMMT2645YRZYUI6AC2PWRE6',
      yieldEngine: 'CAL4EGYMVJ45ODTTFQIGGLAMFQ5OF6YLCNKOKMEGHC5N7KWR6AGDBMTK',
      market: 'CD5PCNVOWJPXHDCCV5EG2YUUMGQW5QCQNASHPX5SVUPJJ6GQNVKCW3P2',
      vault: 'CBJJJMYDUXH7V6CNJ5VDNSCZO4TLCRDKLRKAZMKC4YOCZZU47NARVCQU',
      router: 'CDGSRLSAA4LB4HG4OZCGRBJW6MC3MNJTFVTXL7TTFWM67CAXR2OSVT43',
      pt: 'CCQPF4AKZOEFMN373OLZNRMQFOBTFSNMLU2KVU5BTMGDONGSEGQUYOJP',
      ptAsset: 'SPLDPT4:GD5JEQX3M54O6ASPXXJ5W5T6ER3LBWTDXVNWJGYKP2PUBIKZ3JGZTDY6',
      usdc: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
    },
  },
  {
    source: 'blend',
    id: 'mainnet-series-3',
    name: 'Series 3',
    durationLabel: '30 Days',
    network: 'mainnet',
    expiry: 1798393289, // 2026-12-27 17:41:29 UTC
    maturityDate: 'Dec 27, 2026',
    fixedAprPct: 3.0,
    depositCapUsdc: 50,
    ptCode: 'SPLDPT3',
    description: '30-day mainnet series backed by Blend FixedV2 and Circle USDC. Matures Dec 27, 2026; PT and vault receipts redeem at par after maturity.',
    contracts: {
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
  {
    source: 'blend',
    id: 'mainnet-series-2',
    name: 'Series 2',
    durationLabel: '15 Days',
    network: 'mainnet',
    expiry: 1793056349, // 2026-10-26 23:12:29 UTC
    maturityDate: 'Oct 26, 2026',
    fixedAprPct: 3.0,
    depositCapUsdc: 160,
    ptCode: 'SPLDPT',
    description: '15-day mainnet series backed by Blend FixedV2 and Circle USDC. Matured Oct 26, 2026: PT and vault receipts redeem at par.',
    contracts: {
      sr: 'CDTAPBUE2JWXT4F3PTAFQRYTLC6IF4K736ISGIFNLJQBC7AWAHPU6HWM',
      strategy: 'CDD2HYLUHT2HWI2L2ZMYM4NYPFDZMYDDMYH2V6ZOE32G6KFZMQKKKA24',
      yieldEngine: 'CAALMLLE4COVQE33RTZOKKFJ3FYEAOONOAGKOUST26P23FE4HX5Q7XZB',
      market: 'CC7UQOKGYQLYZY4RALIAPBA4IH2TOMEJENQ6OWWIOSTTUDRZ5VYUERIW',
      vault: 'CA6TSYNLREIBJP37MD6LUPXKXHC6WB5ZK6YD3PTCQUDZ7XDJUD7AN66C',
      router: 'CASPAY3DKWQQSZORJVEF44576OK3DODYOZQ74R4NLZT2YTVBNTO7RQNW',
      pt: 'CALAMDCCXSBWPJWOKUH6CHVVQMBPLJBUU4GVPETHY2FLNZGXFI2FNYUB',
      ptAsset: 'SPLDPT:GBBRKYFRHSDUQ3YQRIFR42GZ4OKFMVKCZN7JYFPESVNSRU3WEE4JPI7Q',
      usdc: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
    },
  },
  {
    source: 'blend',
    id: 'mainnet-series-1',
    name: 'Series 1',
    durationLabel: '30 Days',
    network: 'mainnet',
    expiry: 1790809749, // 2026-09-30 23:09:09 UTC
    maturityDate: 'Sep 30, 2026',
    fixedAprPct: 3.0,
    depositCapUsdc: 50,
    ptCode: 'SPLDPT',
    description: 'Inaugural 30-day mainnet series. Matured on Sep 30, 2026. PT and Vault receipts redeemable 1:1 at par.',
    contracts: {
      sr: 'CCOZ2JGQAPLUOG5RVU3TLPGSS7WA356BWCOEWFBJU44DKHDRZTQPABBS',
      strategy: 'CAJKHGY3J2XSZHI3TFDFMXJ2GDFFUPUPPTUOP6UOBHSY6FW66J6YYBP7',
      yieldEngine: 'CDILIYN4IXUL5H7PJ4TW3GLZ2U6LIZYX35SNN4BGYZWPIXFLJZEFMRLP',
      market: 'CDRQJ7EYKTJV3W4BE2U4HIAWSVZB675MHTCBDGCXMKVR5VCURMNSEZ7O',
      vault: 'CDNRQ4YLW4RA4LB4J4M5S3X4SEXXR3Z6TR7336VKOG3FPX3PBFAMVZ6P',
      router: 'CB7O72TTK7OISNS53HXTLCZ2EAY2F5KKYBPGI7ADSIX5KMPGVVDXAALN',
      pt: 'CBGA2TFTSF236VYPI5TVYQ2Z53DKD6LQHIR5DCGKSNIUJ4NAPNBI6VJM',
      ptAsset: 'SPLDPT:GDNSUOHJIWYXX6HC6ZVDJNLSIBLZMLJYBG7NAN2CRUSXOG4FIDAOH5KN',
      usdc: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
    },
  },
  {
    source: 'blend',
    id: 'mainnet-demo',
    name: 'Demo 90M',
    durationLabel: '90 Minutes',
    network: 'mainnet',
    expiry: 1788237872, // 2026-09-01 04:44:32 UTC
    maturityDate: 'Sep 01, 2026',
    fixedAprPct: 3.0,
    depositCapUsdc: 20,
    ptCode: 'SPLDPTD',
    description: 'Fast-lifecycle 90-minute demo series deployed on mainnet. Matured on Sep 01, 2026.',
    contracts: {
      sr: 'CAC5KUVAJENSRWLXH56JYKATIPLQPBYPABRGQERYQWZD4LNAHJZCRFQA',
      strategy: 'CDWLAKWQ3OEIBRHNUN3KHS2WS7SCJF7RY372ZLUQFKJKU4H7XTJKKWTI',
      yieldEngine: 'CDAQBKP2AAJJPHAHAUDDLNHIWIVTTWAE3VOKPAWLS3LJCIZHHH6D7P7P',
      market: 'CDBVFJ4JAF7EPA4Y54FZKBOEU2WJV5VRJGSZP7JMZHYDQV7S7IPGBSNQ',
      vault: 'CBBHJYH4I2IEJINCOAVUE3NRLVLMAXCYKKCCT3APV6D5KG32XJLG37WQ',
      router: 'CBZSOMWSXLNVGU6NXME6TLQUGGWHIE4SEWP2PMEJH5GVX7YN5U2VAOGZ',
      pt: 'CBYMGIRO4VTTMWRN7G44GLEFPC2QXRWIVVGLBYOX2QW5WLBD34UMMRUY',
      ptAsset: 'SPLDPTD:GBNXYAM46QXDKPWKHJLONJQFJJMYOAXCHOPL7G344OIKPGSTVD4FPP7P',
      usdc: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
    },
  },

  // ── Testnet Series ────────────────────────────────────────────────────────
  {
    // Deployed 2026-11-24 for a quick full-lifecycle test. Record: contract/spield/scripts/deploy_sr_testnet_10m.state
    source: 'blend',
    id: 'testnet-10min',
    name: 'Testnet 10-Min',
    durationLabel: '10 Minutes',
    network: 'testnet',
    expiry: 1795538384, // 2026-11-24 16:39:44 UTC
    maturityDate: 'Nov 24, 2026',
    fixedAprPct: 3.0,
    depositCapUsdc: 500,
    ptCode: 'SPLD10M',
    description: 'Throwaway 10-minute Stellar Testnet series against the Blend TestnetV2 pool, for walking a full deposit, maturity and redeem cycle quickly.',
    contracts: {
      sr: 'CCQ7HABRR6DV5RQAG76AY6ZVXZG3DAPK37UK5VL5I7KONT2MNYGLXEZT',
      strategy: 'CB46SJUM5TWSXL3YAGQ5R6PAVHESYRAFZH5VUVSBP2LNOJUOQHJQFWG5',
      yieldEngine: 'CBOOZ5BFDWDFYHLKJNS6XFJD33GJN6SGQL4XF26723VDLAGHFORMHWBD',
      market: 'CCTEBXQZRLQAMQ7TVLL3IZAVMXMYSDIQUFAFOCTKPGT4VXHQURNAJCRR',
      vault: 'CBCNQ6HFTNK2Y7UZT73G2NNVROXI2LAU7EYSQXOZEKOXCBLZWHMFKP3P',
      router: 'CAU3QPTRPJ7RK7CMYYUL2GXL46K5AN6OLGZYGAC5AV2PEWGOZR5VM6LZ',
      pt: 'CAOBFQ67V6QD2GL47K5GOMW7C25Z5RSYGSLFPY76HMRFVYGH4X3SZQSL',
      ptAsset: 'SPLD10M:GAERQZAD7IMV7BI3E6FZDB4JFUWC4WIXD6DPHHBKGD4OTAVSS5MCCGUT',
      usdc: 'CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU',
    },
  },
  {
    // Deployed 2026-11-24. Record: contract/spield/scripts/deploy_sr_testnet_blend2d.state
    source: 'blend',
    id: 'testnet-series-3',
    name: 'Testnet Series 3',
    durationLabel: '2 Days',
    network: 'testnet',
    expiry: 1795687988, // 2026-11-26 10:13:08 UTC
    maturityDate: 'Nov 26, 2026',
    fixedAprPct: 3.0,
    depositCapUsdc: 500,
    ptCode: 'SPLDB2D',
    description: 'Short 2-day Stellar Testnet series against the Blend TestnetV2 pool, for walking a full deposit, maturity and redeem cycle.',
    contracts: {
      sr: 'CAFX7CYIXK2H5D5V4OBNPWEVGPR4EAPSUDBG23EABTWSTWKN73TMDTHQ',
      strategy: 'CCI3WDY6M3Y7UCKQEESEIFVWWD3LVEEAW2PLPH2CMUDZQIL4XZQDSU34',
      yieldEngine: 'CAHBB37TRRDAVWVL5FJZUODV7UAJRMS5W4XJAAJSH7DLJHYNX5XAMERP',
      market: 'CDCGOQWMD23CDL4XUEKYQRJONAMRO6UJTWFTOXHBBYYKWXUJI7NE7YPC',
      vault: 'CCTFFRVQKCHG2P62DKJMVDJ57PINHQA4ZK2H3AOJDWOXX3WA7NB5JPEQ',
      router: 'CAYS7LWTHNM7SWVOI2AB2SC75T2EPI3CXO56R3R3PVNJSZJDMMZUT32Q',
      pt: 'CBNAINQ2PCBPLIGSOIJXPHEJTDEHNWR5VQ5TD2FTHKL3UCPEXMDMLOR2',
      ptAsset: 'SPLDB2D:GCOUY56V4RJH5XD77VDSGB4VVTYO7NDYPVH2T4UGR2D6V4VEBYGD3A6O',
      usdc: 'CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU',
    },
  },
  {
    source: 'blend',
    id: 'testnet-series-2',
    name: 'Testnet Series 2',
    durationLabel: '90 Days',
    network: 'testnet',
    expiry: 1795384166, // 2026-11-22 21:49:26 UTC
    maturityDate: 'Nov 22, 2026',
    fixedAprPct: 5.0,
    depositCapUsdc: 100,
    ptCode: 'SPLDPT5',
    description: 'Stellar Testnet Series 2 against Blend TestnetV2 pool.',
    contracts: {
      sr: 'CDL44OYHVIZQSQZOPC7P5YWCKPWYAI7LYT62RROKOSVIXFU43YOJ7IF2',
      strategy: 'CCC7C4RGNRHSIHCW4FI2FFEVA5BM5NCLKHM3TK3YA5WR4DDMLGRLJT4Q',
      yieldEngine: 'CDR4LNBYRPNCKXVMJEJ3XMSGEBRLABDSNBY5W327LT2E65MCCWFHS5ZB',
      market: 'CAFY2E5GSDNGL3UCYP7JZ2VZHVR2VHAVX5J3M7SBMA4KZUHRFHV4A74Z',
      vault: 'CAHWXX7DQKAJ733SL7U7IHDG5JHGKIW74JN23AY2WQDESQSV4BW2VBHV',
      router: 'CDHCUCFWF4C2UMWTTMSYBSS46KHDHJR64CAYKPYZJLXJDCRYOX64R4BK',
      pt: 'CCEJSM4TFAKQ4F5XCMRRRAFHT2DYAXXX5IZMK4MX4SH6M4VT5ZO75S3K',
      ptAsset: 'SPLDPT5:GCCDH7PSRAB6SKZPKBGTJYKKUCPSR3SNI3GCCFLTHR2Z6E6ASN5EEAYX',
      usdc: 'CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU',
    },
  },
  {
    source: 'blend',
    id: 'testnet-series-1',
    name: 'Testnet Series 1',
    durationLabel: '30 Days',
    network: 'testnet',
    expiry: 1790696291, // 2026-09-29 15:38:11 UTC
    maturityDate: 'Sep 29, 2026',
    fixedAprPct: 3.0,
    depositCapUsdc: 200,
    ptCode: 'SPLDPT7',
    description: 'Stellar Testnet Series 1. Matured on Sep 29, 2026. PT & Vault receipts redeemable at par.',
    contracts: {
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
];

/** Check if a series has reached its expiry timestamp */
export const isSeriesEnded = (
  series: SeriesConfig,
  nowSecs: number = Math.floor(Date.now() / 1000),
): boolean => {
  return nowSecs >= series.expiry;
};

/** Get the dynamic status of a series */
export const getSeriesStatus = (
  series: SeriesConfig,
  nowSecs: number = Math.floor(Date.now() / 1000),
): SeriesStatus => {
  return isSeriesEnded(series, nowSecs) ? 'ended' : 'live';
};

/** Filter series by network */
export const getSeriesForNetwork = (network: NetworkKey): SeriesConfig[] => {
  return ALL_SERIES.filter((s) => s.network === network);
};

/** Get a series by its ID */
export const getSeriesById = (id: string): SeriesConfig | undefined => {
  return ALL_SERIES.find((s) => s.id === id);
};

/**
 * Returns default series ID for the network: the live Blend series with the most time left,
 * falling back to the newest registered one (`mainnet-series-2` / `testnet-series-3`) when every
 * series has ended. `isDemo` pins mainnet to the demo series.
 */
export const getDefaultSeriesId = (network: NetworkKey, isDemo: boolean = false): string => {
  if (network === 'mainnet' && isDemo) return 'mainnet-demo';
  // The live Blend series with the most time left, so a newly registered series takes over by
  // itself and nobody lands on an ended one while a live one exists. The demo series is never a
  // candidate: it is a throwaway deployment, reachable only through `VITE_MAINNET_DEMO`.
  const now = Math.floor(Date.now() / 1000);
  const live = ALL_SERIES
    .filter((s) => s.network === network && s.source === 'blend' && s.id !== 'mainnet-demo' && s.expiry > now)
    .sort((a, b) => b.expiry - a.expiry)[0];
  return live?.id ?? (network === 'mainnet' ? 'mainnet-series-2' : 'testnet-series-3');
};

