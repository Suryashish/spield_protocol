//! Tests run the **real** `spield-ustry-series`, `spield-ustry-nav` relay oracle and
//! `spield-rwa-token` claim tokens over a Stellar Asset Contract with clawback enabled (as genuine
//! USTRY is on both networks). Nothing on the value path is mocked except authorization in the
//! tests that say so.

extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, IssuerFlags, Ledger as _, MockAuth, MockAuthInvoke},
    token::StellarAssetClient,
    IntoVal,
};
use spield_rwa_token::ClaimTokenClient as FacadeClient;
use spield_ustry_nav::{UstryNav, UstryNavClient};
use spield_ustry_series::{Params as SeriesParams, UstrySeries, UstrySeriesClient};

const UNIT: i128 = 10_000_000;
const DAY: u64 = 86_400;
const YEAR: u64 = 365 * DAY;
const START: u64 = 1_800_000_000;
/// $1.08 at 8 decimals — roughly where mainnet USTRY trades.
const P0: i128 = 108_000_000;
/// NAV growth used by the world, bps/yr. Mainnet USTRY has run at ~3.6%.
const NAV_APY_BPS: i128 = 360;
const MAINNET_INSTRUCTIONS: i64 = 400_000_000;
const MAINNET_MEM_BYTES: i64 = 41_943_040;

const FEE_ROOT_010: i128 = SCALAR_12 / 1_000; // 0.10%/yr — recommended for USTRY
const APY_350: i128 = SCALAR_12 * 35 / 1_000; // 3.5%

// ------------------------------------------------------------------ world

struct World {
    env: Env,
    admin: Address,
    treasury: Address,
    asset: Address,
    nav: Address,
    series: Address,
    market: Address,
    expiry: u64,
}

fn code<T: core::fmt::Debug>(
    r: Result<T, Result<soroban_sdk::Error, soroban_sdk::InvokeError>>,
) -> u32 {
    match r {
        Err(Ok(e)) => e.get_code(),
        Err(Err(soroban_sdk::InvokeError::Contract(c))) => c,
        other => panic!("expected a contract error, got {other:?}"),
    }
}

impl World {
    fn new(term: u64) -> Self {
        Self::build(term, FEE_ROOT_010, APY_350, 2_000)
    }

    fn build(term: u64, ln_fee_root: i128, initial_apy: i128, treasury_bps: u32) -> Self {
        let w = Self::unbound(term);
        w.m().initialize(&w.series, &(40 * SCALAR_12), &ln_fee_root, &initial_apy, &treasury_bps);
        w
    }

    /// Series, tokens and market deployed; market not yet initialized.
    fn unbound(term: u64) -> Self {
        let env = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.mock_all_auths();
        env.cost_estimate().budget().reset_unlimited();
        env.ledger().set_timestamp(START);
        env.ledger().set_sequence_number(1_000);
        env.ledger().with_mut(|l| {
            l.min_persistent_entry_ttl = 500_000;
            l.min_temp_entry_ttl = 500_000;
            l.max_entry_ttl = 6_312_000;
        });
        let admin = Address::generate(&env);
        let sac = env.register_stellar_asset_contract_v2(admin.clone());
        sac.issuer().set_flag(IssuerFlags::ClawbackEnabledFlag);
        sac.issuer().set_flag(IssuerFlags::RevocableFlag);
        let asset = sac.address();
        let nav = env.register(
            UstryNav,
            (admin.clone(), admin.clone(), asset.clone(), P0, START, 60u64, 5_000u32),
        );
        let expiry = START + term;
        let series = env.register(
            UstrySeries,
            (
                admin.clone(),
                asset.clone(),
                nav.clone(),
                expiry,
                SeriesParams {
                    max_age: DAY,
                    grace: 7 * DAY,
                    max_apr_bps: 2_000,
                    cap: 10_000_000 * UNIT,
                    split_cap: 10_000_000 * UNIT,
                    window: 16,
                },
            ),
        );
        let mut t = std::vec::Vec::new();
        for kind in 0..3u32 {
            t.push(env.register(
                spield_rwa_token::ClaimToken,
                (
                    series.clone(),
                    kind,
                    soroban_sdk::String::from_str(&env, "Claim"),
                    soroban_sdk::String::from_str(&env, "CLM"),
                ),
            ));
        }
        UstrySeriesClient::new(&env, &series).bind_tokens(&t[0], &t[1], &t[2]);
        // A contract-address treasury can always receive USTRY (an account would need a trustline).
        let treasury = Address::generate(&env);
        let market = env.register(UstryMarket, (admin.clone(), treasury.clone()));
        Self { env, admin, treasury, asset, nav, series, market, expiry }
    }

    fn m(&self) -> UstryMarketClient<'_> {
        UstryMarketClient::new(&self.env, &self.market)
    }
    fn s(&self) -> UstrySeriesClient<'_> {
        UstrySeriesClient::new(&self.env, &self.series)
    }
    fn pt(&self) -> FacadeClient<'_> {
        FacadeClient::new(&self.env, &self.s().config().tokens.get(1).unwrap())
    }
    fn yt(&self) -> FacadeClient<'_> {
        FacadeClient::new(&self.env, &self.s().config().tokens.get(2).unwrap())
    }
    fn tok(&self) -> token::Client<'_> {
        token::Client::new(&self.env, &self.asset)
    }
    fn sac(&self) -> StellarAssetClient<'_> {
        StellarAssetClient::new(&self.env, &self.asset)
    }
    fn bal(&self, who: &Address) -> i128 {
        self.tok().balance(who)
    }
    fn user(&self, ustry: i128) -> Address {
        let u = Address::generate(&self.env);
        if ustry > 0 {
            self.sac().mint(&u, &ustry);
        }
        u
    }
    /// A user holding PT + YT from splitting `ustry`.
    fn user_with_py(&self, ustry: i128) -> (Address, i128) {
        let u = self.user(ustry);
        let face = self.s().deposit_split(&u, &ustry, &0);
        (u, face)
    }
    /// Seed the pool: split `split_ustry` for the PT leg, plus `side_ustry` raw.
    fn seed(&self, split_ustry: i128, side_ustry: i128) -> (Address, i128) {
        let lp = self.user(split_ustry + side_ustry);
        let face = self.s().deposit_split(&lp, &split_ustry, &0);
        let shares = self.m().add_liquidity(&lp, &face, &side_ustry, &0);
        (lp, shares)
    }
    fn std_seed(&self) -> (Address, i128) {
        self.seed(100_000 * UNIT, 100_000 * UNIT)
    }
    fn now(&self) -> u64 {
        self.env.ledger().timestamp()
    }
    /// NAV on the world's growth line at `t`.
    fn nav_at(t: u64) -> i128 {
        P0 + P0 * NAV_APY_BPS * (t - START) as i128 / (10_000 * YEAR as i128)
    }
    /// Move time forward without publishing (the feed goes stale after `max_age`).
    fn skip(&self, secs: u64) {
        let t = self.now() + secs;
        self.env.ledger().with_mut(|l| {
            l.timestamp = t;
            l.sequence_number += (secs / 5) as u32;
        });
    }
    fn publish(&self, price: i128) {
        UstryNavClient::new(&self.env, &self.nav).publish(&price, &self.now());
    }
    /// Advance `secs`, publishing the growth-line NAV every 12h like RedStone's heartbeat.
    fn advance(&self, secs: u64) {
        let end = self.now() + secs;
        while self.now() < end {
            let step = (end - self.now()).min(DAY / 2);
            self.skip(step);
            if step >= 60 {
                self.publish(Self::nav_at(self.now()));
            }
        }
    }
    fn mint_to(&self, who: &Address, ustry: i128) {
        self.sac().mint(who, &ustry);
    }
    /// USD face → USTRY at the series' stored factor (what `redeem` would pay).
    fn usd_to_ustry(&self, face: i128) -> i128 {
        face * self.s().state().factor / FACTOR_SCALE
    }
    fn pt_price_f(&self) -> f64 {
        self.m().pt_price() as f64 / SCALAR_12 as f64
    }
}

fn years(secs: u64) -> f64 {
    secs as f64 / YEAR as f64
}

// ===========================================================================
// initialization
// ===========================================================================

#[test]
fn initialize_discovers_pt_yt_asset_and_expiry_from_the_series() {
    let w = World::new(90 * DAY);
    let cfg = w.s().config();
    assert_eq!(w.m().pt_token(), cfg.tokens.get(1).unwrap());
    assert_eq!(w.m().yt_token(), cfg.tokens.get(2).unwrap());
    assert_eq!(w.m().asset_token(), w.asset);
    assert_eq!(w.m().expiry(), w.expiry);
    assert_eq!(w.m().series(), w.series);
    assert_eq!(w.m().version(), soroban_sdk::String::from_str(&w.env, "spield-ustry-market-0.4.0"));
}

#[test]
fn initialize_is_one_shot_and_bounded() {
    let w = World::unbound(90 * DAY);
    assert_eq!(
        code(w.m().try_initialize(&w.series, &(40 * SCALAR_12), &(MAX_LN_FEE_ROOT + 1), &APY_350, &0)),
        Error::FeeNotAllowed as u32
    );
    assert_eq!(
        code(w.m().try_initialize(&w.series, &(40 * SCALAR_12), &FEE_ROOT_010, &APY_350, &(MAX_TREASURY_FEE_SHARE_BPS + 1))),
        Error::FeeShareTooHigh as u32
    );
    assert_eq!(
        code(w.m().try_initialize(&w.series, &0, &FEE_ROOT_010, &APY_350, &0)),
        Error::InvalidAmount as u32
    );
    w.m().initialize(&w.series, &(40 * SCALAR_12), &FEE_ROOT_010, &APY_350, &0);
    assert_eq!(
        code(w.m().try_initialize(&w.series, &(40 * SCALAR_12), &FEE_ROOT_010, &APY_350, &0)),
        Error::AlreadyInitialized as u32
    );
}

#[test]
fn a_series_without_bound_tokens_is_refused() {
    let w = World::unbound(90 * DAY);
    let raw = w.env.register(
        UstrySeries,
        (
            w.admin.clone(),
            w.asset.clone(),
            w.nav.clone(),
            START + 30 * DAY,
            SeriesParams { max_age: DAY, grace: 7 * DAY, max_apr_bps: 2_000, cap: UNIT, split_cap: UNIT, window: 16 },
        ),
    );
    assert_eq!(
        code(w.m().try_initialize(&raw, &(40 * SCALAR_12), &FEE_ROOT_010, &APY_350, &0)),
        MarketError::SeriesNotBound as u32
    );
}

#[test]
fn the_mirrored_series_types_decode_the_real_series() {
    // If a field drifted, these cross-contract decodes would trap.
    let w = World::new(90 * DAY);
    let c = SeriesClient::new(&w.env, &w.series);
    assert_eq!(c.config().expiry, w.expiry);
    assert_eq!(c.state().factor, w.s().state().factor);
    assert_eq!(c.sync().high_water, P0);
    assert!(c.status().entry_open);
}

// ===========================================================================
// curve behaviour (same curve as srmarket, USTRY units)
// ===========================================================================

#[test]
fn any_seed_ratio_opens_the_pool_at_the_configured_rate() {
    let term = 90 * DAY;
    let target = (1.0f64 + 0.035).powf(-years(term));
    for (split, side) in [(100_000, 100_000), (200_000, 100_000), (100_000, 200_000)] {
        let w = World::new(term);
        w.seed(split * UNIT, side * UNIT);
        let p = w.pt_price_f();
        std::println!("seed {split}:{side} -> PT {p:.6} (target {target:.6})");
        assert!((p - target).abs() < 1e-6, "seed {split}:{side} opened at {p}");
        let apy = w.m().implied_apy() as f64 / SCALAR_12 as f64;
        assert!((apy - 0.035).abs() < 1e-9);
    }
}

#[test]
fn pt_converges_to_par_as_expiry_nears() {
    let term = 90 * DAY;
    let w = World::new(term);
    w.std_seed();
    let mut last = 0.0;
    for d in [0u64, 30, 60, 89] {
        if d > 0 {
            w.advance(DAY * d - (w.now() - START));
        }
        let p = w.pt_price_f();
        std::println!("day {d:>2} -> PT {p:.6}");
        assert!(p > last && p <= 1.0);
        last = p;
    }
    assert!(last > 0.9995, "PT within 5 bps of par a day out: {last}");
}

// ===========================================================================
// PT trading
// ===========================================================================

#[test]
fn buy_and_sell_pt_move_the_reserves_and_the_round_trip_loses() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let (pt0, as0) = w.m().reserves();
    let spend = 1_000 * UNIT;
    let t = w.user(spend);
    let quoted = w.m().quote_buy_pt(&spend);
    let pt_out = w.m().swap_exact_asset_for_pt(&t, &spend, &0, &0);
    assert_eq!(pt_out, quoted, "a synced quote is exact");
    assert_eq!(w.pt().balance(&t), pt_out);
    let fee1 = w.m().treasury_earned();
    let (pt1, as1) = w.m().reserves();
    assert_eq!(pt1, pt0 - pt_out);
    assert_eq!(as1, as0 + spend - fee1);
    // PT face exceeds the USD value of the USTRY spent ($1.08 each): it is bought at a discount.
    assert!(pt_out as f64 > spend as f64 * 1.08);

    let back = w.m().swap_exact_pt_for_asset(&t, &pt_out, &0, &0);
    assert!(back < spend, "round trip must lose: {back} vs {spend}");
    let (pt2, as2) = w.m().reserves();
    assert_eq!(pt2, pt0);
    assert_eq!(as2, as1 - back - (w.m().treasury_earned() - fee1));
}

#[test]
fn pt_bought_on_the_market_redeems_after_finalization_for_its_face_in_ustry() {
    let term = 30 * DAY;
    let w = World::new(term);
    w.std_seed();
    let spend = 1_000 * UNIT;
    let t = w.user(spend);
    let pt_out = w.m().swap_exact_asset_for_pt(&t, &spend, &0, &0);

    w.advance(term + DAY / 2); // a post-expiry sample proves the boundary
    let st = w.s().finalize();
    assert!(st.finalized);
    let paid = w.s().redeem(&t, &pt_out, &0);
    assert_eq!(paid, pt_out * st.factor / FACTOR_SCALE);
    // In USD at final NAV the PT buyer earned roughly the 3.5% they were quoted, less the fee.
    let usd_out = paid as f64 * (st.high_water as f64 / 1e8);
    let usd_in = spend as f64 * (P0 as f64 / 1e8);
    let realized = (usd_out / usd_in).powf(1.0 / years(term)) - 1.0;
    std::println!("PT quoted 3.500% -> realized {:.3}% over {term}s", realized * 100.0);
    assert!(realized > 0.030 && realized < 0.036, "realized {realized}");
}

// ===========================================================================
// YT trading
// ===========================================================================

#[test]
fn buying_yt_pays_only_the_yt_price_and_every_stroop_reconciles() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let n = 10_000 * UNIT;
    let quoted = w.m().quote_buy_yt(&n);
    assert!(quoted > 0);
    let max_in = quoted + 50 * UNIT;
    let u = w.user(max_in);
    let backing0 = w.s().state().backing;
    let (pt0, as0) = w.m().reserves();
    let tr0 = w.bal(&w.treasury);

    let paid = w.m().buy_yt_exact_out(&u, &n, &max_in, &0);
    assert_eq!(paid, quoted, "a synced quote is exact");
    assert_eq!(w.bal(&u), max_in - paid, "the over-authorization is refunded");
    let got = w.yt().balance(&u);
    assert!(got >= n && got <= n + 2, "at least the YT asked for, plus at most rounding: {got}");
    // The user paid a small fraction of the notional's value.
    assert!(paid * 50 < w.usd_to_ustry(n), "YT is a small slice of face: paid {paid}");

    let split = w.s().state().backing - backing0;
    let (pt1, as1) = w.m().reserves();
    let treasury = w.bal(&w.treasury) - tr0;
    // user + pool == what the series took + treasury. Exact.
    assert_eq!(paid + (as0 - as1), split + treasury);
    assert_eq!(pt1 - pt0, got, "the pool keeps exactly the PT matching the YT delivered");
    // Every unit of YT minted went to the buyer: none is stranded in the market.
    assert_eq!(w.yt().balance(&w.market), 0);
}

#[test]
fn a_yt_buy_prices_on_the_nav_its_own_split_folds() {
    let w = World::new(90 * DAY);
    w.std_seed();
    // A newer NAV sample is waiting; nothing has folded it yet.
    w.skip(DAY / 2);
    w.publish(World::nav_at(w.now()) + 50_000); // a visible step up
    let stored = w.s().state();
    let n = 10_000 * UNIT;
    let max_in = w.m().quote_buy_yt(&n) + 10 * UNIT;
    let u = w.user(max_in);
    let backing0 = stored.backing;
    let (pt0, as0) = w.m().reserves();
    let tr0 = w.bal(&w.treasury);

    let paid = w.m().buy_yt_exact_out(&u, &n, &max_in, &0);
    let after = w.s().state();
    assert!(after.factor < stored.factor, "the split folded the new sample");
    let got = w.yt().balance(&u);
    assert!(got >= n);
    // The larger face minted at the lower factor all went to the buyer, priced on the new factor.
    let split = after.backing - backing0;
    let (pt1, as1) = w.m().reserves();
    assert_eq!(pt1 - pt0, got);
    assert_eq!(paid + (as0 - as1), split + (w.bal(&w.treasury) - tr0), "exact conservation");
    assert_eq!(w.yt().balance(&w.market), 0);
    // A second, identical buy now has nothing to fold: its quote is exact again.
    let q = w.m().quote_buy_yt(&n);
    let u2 = w.user(q);
    assert_eq!(w.m().buy_yt_exact_out(&u2, &n, &q, &0), q);
}

#[test]
fn a_keeper_fold_while_the_market_is_idle_only_gives_the_buyer_more_yt_at_a_fair_price() {
    let w = World::new(90 * DAY);
    w.std_seed();
    // NAV rises and a keeper folds it while nobody trades: the market's cached factor is stale-high.
    let f_cached = w.s().state().factor; // what initialize cached; seeding does not move it
    w.advance(20 * DAY);
    let f_now = w.s().sync().factor;
    let n = 10_000 * UNIT;
    let quoted = w.m().quote_buy_yt(&n);
    // Sized at the cached factor, minted at the current one: face grows by exactly the NAV rise.
    let total = (n * f_cached + FACTOR_SCALE - 1) / FACTOR_SCALE;
    let expected_face = total * FACTOR_SCALE / f_now;
    assert_eq!(w.m().quote_buy_yt_face(&n), expected_face, "the app is told what it will receive");
    let u = w.user(quoted);
    let (pt0, as0) = w.m().reserves();
    let backing0 = w.s().state().backing;
    let tr0 = w.bal(&w.treasury);
    let paid = w.m().buy_yt_exact_out(&u, &n, &quoted, &0);
    assert_eq!(paid, quoted, "the quote mirrors the cached sizing exactly");
    let got = w.yt().balance(&u);
    std::println!("asked {n}, received {got} YT after 20 idle days");
    assert_eq!(got, expected_face, "received exactly the quoted face");
    assert!(got > n);
    let (pt1, as1) = w.m().reserves();
    assert_eq!(pt1 - pt0, got);
    let split = w.s().state().backing - backing0;
    assert_eq!(paid + (as0 - as1), split + (w.bal(&w.treasury) - tr0), "exact conservation");
    assert_eq!(w.yt().balance(&w.market), 0);
    // The trade refreshed the cache: the next quote asks for exactly n again.
    let q2 = w.m().quote_buy_yt(&n);
    let u2 = w.user(q2);
    w.m().buy_yt_exact_out(&u2, &n, &q2, &0);
    assert!(w.yt().balance(&u2) <= n + 2);
}

#[test]
fn yt_bought_on_the_market_earns_the_nav_growth() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let n = 10_000 * UNIT;
    let max_in = w.m().quote_buy_yt(&n) + UNIT;
    let u = w.user(max_in);
    let paid = w.m().buy_yt_exact_out(&u, &n, &max_in, &0);
    let held = w.yt().balance(&u);
    let f0 = w.s().state().factor;
    w.advance(90 * DAY - (w.now() - START) - 1);
    let f1 = w.s().sync().factor;
    let got = w.s().claim_yield(&u);
    // YT bought through the pool is clean: it earns exactly the series' NAV growth on its face.
    let expected = held * (f0 - f1) / FACTOR_SCALE;
    std::println!("YT 10k face: paid {paid} USTRY, earned {got} (NAV growth on face: {expected})");
    assert!(got > 0 && (got - expected).abs() <= 2, "{got} vs {expected}");
}

#[test]
fn selling_yt_settles_the_seller_first_and_reconciles_exactly() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let (u, face) = w.user_with_py(5_000 * UNIT);
    w.advance(10 * DAY);
    w.s().sync();
    let quoted = w.m().quote_sell_yt(&face);
    let (pt0, as0) = w.m().reserves();
    let tr0 = w.bal(&w.treasury);
    let before = w.bal(&u);

    let got = w.m().sell_yt_exact_in(&u, &face, &0, &0);
    assert_eq!(got, quoted);
    assert_eq!(w.bal(&u) - before, got);
    assert_eq!(w.yt().balance(&u), 0);
    // The ten days of yield were credited to the seller, not sold to the pool.
    let accrued = w.s().claim_yield(&u);
    assert!(accrued > 0, "seller keeps the yield earned while holding");

    let (pt1, as1) = w.m().reserves();
    let released = face * w.s().state().factor / FACTOR_SCALE;
    let treasury = w.bal(&w.treasury) - tr0;
    assert_eq!(pt1, pt0 - face);
    assert_eq!(as1 - as0, released - got - treasury);
}

#[test]
fn an_immediate_yt_round_trip_cannot_extract_value() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let n = 10_000 * UNIT;
    let max_in = w.m().quote_buy_yt(&n) + UNIT;
    let u = w.user(max_in);
    let paid = w.m().buy_yt_exact_out(&u, &n, &max_in, &0);
    let back = w.m().sell_yt_exact_in(&u, &n, &0, &0);
    std::println!("YT round trip: paid {paid}, back {back} ({:.2}% cost)", (paid - back) as f64 * 100.0 / paid as f64);
    assert!(back < paid);
}

#[test]
fn bought_yt_is_transferable_and_the_yield_follows_it() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let n = 10_000 * UNIT;
    let max_in = w.m().quote_buy_yt(&n) + UNIT;
    let alice = w.user(max_in);
    w.m().buy_yt_exact_out(&alice, &n, &max_in, &0);
    w.advance(20 * DAY);
    w.s().sync();
    let bob = w.user(0);
    w.yt().transfer(&alice, &bob, &n);
    w.advance(20 * DAY);
    w.s().sync();
    let a = w.s().claim_yield(&alice);
    let b = w.s().claim_yield(&bob);
    std::println!("alice {a} (first 20d), bob {b} (next 20d)");
    assert!(a > 0 && b > 0);
    assert!((a - b).abs() * 20 < a, "equal periods earn about equally");
}

// ===========================================================================
// NAV freshness, drawdown and series state
// ===========================================================================

#[test]
fn a_trade_folds_newer_nav_before_pricing() {
    let w = World::new(90 * DAY);
    w.std_seed();
    w.skip(DAY / 2);
    w.publish(World::nav_at(w.now()));
    let stored = w.s().state().high_water;
    let t = w.user(100 * UNIT);
    w.m().swap_exact_asset_for_pt(&t, &(100 * UNIT), &0, &0);
    let after = w.s().state().high_water;
    assert!(after > stored, "the trade synced the series first: {stored} -> {after}");
}

#[test]
fn stale_nav_blocks_yt_buys_only() {
    let w = World::new(90 * DAY);
    let (lp, shares) = w.std_seed();
    let (holder, face) = w.user_with_py(1_000 * UNIT);
    w.skip(DAY + 3_600); // past max_age with no new sample
    assert!(!w.m().yt_entry_open());

    let u = w.user(1_000 * UNIT);
    assert_eq!(
        code(w.m().try_buy_yt_exact_out(&u, &(1_000 * UNIT), &(1_000 * UNIT), &0)),
        MarketError::NavStale as u32
    );
    assert_eq!(w.bal(&u), 1_000 * UNIT, "nothing moved");
    // Everything else stays open.
    let pt = w.m().swap_exact_asset_for_pt(&u, &(100 * UNIT), &0, &0);
    w.m().swap_exact_pt_for_asset(&u, &pt, &0, &0);
    w.m().sell_yt_exact_in(&holder, &face, &0, &0);
    w.m().remove_liquidity(&lp, &(shares / 2), &0, &0);

    w.publish(World::nav_at(w.now()));
    assert!(w.m().yt_entry_open());
    let q = w.m().quote_buy_yt(&(1_000 * UNIT));
    w.m().buy_yt_exact_out(&u, &(1_000 * UNIT), &(q + UNIT), &0);
}

#[test]
fn a_nav_drawdown_blocks_yt_buys_only() {
    let w = World::new(90 * DAY);
    let (lp, shares) = w.std_seed();
    let (holder, face) = w.user_with_py(1_000 * UNIT);
    w.skip(3_600);
    w.publish(P0 * 995 / 1_000); // -0.5%
    assert!(!w.m().yt_entry_open());
    let u = w.user(2_000 * UNIT);
    assert_eq!(
        code(w.m().try_buy_yt_exact_out(&u, &(1_000 * UNIT), &(1_000 * UNIT), &0)),
        MarketError::NavDrawdown as u32
    );
    let pt = w.m().swap_exact_asset_for_pt(&u, &(100 * UNIT), &0, &0);
    w.m().swap_exact_pt_for_asset(&u, &pt, &0, &0);
    w.m().sell_yt_exact_in(&holder, &face, &0, &0);
    w.m().remove_liquidity(&lp, &(shares / 2), &0, &0);
}

#[test]
fn series_pause_and_cap_block_yt_buys_with_a_specific_error() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let u = w.user(2_000 * UNIT);
    let n = 1_000 * UNIT;
    let q = w.m().quote_buy_yt(&n) + UNIT;

    w.s().set_paused(&true);
    assert_eq!(code(w.m().try_buy_yt_exact_out(&u, &n, &q, &0)), MarketError::SeriesPaused as u32);
    let pt = w.m().swap_exact_asset_for_pt(&u, &(100 * UNIT), &0, &0);
    w.m().swap_exact_pt_for_asset(&u, &pt, &0, &0);
    w.s().set_paused(&false);

    // A full receipt cap does not touch YT buys: they mint through the split cap (#11).
    let s = w.s().state();
    w.s().set_cap(&(s.receipts + 10 * UNIT));
    let squatter = w.user(10 * UNIT);
    w.s().deposit(&squatter, &(10 * UNIT));
    assert!(w.s().try_deposit(&u, &1).is_err(), "the receipt cap is full");
    let small = n / 10;
    w.m().buy_yt_exact_out(&u, &small, &(w.m().quote_buy_yt(&small) + UNIT), &0);
    // A full split cap does.
    let s = w.s().state();
    w.s().set_split_cap(&(s.backing + 1));
    assert_eq!(code(w.m().try_buy_yt_exact_out(&u, &n, &q, &0)), MarketError::SeriesCapReached as u32);
    w.s().set_split_cap(&(10_000_000 * UNIT));
    w.s().set_cap(&(10_000_000 * UNIT));
    w.m().buy_yt_exact_out(&u, &n, &(w.m().quote_buy_yt(&n) + UNIT), &0);
}

// ===========================================================================
// issuer clawback
// ===========================================================================

#[test]
fn a_clawback_from_the_pool_fails_trading_closed_and_lps_share_the_haircut_equally() {
    let w = World::new(90 * DAY);
    // Two equal LPs.
    let (a, sa) = w.seed(50_000 * UNIT, 50_000 * UNIT);
    let b = w.user(50_000 * UNIT + 50_000 * UNIT);
    let fb = w.s().deposit_split(&b, &(50_000 * UNIT), &0);
    let sb = w.m().add_liquidity(&b, &fb, &(50_000 * UNIT), &0);
    assert!((sa - sb).abs() <= MINIMUM_LIQUIDITY + 2);

    let (_, as_res) = w.m().reserves();
    let lost = as_res / 10;
    w.sac().clawback(&w.market, &lost);
    assert!(!w.m().custody_ok());

    let t = w.user(100 * UNIT);
    assert_eq!(
        code(w.m().try_swap_exact_asset_for_pt(&t, &(100 * UNIT), &0, &0)),
        MarketError::PoolCustodyShortfall as u32
    );

    // A exits first, B second: same haircut ratio.
    let (pa, xa) = w.m().remove_liquidity(&a, &sa, &0, &0);
    let (pb, xb) = w.m().remove_liquidity(&b, &sb, &0, &0);
    let ra = xa as f64 / sa as f64;
    let rb = xb as f64 / sb as f64;
    std::println!("haircut exits: A {xa} ({ra:.8}/share)  B {xb} ({rb:.8}/share)");
    assert!((ra - rb).abs() / ra < 1e-6, "order of exit does not matter");
    assert!((pa as f64 / sa as f64 - pb as f64 / sb as f64).abs() < 1e-6);
    // Each got ~90% of their USTRY leg.
    let full = (as_res as f64 / 2.0) as i128;
    assert!((xa as f64 / full as f64 - 0.9).abs() < 1e-3, "{xa} vs {full}");
}

#[test]
fn a_restored_shortfall_reopens_trading_and_benefits_the_remaining_lps() {
    let w = World::new(90 * DAY);
    let (a, sa) = w.std_seed();
    let (_, as_res) = w.m().reserves();
    let lost = as_res / 10;
    w.sac().clawback(&w.market, &lost);
    // Half of A's position leaves at the haircut.
    w.m().remove_liquidity(&a, &(sa / 2), &0, &0);
    // The issuer restores what is still missing.
    let (_, as_res2) = w.m().reserves();
    let short = as_res2 - w.bal(&w.market);
    assert!(short > 0);
    w.mint_to(&w.market, short);
    assert!(w.m().custody_ok());
    let t = w.user(100 * UNIT);
    w.m().swap_exact_asset_for_pt(&t, &(100 * UNIT), &0, &0);
    // The rest of A's position now exits whole.
    let (left, _, pos_as) = w.m().lp_position(&a);
    let (_, out) = w.m().remove_liquidity(&a, &left, &0, &0);
    assert_eq!(out, pos_as);
}

#[test]
fn a_clawback_from_the_series_freezes_yt_trades_but_not_pt_swaps_or_lp_exits() {
    let w = World::new(90 * DAY);
    let (lp, shares) = w.std_seed();
    let (holder, face) = w.user_with_py(1_000 * UNIT);
    w.sac().clawback(&w.series, &UNIT);
    let u = w.user(2_000 * UNIT);
    assert_eq!(
        code(w.m().try_buy_yt_exact_out(&u, &(1_000 * UNIT), &(1_000 * UNIT), &0)),
        MarketError::SeriesCustodyFrozen as u32
    );
    assert_eq!(
        code(w.m().try_sell_yt_exact_in(&holder, &face, &0, &0)),
        MarketError::SeriesCustodyFrozen as u32
    );
    assert_eq!(w.yt().balance(&holder), face, "the refused sale moved nothing");
    let pt = w.m().swap_exact_asset_for_pt(&u, &(100 * UNIT), &0, &0);
    w.m().swap_exact_pt_for_asset(&u, &pt, &0, &0);
    w.m().remove_liquidity(&lp, &shares, &0, &0);
}

// ===========================================================================
// pause, expiry, guards
// ===========================================================================

#[test]
fn a_market_pause_blocks_trades_but_never_lp_exits() {
    let w = World::new(90 * DAY);
    let (lp, shares) = w.std_seed();
    w.m().pause();
    let t = w.user(100 * UNIT);
    assert_eq!(code(w.m().try_swap_exact_asset_for_pt(&t, &(100 * UNIT), &0, &0)), Error::Paused as u32);
    w.m().remove_liquidity(&lp, &shares, &0, &0);
    w.m().unpause();
}

#[test]
fn trading_halts_at_expiry_and_lps_exit_then_redeem_their_pt() {
    let term = 30 * DAY;
    let w = World::new(term);
    let (lp, shares) = w.std_seed();
    w.advance(term + DAY / 2);
    let t = w.user(100 * UNIT);
    assert_eq!(code(w.m().try_swap_exact_asset_for_pt(&t, &(100 * UNIT), &0, &0)), Error::SeriesExpired as u32);
    assert!(!w.m().yt_entry_open());
    let (pt_out, as_out) = w.m().remove_liquidity(&lp, &shares, &0, &0);
    assert!(pt_out > 0 && as_out > 0);
    w.s().finalize();
    let paid = w.s().redeem(&lp, &pt_out, &0);
    assert!(paid > 0);
}

#[test]
fn slippage_and_deadline_guards_hold() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let n = 1_000 * UNIT;
    let q = w.m().quote_buy_yt(&n);
    let u = w.user(10_000 * UNIT);
    assert_eq!(code(w.m().try_buy_yt_exact_out(&u, &n, &(q - 1), &0)), Error::SlippageExceeded as u32);
    let qp = w.m().quote_buy_pt(&(100 * UNIT));
    assert_eq!(code(w.m().try_swap_exact_asset_for_pt(&u, &(100 * UNIT), &(qp + 1), &0)), Error::SlippageExceeded as u32);
    let seq = w.env.ledger().sequence();
    assert_eq!(code(w.m().try_swap_exact_asset_for_pt(&u, &(100 * UNIT), &0, &(seq - 1))), Error::SeriesExpired as u32);
    let (h, face) = w.user_with_py(1_000 * UNIT);
    let qs = w.m().quote_sell_yt(&face);
    assert_eq!(code(w.m().try_sell_yt_exact_in(&h, &face, &(qs + 1), &0)), Error::SlippageExceeded as u32);
}

#[test]
fn zero_negative_and_oversized_trades_are_refused() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let u = w.user(1_000 * UNIT);
    assert!(w.m().try_swap_exact_asset_for_pt(&u, &0, &0, &0).is_err());
    assert!(w.m().try_swap_exact_asset_for_pt(&u, &-1, &0, &0).is_err());
    assert!(w.m().try_buy_yt_exact_out(&u, &0, &UNIT, &0).is_err());
    assert!(w.m().try_sell_yt_exact_in(&u, &-5, &0, &0).is_err());
    assert!(w.m().try_swap_exact_pt_for_asset(&u, &i128::MAX, &0, &0).is_err());
    let (pt_res, _) = w.m().reserves();
    let (h, _) = w.user_with_py(1_000 * UNIT);
    assert!(w.m().try_sell_yt_exact_in(&h, &pt_res, &0, &0).is_err());
}

#[test]
fn quotes_never_revert() {
    let w = World::unbound(90 * DAY);
    assert_eq!(w.m().quote_buy_pt(&UNIT), 0);
    w.m().initialize(&w.series, &(40 * SCALAR_12), &FEE_ROOT_010, &APY_350, &0);
    assert_eq!(w.m().quote_buy_yt(&UNIT), 0, "empty pool");
    w.std_seed();
    assert_eq!(w.m().quote_sell_pt(&i128::MAX), 0);
    assert_eq!(w.m().quote_buy_yt(&i128::MAX), 0);
    assert_eq!(w.m().quote_sell_yt(&-1), 0);
    w.skip(100 * DAY);
    assert_eq!(w.m().quote_buy_pt(&UNIT), 0, "past expiry");
    assert_eq!(w.m().pt_price(), 0);
}

// ===========================================================================
// liquidity
// ===========================================================================

#[test]
fn a_later_lp_must_match_the_ratio_or_name_a_bound() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let (pt_res, as_res) = w.m().reserves();
    let lp = w.user(30_000 * UNIT);
    let face = w.s().deposit_split(&lp, &(15_000 * UNIT), &0);
    // The pool is 1.08 face per USTRY; offering 1.62 is 50% PT-heavy.
    assert_eq!(
        code(w.m().try_add_liquidity(&lp, &face, &(10_000 * UNIT), &0)),
        Error::ImbalancedLiquidity as u32
    );
    let as_in = face * as_res / pt_res;
    let shares = w.m().add_liquidity(&lp, &face, &as_in, &1);
    assert!(shares > 0);
}

#[test]
fn donations_do_not_become_reserves() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let before = w.m().reserves();
    w.mint_to(&w.market, 1_000 * UNIT);
    assert_eq!(w.m().reserves(), before);
    assert!(w.m().custody_ok());
}

#[test]
fn an_lp_round_trip_returns_no_more_than_it_deposited() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let (pt_res, as_res) = w.m().reserves();
    let lp = w.user(40_000 * UNIT);
    let face = w.s().deposit_split(&lp, &(20_000 * UNIT), &0);
    let as_in = face * as_res / pt_res;
    let pt0 = w.pt().balance(&lp);
    let a0 = w.bal(&lp);
    let shares = w.m().add_liquidity(&lp, &face, &as_in, &1);
    w.m().remove_liquidity(&lp, &shares, &0, &0);
    assert!(w.pt().balance(&lp) <= pt0);
    assert!(w.bal(&lp) <= a0);
}

#[test]
fn swap_fees_split_exactly_between_lps_and_the_treasury() {
    for bps in [0u32, 2_000, 5_000] {
        let w = World::build(90 * DAY, FEE_ROOT_010, APY_350, bps);
        w.std_seed();
        let t = w.user(5_000 * UNIT);
        w.m().swap_exact_asset_for_pt(&t, &(5_000 * UNIT), &0, &0);
        let earned = w.m().treasury_earned();
        assert_eq!(w.bal(&w.treasury), earned);
        if bps == 0 {
            assert_eq!(earned, 0);
        } else {
            assert!(earned > 0);
        }
    }
}

// ===========================================================================
// authorization — not mocked
// ===========================================================================

#[test]
fn buy_yt_works_with_only_the_users_signature() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let n = 5_000 * UNIT;
    let max_in = w.m().quote_buy_yt(&n) + UNIT;
    let u = w.user(max_in);
    let env = &w.env;
    // The user signs only the call and the USTRY they hand over. The market must authorize the
    // series' pull of the full notional on its own contract authority.
    env.mock_auths(&[MockAuth {
        address: &u,
        invoke: &MockAuthInvoke {
            contract: &w.market,
            fn_name: "buy_yt_exact_out",
            args: (u.clone(), n, max_in, 0u32).into_val(env),
            sub_invokes: &[MockAuthInvoke {
                contract: &w.asset,
                fn_name: "transfer",
                args: (u.clone(), w.market.clone(), max_in).into_val(env),
                sub_invokes: &[],
            }],
        },
    }]);
    w.m().buy_yt_exact_out(&u, &n, &max_in, &0);
    env.mock_all_auths();
    assert!(w.yt().balance(&u) >= n);
}

#[test]
fn sell_yt_and_pt_swaps_work_with_only_the_users_signature() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let (u, face) = w.user_with_py(2_000 * UNIT);
    let pt_token = w.pt().address.clone();
    let yt_token = w.yt().address.clone();
    let env = &w.env;
    env.mock_auths(&[MockAuth {
        address: &u,
        invoke: &MockAuthInvoke {
            contract: &w.market,
            fn_name: "sell_yt_exact_in",
            args: (u.clone(), face, 0i128, 0u32).into_val(env),
            sub_invokes: &[MockAuthInvoke {
                contract: &yt_token,
                fn_name: "transfer",
                args: (u.clone(), w.market.clone(), face).into_val(env),
                sub_invokes: &[],
            }],
        },
    }]);
    w.m().sell_yt_exact_in(&u, &face, &0, &0);
    let half = face / 2;
    env.mock_auths(&[MockAuth {
        address: &u,
        invoke: &MockAuthInvoke {
            contract: &w.market,
            fn_name: "swap_exact_pt_for_asset",
            args: (u.clone(), half, 0i128, 0u32).into_val(env),
            sub_invokes: &[MockAuthInvoke {
                contract: &pt_token,
                fn_name: "transfer",
                args: (u.clone(), w.market.clone(), half).into_val(env),
                sub_invokes: &[],
            }],
        },
    }]);
    w.m().swap_exact_pt_for_asset(&u, &half, &0, &0);
    env.mock_all_auths();
    assert_eq!(w.yt().balance(&u), 0);
    assert_eq!(w.pt().balance(&u), face - half);
}

#[test]
fn a_stranger_cannot_sell_someone_elses_yt_through_the_market() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let (alice, face) = w.user_with_py(1_000 * UNIT);
    let mallory = w.user(0);
    let env = &w.env;
    env.mock_auths(&[MockAuth {
        address: &mallory,
        invoke: &MockAuthInvoke {
            contract: &w.market,
            fn_name: "sell_yt_exact_in",
            args: (alice.clone(), face, 0i128, 0u32).into_val(env),
            sub_invokes: &[],
        },
    }]);
    assert!(w.m().try_sell_yt_exact_in(&alice, &face, &0, &0).is_err());
    env.mock_all_auths();
    assert_eq!(w.yt().balance(&alice), face);
}

#[test]
fn only_the_admin_can_tune_or_pause() {
    let w = World::new(90 * DAY);
    let env = &w.env;
    let mallory = w.user(0);
    env.mock_auths(&[MockAuth {
        address: &mallory,
        invoke: &MockAuthInvoke {
            contract: &w.market,
            fn_name: "pause",
            args: ().into_val(env),
            sub_invokes: &[],
        },
    }]);
    assert!(w.m().try_pause().is_err());
    env.mock_all_auths();
    assert!(!w.m().is_paused());
    assert_eq!(code(w.m().try_schedule_fee_params(&(MAX_LN_FEE_ROOT + 1), &0)), Error::FeeNotAllowed as u32);
    assert_eq!(code(w.m().try_schedule_fee_params(&-1, &0)), Error::FeeNotAllowed as u32);
    assert_eq!(
        code(w.m().try_schedule_fee_params(&0, &(MAX_TREASURY_FEE_SHARE_BPS + 1))),
        Error::FeeShareTooHigh as u32
    );
}

#[test]
fn fee_changes_wait_out_the_governance_timelock() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let root0 = w.m().ln_fee_root();
    let share0 = w.m().treasury_fee_share_bps();
    assert_eq!(code(w.m().try_apply_fee_params()), MarketError::NoPendingChange as u32);
    assert_eq!(code(w.m().try_cancel_fee_params()), MarketError::NoPendingChange as u32);

    let eta = w.m().schedule_fee_params(&MAX_LN_FEE_ROOT, &MAX_TREASURY_FEE_SHARE_BPS);
    assert_eq!(eta, w.now() + w.m().timelock());
    assert!(w.m().timelock() >= DAY);
    // Nothing changes until the timelock has run, and trades keep pricing on the old fee.
    assert_eq!(code(w.m().try_apply_fee_params()), Error::TimelockNotElapsed as u32);
    assert_eq!(w.m().ln_fee_root(), root0);
    assert_eq!(w.m().treasury_fee_share_bps(), share0);
    let p = w.m().pending_fee_params().unwrap();
    assert_eq!((p.ln_fee_root, p.treasury_fee_share_bps, p.eta), (MAX_LN_FEE_ROOT, MAX_TREASURY_FEE_SHARE_BPS, eta));

    // Cancel, reschedule, and apply once due.
    w.m().cancel_fee_params();
    assert!(w.m().pending_fee_params().is_none());
    let eta = w.m().schedule_fee_params(&(FEE_ROOT_010 / 2), &1_000);
    w.skip(eta - w.now() - 1);
    assert_eq!(code(w.m().try_apply_fee_params()), Error::TimelockNotElapsed as u32);
    w.skip(1);
    w.m().apply_fee_params();
    assert_eq!(w.m().ln_fee_root(), FEE_ROOT_010 / 2);
    assert_eq!(w.m().treasury_fee_share_bps(), 1_000);
    assert!(w.m().pending_fee_params().is_none());
}

#[test]
fn only_the_admin_can_schedule_or_apply_fee_changes_or_skim() {
    let w = World::new(90 * DAY);
    let env = &w.env;
    let mallory = w.user(0);
    env.mock_auths(&[MockAuth {
        address: &mallory,
        invoke: &MockAuthInvoke {
            contract: &w.market,
            fn_name: "schedule_fee_params",
            args: (0i128, 0u32).into_val(env),
            sub_invokes: &[],
        },
    }]);
    assert!(w.m().try_schedule_fee_params(&0, &0).is_err());
    env.mock_auths(&[MockAuth {
        address: &mallory,
        invoke: &MockAuthInvoke {
            contract: &w.market,
            fn_name: "skim",
            args: (mallory.clone(),).into_val(env),
            sub_invokes: &[],
        },
    }]);
    assert!(w.m().try_skim(&mallory).is_err());
    env.mock_auths(&[MockAuth {
        address: &mallory,
        invoke: &MockAuthInvoke {
            contract: &w.market,
            fn_name: "apply_fee_params",
            args: ().into_val(env),
            sub_invokes: &[],
        },
    }]);
    assert!(w.m().try_apply_fee_params().is_err());
    env.mock_all_auths();
}

#[test]
fn skim_sends_only_what_the_pool_holds_above_its_reserves() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let reserves = w.m().reserves();
    let to = w.user(0);
    // Nothing above reserves: nothing moves.
    assert_eq!(w.m().skim(&to), (0, 0, 0));
    // Donated USTRY and PT + YT are skimmed exactly; reserves and custody are untouched.
    w.mint_to(&w.market, 1_234 * UNIT);
    let (donor, face) = w.user_with_py(100 * UNIT);
    w.pt().transfer(&donor, &w.market, &face);
    w.yt().transfer(&donor, &w.market, &face);
    assert_eq!(w.m().skim(&to), (face, 1_234 * UNIT, face));
    assert_eq!(w.bal(&to), 1_234 * UNIT);
    assert_eq!(w.pt().balance(&to), face);
    assert_eq!(w.yt().balance(&to), face);
    assert_eq!(w.m().reserves(), reserves);
    assert!(w.m().custody_ok());
    // While the pool is short there is no excess to take.
    w.sac().clawback(&w.market, &(10 * UNIT));
    assert_eq!(w.m().skim(&to).1, 0);
}

#[test]
fn a_restoration_after_haircut_exits_is_recoverable_by_skim_not_stranded() {
    let w = World::new(90 * DAY);
    let (a, sa) = w.std_seed();
    let (_, as_res) = w.m().reserves();
    let total = w.m().total_shares();
    let lost = as_res / 10;
    w.sac().clawback(&w.market, &lost);
    let (_, paid) = w.m().remove_liquidity(&a, &(sa / 2), &0, &0);
    // The issuer restores everything it took: more than the remaining reserve is short by.
    w.mint_to(&w.market, lost);
    assert!(w.m().custody_ok());
    let skimmed = w.m().skim(&w.treasury).1;
    // The excess is the departed LP's haircut (to the stroop, up to rounding), now available
    // to make them whole instead of being stranded in the pool.
    let claim = as_res * (sa / 2) / total;
    std::println!("haircut exit paid {paid} of {claim}; skimmed {skimmed}");
    assert!((skimmed - (claim - paid)).abs() <= 2, "{skimmed} vs {}", claim - paid);
    let (_, as_res2) = w.m().reserves();
    assert_eq!(w.bal(&w.market), as_res2);
}

#[test]
fn the_reviews_0_2_percent_first_seed_is_refused_and_a_seed_inside_the_band_trades() {
    // PT face for a seed whose PT share of value is `bps`, against 100k USTRY.
    let seed = |w: &World, bps: i128| {
        let side = 100_000 * UNIT;
        let side_usd = side * FACTOR_SCALE / w.s().state().factor;
        let pt_usd = side_usd * bps / (10_000 - bps);
        let split = w.usd_to_ustry(pt_usd) + UNIT;
        let lp = w.user(split + side);
        let face = w.s().deposit_split(&lp, &split, &0);
        let pt_in = pt_usd.min(face);
        (lp, pt_in, side)
    };
    let w = World::new(90 * DAY);
    let (lp, pt_in, side) = seed(&w, 20); // 0.2% PT, the review's bricking seed
    assert_eq!(code(w.m().try_add_liquidity(&lp, &pt_in, &side, &0)), Error::ImbalancedLiquidity as u32);
    let (lp, pt_in, side) = seed(&w, 90); // 0.9%: inside the curve's band, outside the safe one
    assert_eq!(code(w.m().try_add_liquidity(&lp, &pt_in, &side, &0)), Error::ImbalancedLiquidity as u32);
    let (lp, pt_in, side) = seed(&w, 150); // 1.5%: accepted, and the pool trades
    w.m().add_liquidity(&lp, &pt_in, &side, &0);
    let (s, f) = w.user_with_py(10 * UNIT);
    w.m().swap_exact_pt_for_asset(&s, &f, &0, &0);
}

#[test]
fn a_first_seed_outside_the_safe_band_is_refused() {
    for (split, side) in [(UNIT, 1_000_000 * UNIT), (1_000_000 * UNIT, UNIT)] {
        let w = World::new(90 * DAY);
        let lp = w.user(split + side);
        let face = w.s().deposit_split(&lp, &split, &0);
        assert_eq!(
            code(w.m().try_add_liquidity(&lp, &face, &side, &0)),
            Error::ImbalancedLiquidity as u32,
            "seed {split}:{side}"
        );
    }
}

/// The pool's PT share (SCALAR_12) after a PT buy of `amount` USTRY, booked as the market books
/// it (the whole input, less the treasury's cut, which only makes this an upper bound).
fn pt_share_after_buy(w: &World, amount: i128) -> Option<i128> {
    let out = w.m().quote_buy_pt(&amount);
    if out <= 0 {
        return None;
    }
    let (pt_res, as_res) = w.m().reserves();
    let pt = pt_res - out;
    let usd = (as_res + amount) * FACTOR_SCALE / w.s().state().factor;
    Some(pt * SCALAR_12 / (pt + usd))
}

/// The USTRY buy that the curve still quotes and that leaves the booked PT share at `target`.
fn pt_buy_landing_at(w: &World, target: i128) -> i128 {
    let (mut lo, mut hi) = (UNIT, 1_000_000_000 * UNIT);
    while hi - lo > UNIT {
        let mid = lo + (hi - lo) / 2;
        match pt_share_after_buy(w, mid) {
            Some(p) if p > target => lo = mid,
            _ => hi = mid,
        }
    }
    lo
}

#[test]
fn no_trade_can_leave_the_pool_where_the_curve_stops_pricing() {
    // The deploy-default curve (scalar_root 160) is flat enough to quote a pool down to the
    // curve's 0.5% floor; the test default (40) reaches PT par first.
    let w = World::unbound(90 * DAY);
    w.m().initialize(&w.series, &(160 * SCALAR_12), &FEE_ROOT_010, &APY_350, &2_000);
    w.std_seed();
    // A buy the curve itself accepts (it checks 0.5% on the post-fee input) but that books the
    // pool at 0.75% PT: inside the curve's band, outside the safe one. Refused by the market.
    let risky = pt_buy_landing_at(&w, SCALAR_12 * 75 / 10_000);
    let share = pt_share_after_buy(&w, risky).expect("the curve quotes it");
    std::println!("buy {risky} books PT share {share}");
    assert!(share < SAFE_MIN_PROPORTION && share > SCALAR_12 / 200, "share {share}");
    let t = w.user(risky);
    assert_eq!(
        code(w.m().try_swap_exact_asset_for_pt(&t, &risky, &0, &0)),
        Error::InsufficientLiquidity as u32
    );
    // A buy that books 2% PT fills, and the pool still trades both ways after 60 more days of
    // NAV growth have lowered its PT share further.
    let ok = pt_buy_landing_at(&w, SCALAR_12 * 2 / 100);
    w.m().swap_exact_asset_for_pt(&t, &ok, &0, &0);
    w.advance(60 * DAY);
    let s = w.user(100 * UNIT);
    w.m().swap_exact_asset_for_pt(&s, &(10 * UNIT), &0, &0);
    let (seller, face) = w.user_with_py(100 * UNIT);
    w.m().swap_exact_pt_for_asset(&seller, &face, &0, &0);
}

/// The largest PT buy the curve quotes right now (0 if none).
fn largest_quotable_pt_buy(w: &World) -> i128 {
    let (mut lo, mut hi) = (0, 1_000_000_000 * UNIT);
    while hi - lo > UNIT {
        let mid = lo + (hi - lo) / 2;
        if w.m().quote_buy_pt(&mid) > 0 {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    lo
}

/// The external review's attack: an ordinary trader repeats the largest buy the curve will quote
/// (on the old code, four of them reached the 0.5% floor and one day of NAV growth bricked the
/// pool for good). Then the same with YT sales, which also lower the PT share. Every trade that
/// would book the pool below the safe band is refused, and after 81 days of NAV growth every
/// trade type, quote and LP action still works.
#[test]
fn repeated_maximum_trades_and_nav_growth_cannot_brick_the_pool() {
    for scalar in [40, 160] {
        let w = World::unbound(90 * DAY);
        w.m().initialize(&w.series, &(scalar * SCALAR_12), &FEE_ROOT_010, &APY_350, &2_000);
        w.std_seed();
        let whale = w.user(1_000_000_000 * UNIT);
        let mut refused = 0;
        for _ in 0..8 {
            let max = largest_quotable_pt_buy(&w);
            if max == 0 {
                break;
            }
            match w.m().try_swap_exact_asset_for_pt(&whale, &max, &0, &0) {
                Ok(_) => {}
                Err(_) => {
                    refused += 1;
                    let code_ = code(w.m().try_swap_exact_asset_for_pt(&whale, &max, &0, &0));
                    assert_eq!(code_, Error::InsufficientLiquidity as u32);
                    // The biggest buy the guard allows instead.
                    let ok = pt_buy_landing_at(&w, SAFE_MIN_PROPORTION + SCALAR_12 / 1_000);
                    if ok > UNIT {
                        let _ = w.m().try_swap_exact_asset_for_pt(&whale, &ok, &0, &0);
                    }
                }
            }
        }
        // YT sales take PT out of the pool too: a seller dumping YT is held to the band as well.
        let (seller, face) = w.user_with_py(5_000_000 * UNIT);
        let mut chunk = face;
        while chunk > UNIT {
            if w.m().try_sell_yt_exact_in(&seller, &chunk, &0, &0).is_err() {
                chunk /= 2;
            }
        }
        let share = |w: &World| {
            let (pt, asx) = w.m().reserves();
            let usd = asx * FACTOR_SCALE / w.s().state().factor;
            pt * SCALAR_12 / (pt + usd)
        };
        let after_attack = share(&w);
        std::println!("scalar {scalar}: {refused} refused; PT share after attack {after_attack}");
        assert!(after_attack >= SAFE_MIN_PROPORTION, "share {after_attack}");

        // 81 days of NAV growth (the review's horizon), then everything still trades.
        w.advance(81 * DAY);
        assert!(share(&w) > SCALAR_12 / 200, "still inside the curve's own band");
        assert!(w.m().pt_price() > 0 && w.m().quote_sell_pt(&UNIT) > 0 && w.m().quote_buy_pt(&UNIT) > 0);
        let t = w.user(1_000 * UNIT);
        // Drift can take a pool parked at the 1% edge just under it. Then a PT buy (further out)
        // is refused, while every trade back towards balance works — so it is never stuck.
        if share(&w) < SAFE_MIN_PROPORTION {
            assert_eq!(
                code(w.m().try_swap_exact_asset_for_pt(&t, &(10 * UNIT), &0, &0)),
                Error::InsufficientLiquidity as u32
            );
        }
        let (s, f) = w.user_with_py(100 * UNIT);
        w.m().swap_exact_pt_for_asset(&s, &f, &0, &0);
        assert!(share(&w) >= SAFE_MIN_PROPORTION);
        w.m().swap_exact_asset_for_pt(&t, &(10 * UNIT), &0, &0);
        let b = w.user(1_000 * UNIT);
        w.m().buy_yt_exact_out(&b, &UNIT, &(1_000 * UNIT), &0);
        w.m().sell_yt_exact_in(&b, &UNIT, &0, &0);
        let (lp, f2) = w.user_with_py(1_000 * UNIT);
        let (pt_res, as_res) = w.m().reserves();
        let as_in = f2 * as_res / pt_res + 1;
        w.mint_to(&lp, as_in);
        assert!(w.m().add_liquidity(&lp, &f2, &as_in, &1) > 0);
    }
}

#[test]
fn a_pool_outside_the_safe_band_may_only_trade_back_towards_balance() {
    let w = World::new(90 * DAY);
    w.std_seed();
    // Put the pool at ~0.8% PT (inside the curve's band, outside the safe one), as NAV drift
    // could, with custody matching the booked reserve.
    let (pt_res, as_res) = w.m().reserves();
    let target_usd = pt_res * 124;
    let target_as = w.usd_to_ustry(target_usd);
    w.mint_to(&w.market, target_as - as_res);
    w.env.as_contract(&w.market, || storage::set_asset_reserve(&w.env, target_as));
    assert!(w.m().custody_ok());

    // Buying PT pushes it further out: refused. Selling PT moves it back: allowed.
    let t = w.user(100 * UNIT);
    assert_eq!(
        code(w.m().try_swap_exact_asset_for_pt(&t, &(100 * UNIT), &0, &0)),
        Error::InsufficientLiquidity as u32
    );
    let (seller, face) = w.user_with_py(1_000 * UNIT);
    assert!(w.m().swap_exact_pt_for_asset(&seller, &face, &0, &0) > 0);
}

// ===========================================================================
// economics and resources
// ===========================================================================

#[test]
fn the_pools_ustry_half_keeps_earning_while_it_sits_there() {
    let w = World::new(180 * DAY);
    w.std_seed();
    let (_, as_res) = w.m().reserves();
    let usd0 = as_res as f64 * P0 as f64 / 1e8;
    w.advance(180 * DAY - 1);
    let hw = w.s().sync().high_water;
    let usd1 = as_res as f64 * hw as f64 / 1e8;
    std::println!("LP USTRY half: ${:.2} -> ${:.2} with zero trades", usd0 / 1e7, usd1 / 1e7);
    assert!(usd1 > usd0 * 1.015);
}

/// What a YT trader pays, swept over both dials at a 1%-of-pool trade.
///
/// Two costs stack: the fee (about `ln_fee_root ÷ yield` of the YT's value per side, so it bites
/// harder at USTRY's ~3.5% than at a higher-yield source) and price impact (∝ 1/`scalar_root`,
/// and large for YT because a tiny PT price move is a big share of the YT's small price).
/// Measured at a 5%-of-pool trade, impact dominates and the fee root barely matters — so the
/// launch settings are chosen on both dials, not the fee alone.
#[test]
fn calibrate_the_fee_root_and_scalar_for_ustry() {
    std::println!("term  scalar  root/yr   PT round trip   YT round trip");
    let mut cost = std::collections::BTreeMap::new();
    for term_days in [30u64, 90] {
        for scalar in [40i128, 160] {
            for (label, root) in
                [("0.25%", SCALAR_12 / 400), ("0.10%", SCALAR_12 / 1_000), ("0.05%", SCALAR_12 / 2_000)]
            {
                let w = World::unbound(term_days * DAY);
                w.m().initialize(&w.series, &(scalar * SCALAR_12), &root, &APY_350, &2_000);
                w.std_seed();
                let spend = 1_000 * UNIT;
                let t = w.user(spend);
                let pt = w.m().swap_exact_asset_for_pt(&t, &spend, &0, &0);
                let back = w.m().swap_exact_pt_for_asset(&t, &pt, &0, &0);
                let pt_cost = (spend - back) as f64 / spend as f64;
                let n = 1_000 * UNIT; // ~1% of the pool's PT
                let max_in = w.m().quote_buy_yt(&n) + UNIT;
                let u = w.user(max_in);
                let paid = w.m().buy_yt_exact_out(&u, &n, &max_in, &0);
                let yt_back = w.m().sell_yt_exact_in(&u, &n, &0, &0);
                let yt_cost = (paid - yt_back) as f64 / paid as f64;
                std::println!(
                    "{term_days:>3}d  {scalar:>6}  {label:>6}   {:>10.3}%   {:>10.2}%",
                    pt_cost * 100.0,
                    yt_cost * 100.0
                );
                assert!(back < spend && yt_back < paid, "round trips never profit");
                cost.insert((term_days, scalar, label), yt_cost);
            }
        }
    }
    for term in [30u64, 90] {
        for scalar in [40i128, 160] {
            // A lower fee root is always cheaper.
            assert!(cost[&(term, scalar, "0.05%")] < cost[&(term, scalar, "0.10%")]);
            assert!(cost[&(term, scalar, "0.10%")] < cost[&(term, scalar, "0.25%")]);
        }
        for root in ["0.25%", "0.10%", "0.05%"] {
            // A flatter curve is always cheaper.
            assert!(cost[&(term, 160, root)] < cost[&(term, 40, root)]);
        }
    }
}

fn cost(w: &World, label: &str) {
    let r = w.env.cost_estimate().resources();
    std::println!(
        "{:<26} insns {:>11} ({:>5.1}% of 400M)  mem {:>10} ({:>5.1}%)  writes {:>2}",
        label,
        r.instructions,
        r.instructions as f64 * 100.0 / MAINNET_INSTRUCTIONS as f64,
        r.mem_bytes,
        r.mem_bytes as f64 * 100.0 / MAINNET_MEM_BYTES as f64,
        r.write_entries,
    );
    assert!(r.instructions < MAINNET_INSTRUCTIONS, "{label} exceeds mainnet instructions");
    assert!(r.mem_bytes < MAINNET_MEM_BYTES, "{label} exceeds mainnet memory");
}

#[test]
fn every_path_fits_the_mainnet_per_transaction_budget() {
    let w = World::new(90 * DAY);
    let (lp, shares) = w.std_seed();
    let reset = || w.env.cost_estimate().budget().reset_unlimited();

    let t = w.user(10_000 * UNIT);
    reset();
    let pt = w.m().swap_exact_asset_for_pt(&t, &(1_000 * UNIT), &0, &0);
    cost(&w, "swap_exact_asset_for_pt");
    reset();
    w.m().swap_exact_pt_for_asset(&t, &pt, &0, &0);
    cost(&w, "swap_exact_pt_for_asset");

    let n = 5_000 * UNIT;
    let max_in = w.m().quote_buy_yt(&n) + UNIT;
    let u = w.user(max_in);
    w.skip(DAY / 2);
    w.publish(World::nav_at(w.now())); // the trade must fold a new sample
    reset();
    w.m().buy_yt_exact_out(&u, &n, &max_in, &0);
    cost(&w, "buy_yt_exact_out (+fold)");
    reset();
    w.m().sell_yt_exact_in(&u, &n, &0, &0);
    cost(&w, "sell_yt_exact_in");

    reset();
    w.m().remove_liquidity(&lp, &(shares / 4), &0, &0);
    cost(&w, "remove_liquidity");
}

// Adversarial audit suite (proper-test-of-ustry.md).
#[path = "audit_test.rs"]
mod audit;

// Mainnet-profile audit suite (proper-test-of-ustry.md).
#[path = "mainnet_audit_test.rs"]
mod mainnet_audit;
