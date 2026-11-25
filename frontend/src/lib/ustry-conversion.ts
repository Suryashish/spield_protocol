import {
  Asset,
  BASE_FEE,
  Horizon,
  Networks,
  Operation,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import {
  getActiveSeriesId,
  getActiveSeriesRevision,
  getSeriesById,
  NETWORK,
  NETWORK_KEY,
  type NetworkKey,
} from './config';
import { signWithWallet } from './stellar';
import { quantity, units, type Observation } from './ustry';

/**
 * Everything the USDC <-> USTRY conversion needs per network. The swap itself is a plain Stellar
 * DEX path payment signed by the user's wallet, so neither network needs an Etherfuse account,
 * API key or KYC; the profile only pins which assets and which price bounds are acceptable.
 */
export type ConversionProfile = {
  network: NetworkKey;
  passphrase: string;
  horizonUrl: string;
  /** Genuine USTRY issuer. Horizon lists many spoof issuers for the same code. */
  ustryIssuer: string;
  /** USDC assets the user may pay with or receive, first is the default. `short` names the
   *  asset inside sentences; `label` is the picker entry. */
  usdc: { issuer: string; label: string; short: string }[];
  /** The only asset a route may pass through on its single intermediate hop. */
  hopIssuer: string;
  /** Worst acceptable route price against NAV, in basis points. */
  maxNavDeviationBps: bigint;
  /** Minimum output as a share of the quote, in basis points (9900 = 1% slippage). */
  minOutBps: bigint;
  /** Name of the network's fee asset in user-facing copy. */
  feeAssetLabel: string;
};

export const CONVERSION_PROFILES: Record<NetworkKey, ConversionProfile> = {
  testnet: {
    network: 'testnet',
    passphrase: Networks.TESTNET,
    horizonUrl: 'https://horizon-testnet.stellar.org',
    ustryIssuer: 'GC3CW7EDYRTWQ635VDIGY6S4ZUF5L6TQ7AA4MWS7LEQDBLUSZXV7UPS4',
    // Circle's test USDC only. The sandbox USTRY book trades only against it. GATAL (the Blend
    // testnet asset, which Blend keeps using) has no USTRY market and reached it only through a
    // GATAL/Circle pool that was about 60x off on 2026-11-15, so it is not offered here.
    usdc: [
      {
        issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
        label: 'Circle test USDC',
        short: 'Circle test USDC',
      },
    ],
    hopIssuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    // Thin sandbox books: a wide bound, and the 1% slippage the app has always used.
    maxNavDeviationBps: 200n,
    minOutBps: 9900n,
    feeAssetLabel: 'test XLM',
  },
  mainnet: {
    network: 'mainnet',
    passphrase: Networks.PUBLIC,
    horizonUrl: 'https://horizon.stellar.org',
    // Etherfuse's issuer (home domain etherfuse.com); its SAC is CBLV4ATS…OPNUR.
    ustryIssuer: 'GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC',
    usdc: [
      {
        issuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
        label: 'USDC · Circle',
        short: 'USDC',
      },
    ],
    hopIssuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
    // The mainnet USTRY/USDC book trades within a few bps of NAV (checked 2026-11-13: +2.4 bps
    // at 1,000 USDC, +4.5 bps at 50,000). The bound still has to absorb the RedStone feed's
    // 0.1% deviation trigger, and it keeps stale far-off-market asks (one sits at ~106.7 USDC)
    // from ever filling.
    maxNavDeviationBps: 50n,
    minOutBps: 9950n,
    feeAssetLabel: 'XLM',
  },
};

/** The profile for the network this build targets. */
export const CONVERSION: ConversionProfile = CONVERSION_PROFILES[NETWORK_KEY];
export const USTRY_ISSUER = CONVERSION.ustryIssuer;
/** Slippage limit shown to users, as a percentage string. */
export const SLIPPAGE_LABEL = `${Number(10_000n - CONVERSION.minOutBps) / 100}%`;
/** @deprecated testnet-only names, kept for existing tests and scripts. GATAL is not a USTRY
 *  conversion asset any more; tests use it to prove it is refused. */
export const CIRCLE_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
export const GATAL_ISSUER = 'GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56';
const horizon = new Horizon.Server(NETWORK.horizonUrl);
export const swapAsset = (code: 'USTRY' | 'USDC', issuer: string) => new Asset(code, issuer);
export type ConversionQuote = {
  source: Asset;
  destination: Asset;
  amount: bigint;
  output: bigint;
  minimum: bigint;
  path: Asset[];
  expires: number;
  seriesId: string;
  revision: number;
  wallet: string;
  /** Set when the quote was bounded by a NAV older than the series' freshness limit (exits only):
   *  how old that NAV is, in seconds. Undefined when the NAV was fresh. */
  navStaleSecs?: number;
};
/** The most one DEX conversion takes, in whole units of the asset being sold. */
export const MAX_CONVERSION_UNITS = 1_000;
const MAX_CONVERSION = BigInt(MAX_CONVERSION_UNITS) * 10_000_000n;
/** Refuses to run when the build's passphrase is not the one this profile was written for, so a
 *  misconfigured `VITE_NETWORK_PASSPHRASE` can never sign a testnet asset on mainnet or back. */
function networkGuard() {
  if (NETWORK.passphrase !== CONVERSION.passphrase)
    throw new Error(`USTRY conversion is misconfigured for ${NETWORK.name}.`);
}
function allowed(a: Asset) {
  return (
    (a.code === 'USTRY' && a.issuer === CONVERSION.ustryIssuer) ||
    (a.code === 'USDC' && CONVERSION.usdc.some((u) => u.issuer === a.issuer))
  );
}
/** The USTRY a conversion buys must be the exact token the series accepts as its asset. */
function seriesAssetGuard(seriesId: string) {
  const series = getSeriesById(seriesId);
  const ustry = new Asset('USTRY', CONVERSION.ustryIssuer);
  if (
    !series?.ustry ||
    series.network !== NETWORK_KEY ||
    series.ustry.asset !== ustry.contractId(CONVERSION.passphrase)
  )
    throw new Error('This series does not accept the USTRY asset this conversion trades.');
}
/** Widest acceptable gap between the route price and NAV, in basis points, on either side. */
export const MAX_NAV_DEVIATION_BPS = CONVERSION.maxNavDeviationBps;

/** What to suggest when a route is refused: the default USDC when the user picked another one,
 *  otherwise a smaller amount. */
function routeHint(usdcIssuer?: string) {
  const preferred = CONVERSION.usdc[0];
  return usdcIssuer && usdcIssuer !== preferred.issuer
    ? `Switch to ${preferred.short}.`
    : 'Try a smaller amount or retry later.';
}

/** Throws when a quote prices USTRY more than the bound away from `nav` (8 decimals, USD).
 *  The app's slippage minimum only protects against movement away from the quote itself; this
 *  protects against a quote that is wrong to begin with. Both sides are bounded:
 *  - worse than NAV (paying more, or receiving less) costs the user directly;
 *  - better than NAV means a broken market, not a bargain. A buy there mints PT face at the
 *    series NAV for far less USDC (about 70x on the 2026-11-15 GATAL route) and lets one wallet
 *    fill the whole deposit cap, and the matching exit through the same market then fails. */
export function assertNavBound(
  source: Asset,
  amount: bigint,
  output: bigint,
  nav: bigint,
  usdcIssuer?: string,
  /** A stale NAV only ever lags the true one (NAV rises), so a sale above it is the benign side
   *  and is not refused as a broken market. */
  staleNav = false,
) {
  if (nav <= 0n) throw new Error('USTRY NAV is unavailable, so this quote cannot be checked.');
  const buying = source.code === 'USDC';
  // USD per USTRY implied by the route, at 8 decimals (both legs use 7).
  const implied = buying ? (amount * 100_000_000n) / output : (output * 100_000_000n) / amount;
  const above = implied * 10_000n > nav * (10_000n + MAX_NAV_DEVIATION_BPS);
  const below = implied * 10_000n < nav * (10_000n - MAX_NAV_DEVIATION_BPS);
  if (!above && !below) return;
  if (staleNav && !buying && above) return;
  const pct = Number(((above ? implied - nav : nav - implied) * 10_000n) / nav) / 100;
  const price = `$${(Number(implied) / 1e8).toFixed(4)} per USTRY, ${pct.toFixed(2)}% ${above ? 'above' : 'below'} the $${(Number(nav) / 1e8).toFixed(4)} NAV`;
  // Harmful side: buying above NAV, selling below it.
  if (buying ? above : below)
    throw new Error(`This route ${buying ? 'charges' : 'pays'} ${price}. ${routeHint(usdcIssuer)}`);
  throw new Error(
    `This route prices USTRY at ${price}. A price that far from NAV means the market for this USDC asset is broken, so the quote is refused. ${routeHint(usdcIssuer)}`,
  );
}
/** Future skew tolerated on a NAV timestamp, the same allowance the series contract uses. */
const NAV_FUTURE_SKEW_SECS = 60;

/** The NAV is missing, stale or future-dated. Exits can still pay out in USTRY; only the USDC
 *  conversion has to wait for the feed. */
export class NavUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NavUnavailableError';
  }
}

/** Throws unless the NAV is positive, not future-dated and no older than `maxAge` seconds.
 *  A stale NAV is not a safe yardstick for a live quote: the feed may have stopped while the
 *  issuer's NAV, and the market with it, moved on. */
export function assertNavFresh(nav: Observation | null, maxAge: number, nowSecs = Date.now() / 1000) {
  if (!nav || nav.price <= 0n)
    throw new NavUnavailableError('USTRY NAV is unavailable, so this quote cannot be checked.');
  const at = Number(nav.timestamp);
  if (at > nowSecs + NAV_FUTURE_SKEW_SECS)
    throw new NavUnavailableError('USTRY NAV is timestamped in the future, so this quote cannot be checked.');
  const age = nowSecs - at;
  if (age > maxAge)
    throw new NavUnavailableError(
      `USTRY NAV is ${(age / 3600).toFixed(1)}h old (limit ${(maxAge / 3600).toFixed(0)}h). Conversion resumes when the NAV feed updates.`,
    );
}

/** True when the NAV is positive and not future-dated, but older than `maxAge` seconds. This is
 *  the one failure a USTRY to USDC exit may proceed through: the series' own exits never read the
 *  oracle, NAV only rises, and the last known value is a conservative bound for a sale. */
export function navIsStale(nav: Observation | null, maxAge: number, nowSecs = Date.now() / 1000): boolean {
  if (!nav || nav.price <= 0n) return false;
  const at = Number(nav.timestamp);
  return at <= nowSecs + NAV_FUTURE_SKEW_SECS && nowSecs - at > maxAge;
}
/** One line for the screens that show a stale-NAV exit quote. */
export const staleNavNote = (secs: number) =>
  `The NAV feed is ${(secs / 3600).toFixed(1)}h old. Selling USTRY still works: the price is checked against the last known NAV, which only rises, so the check is conservative.`;

/** Smallest output that still prices USTRY within the NAV bound, rounded up. Used as a floor
 *  for the on-chain minimum, so a fill can never land outside the bound even after slippage. */
export function navFloor(source: Asset, amount: bigint, nav: bigint): bigint {
  const ceil = (n: bigint, d: bigint) => (n + d - 1n) / d;
  return source.code === 'USDC'
    ? ceil(amount * 100_000_000n * 10_000n, nav * (10_000n + MAX_NAV_DEVIATION_BPS))
    : ceil(amount * nav * (10_000n - MAX_NAV_DEVIATION_BPS), 100_000_000n * 10_000n);
}

/**
 * The series a conversion is for, named explicitly instead of through the UI's active selection.
 * A cross-chain journey resumes later, perhaps while another series is selected, so it quotes
 * against the contract ids it stored when it started. `asset` is the series' USTRY SAC.
 */
export type ConversionSeries = { network: NetworkKey; asset: string; maxAge: number };

/** A quote from the series-explicit core: everything `ConversionQuote` has except the UI's
 *  selection stamp (`seriesId`, `revision`). */
export type UstryConversionQuote = Omit<ConversionQuote, 'seriesId' | 'revision'>;

/** Refuses a series that is not on this build's network or whose asset is not genuine USTRY. */
function explicitSeriesGuard(series: ConversionSeries) {
  networkGuard();
  const ustry = new Asset('USTRY', CONVERSION.ustryIssuer);
  if (series.network !== NETWORK_KEY || series.asset !== ustry.contractId(CONVERSION.passphrase))
    throw new Error('This series does not accept the USTRY asset this conversion trades.');
}

/**
 * The quote rules every USDC <-> USTRY conversion follows, for a series named by its contracts:
 * only the profile's assets and single USDC hop; a fresh NAV for an entry (a stale one is allowed
 * for a USTRY sale, bounded by the last known value); the NAV deviation bound on both sides; the
 * per-transaction cap; and an on-chain minimum that is the tighter of the slippage limit and the
 * NAV bound. `conversionQuote` (the UI) and the cross-chain journeys both quote through this.
 */
async function quoteCore(
  wallet: string,
  maxAge: number,
  source: Asset,
  destination: Asset,
  amount: bigint,
  navObservation: Observation | null,
  nowSecs: number,
  /** Runs after the checks that need no network read, before the route is fetched. */
  afterChecks?: () => void,
): Promise<UstryConversionQuote> {
  // Entries need a fresh NAV. A sale of USTRY (an exit) goes ahead on a stale one, bounded by the
  // last known value, because the contracts' exits never read the oracle.
  const staleExit = source.code === 'USTRY' && navIsStale(navObservation, maxAge, nowSecs);
  if (!staleExit) assertNavFresh(navObservation, maxAge, nowSecs);
  const navStaleSecs = staleExit
    ? Math.max(0, Math.floor(nowSecs - Number(navObservation!.timestamp)))
    : undefined;
  const nav = navObservation!.price;
  afterChecks?.();
  if (!allowed(source) || !allowed(destination) || source.equals(destination))
    throw new Error('Select a supported asset pair.');
  if (amount <= 0n) throw new Error('Enter an amount greater than zero.');
  if (amount > MAX_CONVERSION)
    throw new Error(
      `A DEX conversion is capped at ${MAX_CONVERSION_UNITS.toLocaleString('en-US')} ${source.code} per transaction. Enter ${MAX_CONVERSION_UNITS.toLocaleString('en-US')} or less, or convert in several steps.`,
    );
  const response = await horizon.strictSendPaths(source, units(amount), [destination]).call();
  const routes = response.records.filter(
    (r) =>
      r.source_asset_code === source.code &&
      r.source_asset_issuer === source.issuer &&
      r.destination_asset_code === destination.code &&
      r.destination_asset_issuer === destination.issuer &&
      quantity(r.source_amount) === amount &&
      r.path.length <= 1 &&
      r.path.every((p) => p.asset_code === 'USDC' && p.asset_issuer === CONVERSION.hopIssuer),
  );
  routes.sort((a, b) => (quantity(a.destination_amount) > quantity(b.destination_amount) ? -1 : 1));
  const best = routes[0];
  if (!best)
    throw new Error(
      `No executable ${NETWORK_KEY === 'testnet' ? 'sandbox ' : ''}liquidity for this pair and amount. Try a smaller amount or retry later.`,
    );
  const output = quantity(best.destination_amount);
  assertNavBound(
    source,
    amount,
    output,
    nav,
    (source.code === 'USDC' ? source : destination).issuer,
    staleExit,
  );
  // The minimum is the tighter of the slippage limit and the NAV bound, so the worst fill the
  // chain can accept is at most MAX_NAV_DEVIATION_BPS from NAV, not that plus the slippage.
  // At the exact edge of the bound, rounding can put the floor one unit above the quote; the
  // quote already passed the bound, so the minimum is then the quote itself.
  const floor = navFloor(source, amount, nav);
  const slippage = (output * CONVERSION.minOutBps) / 10000n;
  const minimum = floor > slippage ? (floor < output ? floor : output) : slippage;
  if (minimum <= 0n) throw new Error('Quoted output is too small.');
  return {
    source,
    destination,
    amount,
    output,
    minimum,
    path: best.path.map((p) => new Asset(p.asset_code!, p.asset_issuer!)),
    expires: Date.now() + 30_000,
    wallet,
    navStaleSecs,
  };
}

/** The UI's quote: the core rules, for the ACTIVE series, refused if the selection changes. */
export async function conversionQuote(
  wallet: string,
  seriesId: string,
  source: Asset,
  destination: Asset,
  amount: bigint,
  navObservation: Observation | null,
): Promise<ConversionQuote> {
  networkGuard();
  seriesAssetGuard(seriesId);
  const maxAge = getSeriesById(seriesId)!.ustry!.maxAge;
  let revision = 0;
  const core = await quoteCore(wallet, maxAge, source, destination, amount, navObservation, Date.now() / 1000, () => {
    revision = getActiveSeriesRevision();
  });
  if (getActiveSeriesId() !== seriesId || getActiveSeriesRevision() !== revision)
    throw new Error('Series changed while quoting.');
  return { ...core, seriesId, revision };
}

/**
 * The same quote for a series named by its stored contracts, independent of the UI selection
 * (cross-chain journeys, and the previews that set them up). Same assets, NAV freshness and bound,
 * cap and minimum as `conversionQuote`.
 */
export async function quoteUstryConversion(
  wallet: string,
  series: ConversionSeries,
  source: Asset,
  destination: Asset,
  amount: bigint,
  navObservation: Observation | null,
  nowSecs = Date.now() / 1000,
): Promise<UstryConversionQuote> {
  explicitSeriesGuard(series);
  return quoteCore(wallet, series.maxAge, source, destination, amount, navObservation, nowSecs);
}

function checkQuote(q: ConversionQuote, wallet: string) {
  networkGuard();
  if (
    q.wallet !== wallet ||
    getActiveSeriesId() !== q.seriesId ||
    getActiveSeriesRevision() !== q.revision ||
    Date.now() > q.expires
  )
    throw new Error('Quote expired or selection changed. Get a new quote.');
}
export async function missingTrustlines(wallet: string, assets: Asset[]) {
  networkGuard();
  const account = await horizon.loadAccount(wallet);
  return assets.filter((a) => {
    const line = account.balances.find(
      (b) => 'asset_code' in b && b.asset_code === a.code && b.asset_issuer === a.issuer,
    );
    if (line && 'is_authorized' in line && !line.is_authorized)
      throw new Error(
        `${a.code} trustline needs issuer authorization. Contact the ${NETWORK_KEY === 'testnet' ? 'sandbox ' : ''}issuer.`,
      );
    return !line;
  });
}
export async function conversionBalance(wallet: string, asset: Asset): Promise<bigint> {
  networkGuard();
  const account = await horizon.loadAccount(wallet);
  const line = account.balances.find(
    (balance) =>
      'asset_code' in balance &&
      balance.asset_code === asset.code &&
      balance.asset_issuer === asset.issuer,
  );
  return line && !/^0(?:\.0+)?$/.test(line.balance) ? quantity(line.balance) : 0n;
}
async function signSubmit(
  wallet: string,
  tx: ReturnType<TransactionBuilder['build']>,
  guard: () => void,
  /** Called with the transaction hash right before it is submitted (never for a refused one). */
  onSubmitting?: (hash: string) => void,
) {
  guard();
  const { signedTxXdr, error } = await signWithWallet(tx.toXDR(), {
    networkPassphrase: CONVERSION.passphrase,
    address: wallet,
  });
  if (error) throw new Error(error.message || 'Wallet rejected transaction.');
  guard();
  const signed = TransactionBuilder.fromXDR(signedTxXdr, CONVERSION.passphrase);
  if (signed.hash().toString('hex') !== tx.hash().toString('hex'))
    throw new Error('Wallet changed the requested transaction.');
  onSubmitting?.(signed.hash().toString('hex'));
  const result = await horizon.submitTransaction(signed);
  if (!result.successful) throw new Error('Transaction did not succeed.');
  return { hash: result.hash };
}
export async function addConversionTrustlines(wallet: string, seriesId: string, assets: Asset[]) {
  const revision = getActiveSeriesRevision();
  networkGuard();
  const missing = await missingTrustlines(wallet, assets);
  if (!missing.length) throw new Error('Required trustlines already exist.');
  if (missing.some((a) => !allowed(a))) throw new Error('Unsupported trustline.');
  const account = await horizon.loadAccount(wallet);
  const builder = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: CONVERSION.passphrase,
  });
  missing.forEach((asset) => builder.addOperation(Operation.changeTrust({ asset })));
  return signSubmit(wallet, builder.setTimeout(180).build(), () => {
    if (getActiveSeriesId() !== seriesId || getActiveSeriesRevision() !== revision)
      throw new Error('Series changed.');
  });
}
export async function executeConversion(wallet: string, q: ConversionQuote) {
  checkQuote(q, wallet);
  return executeCore(wallet, q, () => checkQuote(q, wallet));
}

/**
 * Raised when Horizon refused a submitted swap outright (HTTP 400, e.g. `op_under_dest_min`):
 * the transaction did not apply and never will, so a retry cannot double-spend. Any other
 * failure after submission (a timeout) may still land within the transaction's 90 s window.
 */
export class SwapRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SwapRefusedError';
  }
}

/**
 * Execute a quote from `quoteUstryConversion` (cross-chain journeys): the same trustline, balance
 * and signed-hash checks as `executeConversion`, guarded by the network, the wallet and the
 * quote's expiry instead of the UI selection. `onSubmitting` gets the hash right before submission.
 */
export async function executeUstryConversion(
  wallet: string,
  q: UstryConversionQuote,
  onSubmitting?: (hash: string) => void,
) {
  const guard = () => {
    networkGuard();
    if (q.wallet !== wallet || Date.now() > q.expires)
      throw new Error('Quote expired or selection changed. Get a new quote.');
    if (!allowed(q.source) || !allowed(q.destination) || q.source.equals(q.destination))
      throw new Error('Select a supported asset pair.');
  };
  guard();
  try {
    return await executeCore(wallet, q, guard, onSubmitting);
  } catch (e) {
    const status = (e as { response?: { status?: number } } | null)?.response?.status;
    if (status === 400) {
      const codes = (e as { response?: { data?: { extras?: { result_codes?: unknown } } } }).response?.data?.extras?.result_codes;
      throw new SwapRefusedError(`The exchange refused the swap${codes ? ` (${JSON.stringify(codes)})` : ''}. Nothing was swapped.`);
    }
    throw e;
  }
}

async function executeCore(
  wallet: string,
  q: UstryConversionQuote,
  guard: () => void,
  onSubmitting?: (hash: string) => void,
) {
  if ((await missingTrustlines(wallet, [q.source, q.destination])).length)
    throw new Error('Add the exact source and destination trustlines first.');
  const account = await horizon.loadAccount(wallet);
  const balance = account.balances.find(
    (b) =>
      'asset_code' in b && b.asset_code === q.source.code && b.asset_issuer === q.source.issuer,
  );
  if (!balance || /^0(?:\.0+)?$/.test(balance.balance) || quantity(balance.balance) < q.amount)
    throw new Error('Insufficient source asset balance.');
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: CONVERSION.passphrase })
    .addOperation(
      Operation.pathPaymentStrictSend({
        source: wallet,
        destination: wallet,
        sendAsset: q.source,
        sendAmount: units(q.amount),
        destAsset: q.destination,
        destMin: units(q.minimum),
        path: q.path,
      }),
    )
    .setTimeout(90)
    .build();
  return signSubmit(wallet, tx, guard, onSubmitting);
}
