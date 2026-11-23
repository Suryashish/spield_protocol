//! Independent review "B" of the PT/USTRY market (`ustry-market`, written against 0.2.0).
//!
//! Naming: `exploit_*` passes when it **demonstrates** a weakness, `defence_*` passes when the
//! defence **holds**. Real series, NAV relay and claim tokens, as in `test.rs`; this module
//! carries its own copy of the `World` harness so it needs no change to the other test files.
//! Run: `cargo test -p spield-ustry-market review_b -- --nocapture --test-threads=4`

extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Deployer as _, Address as _, IssuerFlags, Ledger as _, MockAuth, MockAuthInvoke},
    token::StellarAssetClient,
    IntoVal,
};
use spield_rwa_token::ClaimTokenClient as FacadeClient;
use spield_ustry_nav::{UstryNav, UstryNavClient};
use spield_ustry_series::{Params as SeriesParams, UstrySeries, UstrySeriesClient};
use soroban_sdk::testutils::storage::{Instance as _, Persistent as _};
use std::{println, vec::Vec as StdVec};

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


// ===========================================================================
// helpers
// ===========================================================================

struct Rng(u64);
impl Rng {
    fn next(&mut self, m: u64) -> u64 {
        self.0 = self.0.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 33) % m
    }
}

type Try<T> = Result<Result<T, soroban_sdk::Error>, Result<soroban_sdk::Error, soroban_sdk::InvokeError>>;

fn ok_i128(r: Try<i128>) -> Option<i128> {
    match r {
        Ok(Ok(v)) => Some(v),
        _ => None,
    }
}

/// Only `who` signs exactly this one invocation (no sub-authorizations).
fn sign_only(
    w: &World,
    who: &Address,
    contract: &Address,
    fn_name: &'static str,
    args: soroban_sdk::Vec<soroban_sdk::Val>,
) {
    w.env.mock_auths(&[MockAuth {
        address: who,
        invoke: &MockAuthInvoke { contract, fn_name, args, sub_invokes: &[] },
    }]);
}

/// Held minus recorded reserve, per token: must be exactly 0 after every operation.
fn custody_gap(w: &World) -> (i128, i128) {
    let (pr, ar) = w.m().reserves();
    (w.pt().balance(&w.market) - pr, w.bal(&w.market) - ar)
}

// ===========================================================================
// B-swap: curve + rounding. Round trips must never return more than they cost.
// ===========================================================================

fn pools() -> [(i128, i128); 6] {
    // (split USTRY, side USTRY) in whole units: PT share of value ~ 50%, 10%, 90%, 2%, 98%, 1.5%
    [
        (100_000, 100_000),
        (20_000, 180_000),
        (180_000, 20_000),
        (4_000, 196_000),
        (196_000, 4_000),
        (3_000, 197_000),
    ]
}

fn round_trip_world(fee_root: i128, treasury_bps: u32, split: i128, side: i128, term: u64) -> World {
    let w = World::build(term, fee_root, APY_350, treasury_bps);
    w.seed(split * UNIT, side * UNIT);
    w
}

/// Sell n PT, buy PT back with the proceeds; and buy PT with a USTRY, sell it back.
/// Returns the worst (largest) attacker gain observed, in stroops of PT / USTRY.
fn sweep_pt_round_trips(w: &World, atk: &Address, label: &str) -> (i128, i128) {
    let (pt_res, as_res) = w.m().reserves();
    let mut sizes: StdVec<i128> =
        std::vec![1, 2, 3, 5, 7, 10, 33, 100, 999, 12_345, 1_000_000, UNIT, 37 * UNIT, 1_000 * UNIT];
    for d in [5_000i128, 1_000, 200, 50, 20, 10, 5, 3, 2] {
        sizes.push(pt_res / d);
    }
    let mut worst_pt = i128::MIN;
    let mut worst_as = i128::MIN;
    for n in sizes.iter().copied().filter(|n| *n > 0) {
        // PT -> USTRY -> PT
        if let Some(a) = ok_i128(w.m().try_swap_exact_pt_for_asset(atk, &n, &0, &0)) {
            if let Some(back) = ok_i128(w.m().try_swap_exact_asset_for_pt(atk, &a, &0, &0)) {
                let gain = back - n;
                worst_pt = worst_pt.max(gain);
                assert!(gain <= 0, "{label}: PT round trip of {n} returned {back} PT (+{gain})");
            }
        }
    }
    for a in sizes.iter().map(|n| n * as_res / pt_res.max(1)).filter(|a| *a > 0) {
        // USTRY -> PT -> USTRY
        if let Some(pt) = ok_i128(w.m().try_swap_exact_asset_for_pt(atk, &a, &0, &0)) {
            if let Some(back) = ok_i128(w.m().try_swap_exact_pt_for_asset(atk, &pt, &0, &0)) {
                let gain = back - a;
                worst_as = worst_as.max(gain);
                assert!(gain <= 0, "{label}: USTRY round trip of {a} returned {back} (+{gain})");
            }
        }
    }
    (worst_pt, worst_as)
}

#[test]
fn defence_pt_round_trips_never_profit_across_sizes_proportions_fees_and_time() {
    for fee_root in [0i128, FEE_ROOT_010, MAX_LN_FEE_ROOT] {
        for (split, side) in pools() {
            let w = round_trip_world(fee_root, 2_000, split, side, 180 * DAY);
            let atk = w.user(300_000 * UNIT);
            w.s().deposit_split(&atk, &(150_000 * UNIT), &0);
            for step in 0..4 {
                if step > 0 {
                    w.advance(40 * DAY);
                }
                let label = std::format!("fee_root={fee_root} pool={split}/{side} t+{}d", step * 40);
                let (wp, wa) = sweep_pt_round_trips(&w, &atk, &label);
                println!("{label}: worst PT gain {wp}, worst USTRY gain {wa}");
            }
            assert!(w.m().custody_ok());
            assert_eq!(custody_gap(&w).1 >= 0, true);
        }
    }
}

#[test]
fn defence_pt_round_trips_never_profit_near_expiry() {
    // Fee root 0 is the hardest case (no fee to hide rounding).
    for left in [DAY, 3_600u64, 600, 60, 5, 1] {
        let w = round_trip_world(0, 0, 100_000, 100_000, 30 * DAY);
        let atk = w.user(300_000 * UNIT);
        w.s().deposit_split(&atk, &(150_000 * UNIT), &0);
        w.advance(30 * DAY - left);
        let label = std::format!("{left}s before expiry");
        let (wp, wa) = sweep_pt_round_trips(&w, &atk, &label);
        println!("{label}: worst PT gain {wp}, worst USTRY gain {wa}, pt_price {}", w.m().pt_price());
    }
}

#[test]
fn defence_tiny_swap_rounding_farming_extracts_nothing() {
    for (fee_root, bps) in [(0i128, 0u32), (FEE_ROOT_010, 2_000)] {
        let w = World::build(90 * DAY, fee_root, APY_350, bps);
        w.std_seed();
        let atk = w.user(2_000 * UNIT);
        w.s().deposit_split(&atk, &(1_000 * UNIT), &0);
        let pt0 = w.pt().balance(&atk);
        let as0 = w.bal(&atk);
        let mut done = 0;
        for i in 0..400i128 {
            let n = 1 + (i % 41);
            if let Some(a) = ok_i128(w.m().try_swap_exact_pt_for_asset(&atk, &n, &0, &0)) {
                if ok_i128(w.m().try_swap_exact_asset_for_pt(&atk, &a.max(1), &0, &0)).is_some() {
                    done += 1;
                }
            }
            if let Some(p) = ok_i128(w.m().try_swap_exact_asset_for_pt(&atk, &n, &0, &0)) {
                let _ = w.m().try_swap_exact_pt_for_asset(&atk, &p, &0, &0);
            }
        }
        let dpt = w.pt().balance(&atk) - pt0;
        let das = w.bal(&atk) - as0;
        println!("tiny swaps (fee_root {fee_root}): {done} full round trips, attacker PT {dpt:+}, USTRY {das:+}");
        assert!(!(dpt > 0 && das >= 0) && !(dpt >= 0 && das > 0), "attacker gained on both legs");
        assert!(w.m().custody_ok());
    }
}

// ===========================================================================
// B-yt: YT routing
// ===========================================================================

#[test]
fn defence_yt_round_trips_never_profit_and_leave_no_yt_in_the_market() {
    for fee_root in [0i128, FEE_ROOT_010] {
        for (split, side) in pools() {
            let w = round_trip_world(fee_root, 2_000, split, side, 120 * DAY);
            let atk = w.user(200_000 * UNIT);
            let (pt_res, _) = w.m().reserves();
            for y in [1i128, 7, 1_000, UNIT, 100 * UNIT, pt_res / 100, pt_res / 20, pt_res / 8] {
                if y <= 0 {
                    continue;
                }
                let u0 = w.bal(&atk);
                let yt0 = w.yt().balance(&atk);
                let Some(paid) = ok_i128(w.m().try_buy_yt_exact_out(&atk, &y, &w.bal(&atk), &0)) else { continue };
                let got_yt = w.yt().balance(&atk) - yt0;
                assert!(got_yt >= y);
                let spent = u0 - w.bal(&atk);
                assert_eq!(spent, paid, "the refund is exactly max_asset_in - user_as");
                assert_eq!(w.yt().balance(&w.market), 0);
                assert_eq!(custody_gap(&w), (0, 0), "custody after buy_yt y={y}");
                if let Some(got) = ok_i128(w.m().try_sell_yt_exact_in(&atk, &got_yt, &0, &0)) {
                    assert!(got <= paid, "fee_root={fee_root} {split}/{side}: bought YT for {paid}, sold for {got}");
                }
                assert_eq!(w.yt().balance(&w.market), 0);
                assert_eq!(custody_gap(&w), (0, 0), "custody after sell_yt y={y}");
            }
            assert!(w.m().custody_ok());
        }
    }
}

#[test]
fn defence_sell_then_buy_yt_never_profits() {
    let w = World::build(120 * DAY, 0, APY_350, 0);
    w.std_seed();
    let (atk, _face) = w.user_with_py(60_000 * UNIT);
    w.mint_to(&atk, 60_000 * UNIT);
    for y in [1i128, 3, 1_000, 123_457, UNIT, 100 * UNIT, 4_000 * UNIT] {
        let y = y.min(w.yt().balance(&atk));
        let u0 = w.bal(&atk);
        let yt0 = w.yt().balance(&atk);
        let Some(got) = ok_i128(w.m().try_sell_yt_exact_in(&atk, &y, &0, &0)) else { continue };
        let Some(_p) = ok_i128(w.m().try_buy_yt_exact_out(&atk, &y, &w.bal(&atk), &0)) else { continue };
        let yt1 = w.yt().balance(&atk);
        let du = w.bal(&atk) - u0;
        println!("sell {y} YT for {got}, buy back: YT {:+}, USTRY {du:+}", yt1 - yt0);
        assert!(!(yt1 >= yt0 && du > 0), "sold and re-bought YT and ended up with more of both");
    }
}

#[test]
fn defence_buy_yt_refund_goes_to_the_buyer_and_nothing_sticks_to_the_market() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let u = w.user(50_000 * UNIT);
    let before = w.bal(&u);
    let q = w.m().quote_buy_yt(&(1_000 * UNIT));
    let paid = w.m().buy_yt_exact_out(&u, &(1_000 * UNIT), &(40_000 * UNIT), &0);
    assert_eq!(paid, q);
    assert_eq!(before - w.bal(&u), paid);
    assert_eq!(w.yt().balance(&w.market), 0);
    let h = w.s().balance(&w.market);
    assert_eq!((h.receipt, h.yt, h.accrued), (0, 0, 0));
    assert_eq!(custody_gap(&w), (0, 0));
}

#[test]
fn defence_nobody_can_claim_or_move_the_markets_series_position_without_the_markets_auth() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let thief = w.user(0);
    let e = &w.env;
    sign_only(&w, &thief, &w.series, "claim_yield", (w.market.clone(),).into_val(e));
    assert!(w.s().try_claim_yield(&w.market).is_err());
    sign_only(&w, &thief, &w.series, "redeem", (w.market.clone(), UNIT, 0i128).into_val(e));
    assert!(w.s().try_redeem(&w.market, &UNIT, &0).is_err());
    sign_only(&w, &thief, &w.series, "withdraw_receipts", (w.market.clone(), UNIT).into_val(e));
    assert!(w.s().try_withdraw_receipts(&w.market, &UNIT).is_err());
    let ptc = w.pt();
    sign_only(&w, &thief, &ptc.address, "transfer", (w.market.clone(), thief.clone(), UNIT).into_val(e));
    assert!(ptc.try_transfer(&w.market, &thief, &UNIT).is_err());
    w.env.mock_all_auths();
}

/// Donated YT accrues yield to the market's own series holding, and the market has no entry point
/// that calls `claim_yield`, so that yield is stranded for ever (`skim` returns the YT itself, not
/// the yield credited while it sat there). Self-inflicted by the donor; no third party loses.
#[test]
fn exploit_info_yield_credited_to_donated_yt_is_stranded_in_the_series() {
    let w = World::new(120 * DAY);
    w.std_seed();
    let (donor, face) = w.user_with_py(10_000 * UNIT);
    w.yt().transfer(&donor, &w.market, &face);
    w.advance(30 * DAY);
    w.s().sync();
    // Any YT move through the market settles the market's own holding.
    let (u, _) = w.user_with_py(1_000 * UNIT);
    let y = w.yt().balance(&u);
    w.m().sell_yt_exact_in(&u, &y, &0, &0);
    let to = w.user(0);
    let (_, _, yt_x) = w.m().skim(&to);
    let accrued = w.s().balance(&w.market).accrued;
    println!("donated {face} YT; skim returned {yt_x} YT; yield stranded on the market's holding: {accrued}");
    assert!(accrued > 0, "market's holding accrued yield");
    w.env.set_auths(&[]);
    assert!(w.s().try_claim_yield(&w.market).is_err());
    w.env.mock_all_auths();
}

// ===========================================================================
// B-lp: LP share math
// ===========================================================================

#[test]
fn defence_donations_cannot_inflate_shares_or_steal_from_a_later_lp() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let (pt_res0, as_res0) = w.m().reserves();
    let total0 = w.m().total_shares();
    // Attacker joins with the smallest legal deposit, then donates a fortune of every token.
    let atk = w.user(5_000_000 * UNIT);
    let (face_atk, _) = (w.s().deposit_split(&atk, &(2_000_000 * UNIT), &0), 0);
    let atk_shares = w.m().add_liquidity(&atk, &(2_000 * UNIT), &(1_850 * UNIT), &1);
    w.pt().transfer(&atk, &w.market, &(face_atk / 2));
    w.tok().transfer(&atk, &w.market, &(1_000_000 * UNIT));
    w.yt().transfer(&atk, &w.market, &(face_atk / 2));
    assert_eq!(w.m().reserves().0 > pt_res0, true);
    // A victim joins at the recorded ratio: shares come from reserves, not balances.
    let (pr, ar) = w.m().reserves();
    let total = w.m().total_shares();
    let victim = w.user(40_000 * UNIT);
    let vface = w.s().deposit_split(&victim, &(20_000 * UNIT), &0);
    let v_as = vface * ar / pr;
    let v_shares = w.m().add_liquidity(&victim, &vface, &v_as, &1);
    let expect = (vface * total / pr).min(v_as * total / ar);
    assert_eq!(v_shares, expect);
    let (_, vp, va) = w.m().lp_position(&victim);
    assert!(vface - vp <= 3 && v_as - va <= 3, "victim's claim equals what they deposited (±rounding)");
    // The donor gets nothing extra back for the donation.
    let (p, a) = w.m().remove_liquidity(&atk, &atk_shares, &0, &0);
    assert!(p <= 2_000 * UNIT + 5 && a <= 1_850 * UNIT + 5, "got {p},{a}");
    assert!(w.m().custody_ok());
    let _ = (total0, as_res0);
    // Admin sweeps the donation; reserves untouched.
    let to = w.user(0);
    w.m().skim(&to);
    assert_eq!(custody_gap(&w), (0, 0));
}

#[test]
fn defence_add_then_remove_in_one_block_extracts_nothing_on_a_fee_grown_pool() {
    let w = World::new(120 * DAY);
    w.std_seed();
    // Grow reserves-per-share above 1 with real swap fees.
    let t = w.user(400_000 * UNIT);
    w.s().deposit_split(&t, &(100_000 * UNIT), &0);
    for i in 0..60i128 {
        let a = (500 + i * 37) * UNIT;
        let p = w.m().swap_exact_asset_for_pt(&t, &a, &0, &0);
        w.m().swap_exact_pt_for_asset(&t, &p, &0, &0);
    }
    let (pr, ar) = w.m().reserves();
    let total = w.m().total_shares();
    println!("reserves/share after fees: PT {:.6}, USTRY {:.6}", pr as f64 / total as f64, ar as f64 / total as f64);
    let atk = w.user(0);
    w.mint_to(&atk, 2_000 * UNIT);
    w.s().deposit_split(&atk, &(1_000 * UNIT), &0);
    let (p0, a0) = (w.pt().balance(&atk), w.bal(&atk));
    let mut rng = Rng(7);
    let mut worst = (i128::MIN, i128::MIN);
    for _ in 0..300 {
        let (pr, ar) = w.m().reserves();
        let want_pt = 2 + rng.next(5_000) as i128;
        let want_as = want_pt * ar / pr + 1;
        let Some(s) = ok_i128(w.m().try_add_liquidity(&atk, &want_pt, &want_as, &1)) else { continue };
        let _ = w.m().remove_liquidity(&atk, &s, &0, &0);
        worst.0 = worst.0.max(w.pt().balance(&atk) - p0);
        worst.1 = worst.1.max(w.bal(&atk) - a0);
    }
    println!("300 add/remove cycles: best cumulative attacker delta PT {:+}, USTRY {:+}", worst.0, worst.1);
    assert!(worst.0 <= 0 && worst.1 <= 0);
}

#[test]
fn defence_adding_at_a_skewed_ratio_only_pulls_the_proportional_part() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let (pr, ar) = w.m().reserves();
    let total = w.m().total_shares();
    let lp = w.user(300_000 * UNIT);
    let face = w.s().deposit_split(&lp, &(100_000 * UNIT), &0);
    // Offer 3x too much USTRY with a min_shares bound (skips the 0.1% ratio check).
    let offer_as = 3 * face * ar / pr;
    let pt_before = w.pt().balance(&lp);
    let as_before = w.bal(&lp);
    let shares = w.m().add_liquidity(&lp, &face, &offer_as, &1);
    let pulled_pt = pt_before - w.pt().balance(&lp);
    let pulled_as = as_before - w.bal(&lp);
    println!("offered PT {face} USTRY {offer_as}; pulled PT {pulled_pt} USTRY {pulled_as}; shares {shares}");
    assert!(pulled_pt <= face && pulled_as * pr <= face * ar + pr, "only the proportional part is taken");
    assert_eq!(shares, face * total / pr);
    // Without a bound the same offer is refused.
    assert_eq!(
        code(w.m().try_add_liquidity(&lp, &(face / 2), &(3 * face * ar / pr), &0)),
        Error::ImbalancedLiquidity as u32
    );
}

/// JIT liquidity: an LP who is in the pool only around one big trade takes a pro-rata share of
/// that trade's fee (fees are booked straight into the reserves, no vesting). This is the normal
/// constant-fee-AMM trade-off, not a theft: they carry the pool's price risk for that block and
/// take no more than their share of the pool. Printed for the report.
#[test]
fn exploit_info_jit_liquidity_captures_a_pro_rata_slice_of_one_trade_fee() {
    let w = World::build(90 * DAY, MAX_LN_FEE_ROOT, APY_350, 0);
    w.std_seed();
    let jit = w.user(0);
    w.mint_to(&jit, 400_000 * UNIT);
    let f = w.s().deposit_split(&jit, &(100_000 * UNIT), &0);
    let (pr, ar) = w.m().reserves();
    let a_in = f * ar / pr + 1;
    let (p0, a0) = (w.pt().balance(&jit), w.bal(&jit));
    let s = w.m().add_liquidity(&jit, &f, &a_in, &1);
    let share = s as f64 / w.m().total_shares() as f64;
    let trader = w.user(60_000 * UNIT);
    let t_before = w.bal(&trader);
    let p = w.m().swap_exact_asset_for_pt(&trader, &(50_000 * UNIT), &0, &0);
    w.m().swap_exact_pt_for_asset(&trader, &p, &0, &0);
    let paid_in_round_trip = t_before - w.bal(&trader);
    w.m().remove_liquidity(&jit, &s, &0, &0);
    let dpt = w.pt().balance(&jit) - p0;
    let das = w.bal(&jit) - a0;
    println!(
        "JIT LP owns {:.1}% of the pool for one block; trader's round-trip cost {paid_in_round_trip}; JIT delta PT {dpt:+}, USTRY {das:+}",
        share * 100.0
    );
    // Roughly its pool share of the round-trip cost (PT leg valued ~0.926 USTRY each at this NAV).
    let jit_value = das + dpt * 926 / 1000;
    println!("JIT value gained ~{jit_value} vs pool-share of cost {:.0}", share * paid_in_round_trip as f64);
    assert!(jit_value > 0, "fees accrue to whoever is in the pool at the time of the trade");
    assert!((jit_value as f64) < share * paid_in_round_trip as f64 * 1.2, "but never more than its share");
}

/// The exit cannot leave a side at zero: removing every share but the locked 1,000 leaves a
/// positive remainder of both tokens whatever the (in-band) ratio, so the "empty pool" branch
/// that needs the admin's signature is only ever reachable for the very first seed.
#[test]
fn defence_a_remove_never_zeroes_a_reserve_for_any_in_band_ratio() {
    for (split, side) in pools() {
        let w = World::new(90 * DAY);
        let (lp, sh) = w.seed(split * UNIT, side * UNIT);
        w.m().remove_liquidity(&lp, &sh, &0, &0);
        let (pr, ar) = w.m().reserves();
        println!("{split}/{side}: after full exit total_shares {} reserves PT {pr} USTRY {ar}", w.m().total_shares());
        assert_eq!(w.m().total_shares(), MINIMUM_LIQUIDITY);
        assert!(pr > 0 && ar > 0);
    }
}

/// Version 0.2.0's admin co-sign guarded only `total == 0 || a reserve == 0`. After every LP
/// left, the locked 1,000 shares kept both reserves non-zero, so any account could re-seed the
/// drained pool with its own signature (issue #12 / B-1). Since 0.3.0 a pool holding only the
/// locked shares is reopened like a fresh one: admin signature, safe band.
#[test]
fn defence_a_drained_pool_cannot_be_reopened_without_the_admins_signature() {
    let w = World::new(90 * DAY);
    let (lp, shares) = w.std_seed();
    w.m().remove_liquidity(&lp, &shares, &0, &0);
    let (pr, ar) = w.m().reserves();
    let total = w.m().total_shares();
    println!("dust pool: total_shares {total} PT {pr} USTRY {ar}");
    assert_eq!(total, MINIMUM_LIQUIDITY);
    let atk = w.user(1_000_000 * UNIT);
    let face = w.s().deposit_split(&atk, &(400_000 * UNIT), &0);
    let want_as = face * ar / pr;
    let e = &w.env;
    // The exact attacker-only authorization the 0.2.0 exploit used: the proportional pull at the
    // dust ratio, signed by the attacker alone.
    let args = (atk.clone(), face, want_as, 1i128);
    let shares_exp = (face * total / pr).min(want_as * total / ar);
    let pull_pt = shares_exp * pr / total;
    let pull_as = shares_exp * ar / total;
    let ptc = w.pt().address.clone();
    e.mock_auths(&[MockAuth {
        address: &atk,
        invoke: &MockAuthInvoke {
            contract: &w.market,
            fn_name: "add_liquidity",
            args: args.clone().into_val(e),
            sub_invokes: &[
                MockAuthInvoke {
                    contract: &ptc,
                    fn_name: "transfer",
                    args: (atk.clone(), w.market.clone(), pull_pt).into_val(e),
                    sub_invokes: &[],
                },
                MockAuthInvoke {
                    contract: &w.asset,
                    fn_name: "transfer",
                    args: (atk.clone(), w.market.clone(), pull_as).into_val(e),
                    sub_invokes: &[],
                },
            ],
        },
    }]);
    let r = w.m().try_add_liquidity(&args.0, &args.1, &args.2, &args.3);
    e.mock_all_auths();
    assert!(r.is_err(), "reopening a drained pool needs the admin's signature");
    // Nothing moved.
    assert_eq!(w.m().reserves(), (pr, ar));
    assert_eq!(w.m().total_shares(), MINIMUM_LIQUIDITY);
    assert_eq!(w.m().lp_position(&atk).0, 0);
}

/// The admin can reopen a drained pool, at a ratio of its choosing inside the band, priced at the
/// pool's last rate; the locked shares are not locked twice, so a later full exit leaves exactly
/// `MINIMUM_LIQUIDITY` again and the gate keeps applying. (Version 0.2.0 could not reopen it.)
#[test]
fn defence_the_admin_can_reopen_a_drained_pool_inside_the_band() {
    let w = World::new(90 * DAY);
    let (lp, shares) = w.std_seed();
    w.m().remove_liquidity(&lp, &shares, &0, &0);
    let (pr, ar) = w.m().reserves();
    let rate = w.m().last_ln_implied_rate();
    let admin = w.admin.clone();
    w.mint_to(&admin, 400_000 * UNIT);
    let face = w.s().deposit_split(&admin, &(10_000 * UNIT), &0);

    // Outside the band is refused, even for the admin.
    assert_eq!(
        code(w.m().try_add_liquidity(&admin, &face, &(10 * UNIT), &0)),
        Error::ImbalancedLiquidity as u32
    );
    assert_eq!(
        code(w.m().try_add_liquidity(&admin, &(10 * UNIT), &(200_000 * UNIT), &0)),
        Error::ImbalancedLiquidity as u32
    );
    assert_eq!(w.m().reserves(), (pr, ar));

    // Inside the band, at a ratio unrelated to the dust ratio.
    let pt_before = w.pt().balance(&admin);
    let as_before = w.bal(&admin);
    let minted = w.m().add_liquidity(&admin, &face, &(30_000 * UNIT), &0);
    let (pr2, ar2) = w.m().reserves();
    assert_eq!(pr2, pr + face);
    assert_eq!(ar2, ar + 30_000 * UNIT);
    assert_eq!(pt_before - w.pt().balance(&admin), face);
    assert_eq!(as_before - w.bal(&admin), 30_000 * UNIT);
    assert_eq!(w.m().total_shares(), MINIMUM_LIQUIDITY + minted);
    assert_eq!(w.m().lp_position(&admin).0, minted);
    // The rate is untouched: the dust ratio does not get a say in it.
    assert_eq!(w.m().last_ln_implied_rate(), rate);
    assert_eq!(custody_gap(&w), (0, 0));
    // The admin cannot take out more than it put in plus the dust, and loses at most the locked
    // sliver (1,000 / total shares of its deposit, about 1e-6 here).
    let (pt_out, as_out) = w.m().remove_liquidity(&admin, &minted, &0, &0);
    assert!(pt_out <= face + pr && as_out <= 30_000 * UNIT + ar);
    assert!(pt_out >= face - face / 1_000_000 && as_out >= 30_000 * UNIT - 30_000 * UNIT / 1_000_000);
    // Back to the locked-shares-only state, so the gate still applies.
    assert_eq!(w.m().total_shares(), MINIMUM_LIQUIDITY);
    let atk = w.user(1_000 * UNIT);
    let f = w.s().deposit_split(&atk, &(400 * UNIT), &0);
    let (pr3, ar3) = w.m().reserves();
    sign_only(&w, &atk, &w.market, "add_liquidity", (atk.clone(), f, 400 * UNIT, 1i128).into_val(&w.env));
    let r = w.m().try_add_liquidity(&atk, &f, &(400 * UNIT), &1);
    w.env.mock_all_auths();
    assert!(r.is_err());
    assert_eq!(w.m().reserves(), (pr3, ar3));
}

/// After a reopen the pool is live again: a stranger adds liquidity with only their own
/// signature, at the pool's ratio, and trades work.
#[test]
fn defence_a_reopened_pool_is_permissionless_and_trades() {
    let w = World::new(90 * DAY);
    let (lp, shares) = w.std_seed();
    w.m().remove_liquidity(&lp, &shares, &0, &0);
    let admin = w.admin.clone();
    w.mint_to(&admin, 400_000 * UNIT);
    let face = w.s().deposit_split(&admin, &(50_000 * UNIT), &0);
    w.m().add_liquidity(&admin, &face, &(50_000 * UNIT), &0);

    let (pr, ar) = w.m().reserves();
    let u = w.user(100_000 * UNIT);
    let f = w.s().deposit_split(&u, &(10_000 * UNIT), &0);
    let want_as = f * ar / pr;
    let total = w.m().total_shares();
    let s_exp = (f * total / pr).min(want_as * total / ar);
    let pull_pt = s_exp * pr / total;
    let pull_as = s_exp * ar / total;
    let ptc = w.pt().address.clone();
    let e = &w.env;
    e.mock_auths(&[MockAuth {
        address: &u,
        invoke: &MockAuthInvoke {
            contract: &w.market,
            fn_name: "add_liquidity",
            args: (u.clone(), f, want_as, 1i128).into_val(e),
            sub_invokes: &[
                MockAuthInvoke {
                    contract: &ptc,
                    fn_name: "transfer",
                    args: (u.clone(), w.market.clone(), pull_pt).into_val(e),
                    sub_invokes: &[],
                },
                MockAuthInvoke {
                    contract: &w.asset,
                    fn_name: "transfer",
                    args: (u.clone(), w.market.clone(), pull_as).into_val(e),
                    sub_invokes: &[],
                },
            ],
        },
    }]);
    let r = w.m().try_add_liquidity(&u, &f, &want_as, &1);
    e.mock_all_auths();
    assert!(r.is_ok(), "a live pool stays permissionless: {r:?}");

    let t = w.user(5_000 * UNIT);
    let before = w.pt().balance(&t);
    w.m().swap_exact_asset_for_pt(&t, &(1_000 * UNIT), &0, &0);
    assert!(w.pt().balance(&t) > before);
}

/// The dust a reopen inherits stays with the locked shares: the reopening LP is priced at the
/// share price they imply, so its claim equals its deposit (to rounding) and it walks away with
/// no more value than it brought, dust or not.
#[test]
fn defence_a_reopen_cannot_extract_the_dust() {
    let w = World::new(90 * DAY);
    let (lp, shares) = w.std_seed();
    // Fees and NAV growth make the locked shares worth a little more than 1 stroop each.
    w.advance(10 * DAY);
    let t = w.user(20_000 * UNIT);
    for _ in 0..4 {
        w.m().swap_exact_asset_for_pt(&t, &(2_000 * UNIT), &0, &0);
        let pt = w.pt().balance(&t);
        w.m().swap_exact_pt_for_asset(&t, &(pt / 2), &0, &0);
    }
    w.m().remove_liquidity(&lp, &shares, &0, &0);
    let (dpt, das) = w.m().reserves();
    println!("dust: PT {dpt} USTRY {das}");
    assert!(dpt < UNIT && das < UNIT, "dust is a sliver of a unit");

    let admin = w.admin.clone();
    w.mint_to(&admin, 400_000 * UNIT);
    let side = 20_000 * UNIT;
    let face = w.s().deposit_split(&admin, &(20_000 * UNIT), &0);
    let minted = w.m().add_liquidity(&admin, &face, &side, &0);
    // USD per USTRY stroop, from the market's own valuation of its USTRY reserve.
    let (pr, ar) = w.m().reserves();
    let usd = |a: i128| a * w.m().asset_reserve_usd() / ar;
    let (po, ao) = w.m().remove_liquidity(&admin, &minted, &0, &0);
    let value_in = face + usd(side);
    let value_out = po + usd(ao);
    println!("value in {value_in} out {value_out} (dust PT {dpt} USTRY {das}, reserves {pr}/{ar})");
    assert!(value_out <= value_in + 5, "the dust was not paid out: {value_out} > {value_in}");
    assert!(value_out >= value_in - value_in / 1_000_000, "and the LP is not shaved either");
    assert_eq!(w.m().total_shares(), MINIMUM_LIQUIDITY);
    // The dust is still in the pool, with the locked shares.
    let (dpt2, das2) = w.m().reserves();
    assert!(dpt2 >= dpt && das2 >= das || (dpt2 + usd(das2)) >= (dpt + usd(das)) - 5);
}

/// Drain and reopen the pool several times, at ratios from 5% to 95% PT, with a second LP and a
/// trade in between: the locked shares stay exactly `MINIMUM_LIQUIDITY`, custody always equals
/// the booked reserves, and nobody leaves with more than they could have claimed.
#[test]
fn defence_repeated_drain_and_reopen_cycles_keep_the_invariants() {
    let w = World::new(120 * DAY);
    let admin = w.admin.clone();
    w.mint_to(&admin, 2_000_000 * UNIT);
    let (lp0, sh0) = w.std_seed();
    w.m().remove_liquidity(&lp0, &sh0, &0, &0);
    for (split, side) in [(10_000i128, 90_000i128), (50_000, 50_000), (90_000, 10_000), (3_000, 60_000), (40_000, 41_000)] {
        assert_eq!(w.m().total_shares(), MINIMUM_LIQUIDITY);
        let (dpt, das) = w.m().reserves();
        let face = w.s().deposit_split(&admin, &(split * UNIT), &0);
        let a_sh = w.m().add_liquidity(&admin, &face, &(side * UNIT), &0);
        assert_eq!(w.m().total_shares(), MINIMUM_LIQUIDITY + a_sh);
        assert_eq!(custody_gap(&w), (0, 0));
        // a stranger joins the live pool and trades happen
        let (pr, ar) = w.m().reserves();
        let u = w.user(60_000 * UNIT);
        let f = w.s().deposit_split(&u, &(2_000 * UNIT), &0);
        let u_sh = w.m().add_liquidity(&u, &f, &(f * ar / pr), &1);
        assert_eq!(w.m().total_shares(), MINIMUM_LIQUIDITY + a_sh + u_sh);
        let t = w.user(3_000 * UNIT);
        w.m().swap_exact_asset_for_pt(&t, &(500 * UNIT), &0, &0);
        assert_eq!(custody_gap(&w), (0, 0));
        // exit in the order stranger, admin; the admin's exit leaves only the locked shares
        let (u_pt, u_as) = w.m().remove_liquidity(&u, &u_sh, &0, &0);
        assert!(u_pt > 0 && u_as > 0);
        let (pt_out, as_out) = w.m().remove_liquidity(&admin, &a_sh, &0, &0);
        assert!(pt_out > 0 && as_out > 0);
        assert_eq!(w.m().total_shares(), MINIMUM_LIQUIDITY);
        assert_eq!(custody_gap(&w), (0, 0));
        let (dpt2, das2) = w.m().reserves();
        assert!(dpt2 > 0 && das2 > 0);
        println!("cycle {split}/{side}: dust PT {dpt}->{dpt2}, USTRY {das}->{das2}");
    }
}

#[test]
fn defence_only_the_admin_can_open_an_empty_pool_and_only_inside_the_band() {
    let w = World::new(90 * DAY);
    let admin = w.admin.clone();
    let seed_pt_split = 10_000 * UNIT;
    // admin == lp: one signature, but the band still binds.
    let lp = admin.clone();
    w.mint_to(&lp, 400_000 * UNIT);
    let face = w.s().deposit_split(&lp, &seed_pt_split, &0);
    // 99.9% PT: refused even for the admin.
    assert_eq!(
        code(w.m().try_add_liquidity(&lp, &face, &(10 * UNIT), &0)),
        Error::ImbalancedLiquidity as u32
    );
    // A third party cannot use a signature of the admin's on a different call.
    let atk = w.user(50_000 * UNIT);
    let f2 = w.s().deposit_split(&atk, &(10_000 * UNIT), &0);
    sign_only(&w, &admin, &w.market, "pause", ().into_val(&w.env));
    let r = w.m().try_add_liquidity(&atk, &f2, &(10_000 * UNIT), &0);
    w.env.mock_all_auths();
    assert!(r.is_err());
    assert_eq!(w.m().reserves(), (0, 0));
    // admin == lp opens it at a sane ratio.
    assert!(w.m().try_add_liquidity(&lp, &face, &(10_000 * UNIT), &0).is_ok());
}

// ===========================================================================
// B-auth
// ===========================================================================

#[test]
fn defence_every_user_entry_needs_that_users_own_signature() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let (victim, face) = w.user_with_py(5_000 * UNIT);
    w.mint_to(&victim, 5_000 * UNIT);
    let (vlp, vshares) = {
        let v = w.user(30_000 * UNIT);
        let f = w.s().deposit_split(&v, &(10_000 * UNIT), &0);
        let (pr, ar) = w.m().reserves();
        let s = w.m().add_liquidity(&v, &f, &(f * ar / pr), &1);
        (v, s)
    };
    let atk = w.user(1_000 * UNIT);
    let e = &w.env;
    let m = &w.market;
    let calls: StdVec<(&'static str, soroban_sdk::Vec<soroban_sdk::Val>)> = std::vec![
        ("swap_exact_pt_for_asset", (victim.clone(), 1_000i128, 0i128, 0u32).into_val(e)),
        ("swap_exact_asset_for_pt", (victim.clone(), 1_000i128, 0i128, 0u32).into_val(e)),
        ("buy_yt_exact_out", (victim.clone(), 1_000i128, 5_000i128, 0u32).into_val(e)),
        ("sell_yt_exact_in", (victim.clone(), face / 2, 0i128, 0u32).into_val(e)),
        ("add_liquidity", (victim.clone(), 1_000i128, 1_000i128, 1i128).into_val(e)),
        ("remove_liquidity", (vlp.clone(), vshares, 0i128, 0i128).into_val(e)),
    ];
    let (pt0, yt0, as0, sh0) = (w.pt().balance(&victim), w.yt().balance(&victim), w.bal(&victim), w.m().lp_position(&vlp).0);
    for (f, args) in calls {
        // The attacker signs the exact call, but the victim's own authorization is missing.
        sign_only(&w, &atk, m, f, args);
        let r = match f {
            "swap_exact_pt_for_asset" => w.m().try_swap_exact_pt_for_asset(&victim, &1_000, &0, &0).is_err(),
            "swap_exact_asset_for_pt" => w.m().try_swap_exact_asset_for_pt(&victim, &1_000, &0, &0).is_err(),
            "buy_yt_exact_out" => w.m().try_buy_yt_exact_out(&victim, &1_000, &5_000, &0).is_err(),
            "sell_yt_exact_in" => w.m().try_sell_yt_exact_in(&victim, &(face / 2), &0, &0).is_err(),
            "add_liquidity" => w.m().try_add_liquidity(&victim, &1_000, &1_000, &1).is_err(),
            _ => w.m().try_remove_liquidity(&vlp, &vshares, &0, &0).is_err(),
        };
        assert!(r, "{f} must need the user's signature");
    }
    w.env.mock_all_auths();
    assert_eq!((w.pt().balance(&victim), w.yt().balance(&victim), w.bal(&victim), w.m().lp_position(&vlp).0), (pt0, yt0, as0, sh0));
}

#[test]
fn defence_every_admin_entry_needs_the_admins_signature() {
    let w = World::new(90 * DAY);
    w.std_seed();
    let atk = w.user(0);
    let e = &w.env;
    let m = &w.market;
    let h = BytesN::from_array(e, &[7; 32]);
    macro_rules! only_atk {
        ($name:literal, $args:expr, $call:expr) => {{
            sign_only(&w, &atk, m, $name, $args.into_val(e));
            let r = $call;
            w.env.mock_all_auths();
            assert!(r, "{} must be admin-only", $name);
        }};
    }
    only_atk!("pause", (), w.m().try_pause().is_err());
    only_atk!("unpause", (), w.m().try_unpause().is_err());
    only_atk!("skim", (atk.clone(),), w.m().try_skim(&atk).is_err());
    only_atk!("set_treasury", (atk.clone(),), w.m().try_set_treasury(&atk).is_err());
    only_atk!("schedule_fee_params", (0i128, 5_000u32), w.m().try_schedule_fee_params(&0, &5_000).is_err());
    only_atk!("apply_fee_params", (), w.m().try_apply_fee_params().is_err());
    only_atk!("cancel_fee_params", (), w.m().try_cancel_fee_params().is_err());
    only_atk!("propose_admin", (atk.clone(),), w.m().try_propose_admin(&atk).is_err());
    only_atk!("cancel_admin_transfer", (), w.m().try_cancel_admin_transfer().is_err());
    only_atk!("set_timelock", (86_400u64,), w.m().try_set_timelock(&86_400).is_err());
    only_atk!("schedule_upgrade", (h.clone(),), w.m().try_schedule_upgrade(&h).is_err());
    only_atk!("apply_upgrade", (), w.m().try_apply_upgrade().is_err());
    only_atk!("cancel_upgrade", (), w.m().try_cancel_upgrade().is_err());
    // accept_admin with nothing pending, then with someone else pending.
    only_atk!("accept_admin", (), w.m().try_accept_admin().is_err());
    let friend = w.user(0);
    w.m().propose_admin(&friend);
    only_atk!("accept_admin", (), w.m().try_accept_admin().is_err());
    w.m().cancel_admin_transfer();
    assert_eq!(w.m().admin(), w.admin);
    // initialize cannot be replayed, and on a fresh market it needs the admin too.
    let fresh = World::unbound(90 * DAY);
    let a2 = fresh.user(0);
    fresh.env.mock_auths(&[MockAuth {
        address: &a2,
        invoke: &MockAuthInvoke {
            contract: &fresh.market,
            fn_name: "initialize",
            args: (fresh.series.clone(), 40 * SCALAR_12, FEE_ROOT_010, APY_350, 0u32).into_val(&fresh.env),
            sub_invokes: &[],
        },
    }]);
    assert!(fresh.m().try_initialize(&fresh.series, &(40 * SCALAR_12), &FEE_ROOT_010, &APY_350, &0).is_err());
}

// ===========================================================================
// B-fees: bounds, timelock, treasury accounting
// ===========================================================================

#[test]
fn defence_fee_parameters_are_bounded_and_timelocked() {
    let w = World::new(90 * DAY);
    assert!(w.m().try_schedule_fee_params(&(MAX_LN_FEE_ROOT + 1), &0).is_err());
    assert!(w.m().try_schedule_fee_params(&-1, &0).is_err());
    assert!(w.m().try_schedule_fee_params(&0, &(MAX_TREASURY_FEE_SHARE_BPS + 1)).is_err());
    let eta = w.m().schedule_fee_params(&MAX_LN_FEE_ROOT, &MAX_TREASURY_FEE_SHARE_BPS);
    assert!(eta >= w.now() + 86_400, "timelock is at least 24h");
    assert_eq!(code(w.m().try_apply_fee_params()), Error::TimelockNotElapsed as u32);
    // The timelock itself cannot be shortened below 24h or stretched past 30d.
    assert!(w.m().try_set_timelock(&3_600).is_err());
    assert!(w.m().try_set_timelock(&(31 * DAY)).is_err());
    // A re-schedule restarts the clock.
    w.skip(DAY / 2);
    let eta2 = w.m().schedule_fee_params(&0, &0);
    assert!(eta2 > eta);
    w.skip(DAY / 2 + 1);
    assert_eq!(code(w.m().try_apply_fee_params()), Error::TimelockNotElapsed as u32);
    w.skip(DAY);
    w.m().apply_fee_params();
    assert_eq!(w.m().ln_fee_root(), 0);
    assert_eq!(w.m().treasury_fee_share_bps(), 0);
    assert_eq!(code(w.m().try_apply_fee_params()), MarketError::NoPendingChange as u32);
}

/// Random operations with every actor active. After EVERY operation: held == recorded reserve for
/// PT and USTRY exactly (no leakage that `skim` could sweep, no phantom reserve), the treasury's
/// balance equals `treasury_earned`, the market never holds YT or receipts, and supply invariants hold.
#[test]
fn defence_random_ops_keep_held_equal_to_reserve_and_treasury_exact() {
    let w = World::build(100 * DAY, FEE_ROOT_010, APY_350, 5_000);
    let (lp0, _) = w.std_seed();
    let mut actors = StdVec::new();
    actors.push(lp0);
    for _ in 0..4 {
        actors.push(w.user(60_000 * UNIT));
    }
    let nav = UstryNavClient::new(&w.env, &w.nav);
    let mut rng = Rng(0xfeed_beef_1234);
    let mut ok = [0u32; 10];
    for step in 0..450 {
        let a = actors[rng.next(actors.len() as u64) as usize].clone();
        let big = rng.next(4) == 0;
        let amt = (rng.next(20_000) as i128 + 1) * if big { UNIT } else { UNIT / 100 };
        let op = rng.next(10) as usize;
        let done = match op {
            0 => w.s().try_deposit_split(&a, &amt.min(w.bal(&a).max(1)), &0).is_ok(),
            1 => w.m().try_buy_yt_exact_out(&a, &amt, &w.bal(&a).max(1), &0).is_ok(),
            2 => {
                let y = w.yt().balance(&a).min(amt);
                y > 0 && w.m().try_sell_yt_exact_in(&a, &y, &0, &0).is_ok()
            }
            3 => {
                let p = w.pt().balance(&a).min(amt);
                p > 0 && w.m().try_swap_exact_pt_for_asset(&a, &p, &0, &0).is_ok()
            }
            4 => w.m().try_swap_exact_asset_for_pt(&a, &amt.min(w.bal(&a)).max(1), &0, &0).is_ok(),
            5 => {
                let (pr, ar) = w.m().reserves();
                let p = w.pt().balance(&a).min(amt);
                let x = (p * ar / pr).min(w.bal(&a));
                p > 0 && x > 0 && w.m().try_add_liquidity(&a, &p, &x, &1).is_ok()
            }
            6 => {
                let s = w.m().lp_position(&a).0 / (1 + rng.next(4) as i128);
                s > 0 && w.m().try_remove_liquidity(&a, &s, &0, &0).is_ok()
            }
            7 => w.s().try_claim_yield(&a).is_ok(),
            8 => {
                let n = w.pt().balance(&a).min(w.yt().balance(&a)).min(amt);
                n > 0 && w.s().try_redeem(&a, &n, &0).is_ok()
            }
            _ => {
                w.skip(rng.next(8 * 3_600) + 60);
                let _ = nav.try_publish(&World::nav_at(w.now()), &w.now());
                true
            }
        };
        if done {
            ok[op] += 1;
        }
        assert_eq!(custody_gap(&w), (0, 0), "step {step} op {op}: held != reserve");
        assert_eq!(w.bal(&w.treasury), w.m().treasury_earned(), "step {step}: treasury accounting");
        let mh = w.s().balance(&w.market);
        assert_eq!((mh.yt, mh.receipt, mh.accrued), (0, 0, 0), "step {step}: market keeps nothing but PT");
        let st = w.s().state();
        assert!(w.bal(&w.series) >= st.receipts + st.backing);
    }
    println!("random ops ok by kind {ok:?}; treasury earned {}", w.m().treasury_earned());
    assert!(ok.iter().filter(|c| **c > 0).count() >= 8);
}

// ===========================================================================
// B-maturity / pause / TTL
// ===========================================================================

#[test]
fn defence_at_the_expiry_second_trading_and_entry_close_but_exits_open() {
    let term = 30 * DAY;
    let w = World::new(term);
    let (lp, shares) = w.std_seed();
    let (h, face) = w.user_with_py(2_000 * UNIT);
    let trader = w.user(5_000 * UNIT);
    w.advance(term - 2);
    // One second before expiry everything still works and does not panic on the extreme curve.
    w.skip(1);
    assert!(w.m().try_swap_exact_asset_for_pt(&trader, &(10 * UNIT), &0, &0).is_ok());
    assert!(w.m().try_sell_yt_exact_in(&h, &(face / 2), &0, &0).is_ok());
    w.skip(1);
    assert_eq!(w.now(), w.expiry);
    assert_eq!(code(w.m().try_swap_exact_asset_for_pt(&trader, &UNIT, &0, &0)), Error::SeriesExpired as u32);
    assert_eq!(code(w.m().try_swap_exact_pt_for_asset(&h, &1_000, &0, &0)), Error::SeriesExpired as u32);
    assert!(w.m().try_buy_yt_exact_out(&trader, &UNIT, &UNIT, &0).is_err());
    assert!(w.m().try_sell_yt_exact_in(&h, &1_000, &0, &0).is_err());
    let pos = w.user(1_000 * UNIT);
    assert!(w.m().try_add_liquidity(&pos, &1_000, &1_000, &1).is_err());
    // Exit, even while ALSO paused.
    w.m().pause();
    let (p, a) = w.m().remove_liquidity(&lp, &shares, &0, &0);
    assert!(p > 0 && a > 0);
    w.skip(120);
    w.publish(World::nav_at(w.now()));
    w.s().finalize();
    let paid = w.s().redeem(&lp, &p, &0);
    assert!(paid > 0);
    // Whatever is left in the market is exactly the locked sliver.
    assert_eq!(custody_gap(&w), (0, 0));
    let (pr, ar) = w.m().reserves();
    println!("post-exit market dust: PT {pr}, USTRY {ar} (locked-share remainder)");
    assert!(pr < 5_000 && ar < 5_000);
}

#[test]
fn defence_lp_share_entries_are_bumped_past_expiry_and_anyone_can_keep_them_alive() {
    let w = World::new(90 * DAY);
    let (lp, _) = w.std_seed();
    let key = storage::DataKey::Shares(lp.clone());
    let seq = w.env.ledger().sequence();
    let ttl = w.env.as_contract(&w.market, || w.env.storage().persistent().get_ttl(&key));
    let need = ((90 + 30) * DAY / 5) as u32;
    println!("LP entry ttl {ttl} ledgers (need {need} to cover expiry + 30d), sequence {seq}");
    assert!(ttl >= need - 5, "ttl {ttl} < {need}");
    let itl = w.env.as_contract(&w.market, || w.env.storage().instance().get_ttl());
    println!("market instance ttl {itl} ledgers (= {} days)", itl as u64 * 5 / DAY);
    assert!(itl >= spield_shared::ttl::MIN_BUMP_LEDGERS);
    // Permissionless bump works for a stranger and for an address with no position (no-op).
    let stranger = w.user(0);
    w.skip(40 * DAY);
    w.m().bump_lp(&lp);
    w.m().bump_lp(&stranger);
    let ttl2 = w.env.as_contract(&w.market, || w.env.storage().persistent().get_ttl(&key));
    assert!(ttl2 >= need - 5 - (40 * DAY / 5) as u32);
}

// ===========================================================================
// B-boundaries
// ===========================================================================

#[test]
fn defence_boundary_amounts_revert_cleanly_or_leave_the_pool_in_band() {
    for (split, side) in [(100_000i128, 100_000i128), (196_000, 4_000), (4_000, 196_000)] {
        let w = round_trip_world(FEE_ROOT_010, 2_000, split, side, 90 * DAY);
        let atk = w.user(6_000_000 * UNIT);
        w.s().deposit_split(&atk, &(3_000_000 * UNIT), &0);
        let (pr, ar) = w.m().reserves();
        let snap = |w: &World| {
            (w.m().reserves(), w.pt().balance(&w.market), w.bal(&w.market), w.bal(&w.treasury), w.m().total_shares())
        };
        let in_band = |w: &World| {
            let (p, _) = w.m().reserves();
            let usd = w.m().asset_reserve_usd();
            let prop = p * SCALAR_12 / (p + usd);
            assert!(
                (SAFE_MIN_PROPORTION..=SAFE_MAX_PROPORTION).contains(&prop),
                "pool left outside the safe band: {prop}"
            );
        };
        let mut clean = 0;
        let mut traded = 0;
        macro_rules! probe {
            ($call:expr) => {{
                let s0 = snap(&w);
                match $call {
                    Ok(Ok(_)) => {
                        traded += 1;
                        assert_eq!(custody_gap(&w), (0, 0));
                        in_band(&w);
                    }
                    _ => {
                        clean += 1;
                        assert_eq!(snap(&w), s0, "a refused call moved something");
                    }
                }
            }};
        }
        for n in [1, 2, pr / 1_000, pr / 2, pr - 1, pr, pr + 1, pr * 2, i128::MAX / 4, i128::MAX] {
            probe!(w.m().try_swap_exact_pt_for_asset(&atk, &n, &0, &0));
        }
        for a in [1, 2, ar / 1_000, ar / 2, ar - 1, ar, ar + 1, ar * 2, i128::MAX / 4, i128::MAX] {
            probe!(w.m().try_swap_exact_asset_for_pt(&atk, &a, &0, &0));
        }
        let (pr, _ar) = w.m().reserves();
        for y in [1, 2, pr / 1_000, pr / 4, pr - 1, pr, pr + 1, i128::MAX] {
            probe!(w.m().try_buy_yt_exact_out(&atk, &y, &(5_000_000 * UNIT), &0));
        }
        for y in [1, 2, pr / 1_000, pr / 4, pr - 1, pr, pr + 1, i128::MAX] {
            let y = y.min(w.yt().balance(&atk));
            if y > 0 {
                probe!(w.m().try_sell_yt_exact_in(&atk, &y, &0, &0));
            }
        }
        let total = w.m().total_shares();
        for sh in [0, -1, total, total + 1, i128::MAX] {
            probe!(w.m().try_remove_liquidity(&atk, &sh, &0, &0));
        }
        println!("{split}/{side}: {traded} boundary calls traded (all in band, custody exact), {clean} refused with no state change");
    }
}

// ===========================================================================
// B-griefing / liveness
// ===========================================================================

/// Cap squatting (#11, fixed in series 0.4.0). Anyone can still fill the series' receipt `cap`
/// with plain receipts (no split, no fee) and withdraw at no cost but the float, but that no
/// longer blocks YT buys: they mint through the separate `split_cap`. Filling the split cap needs
/// a fresh NAV and holding real PT and YT, the case `mainnet_audit_test` MN-5 measures.
#[test]
fn defence_a_receipt_squatter_cannot_block_yt_buys() {
    let w = World::new(90 * DAY);
    let (lp, shares) = w.std_seed();
    let cfg = w.s().config();
    let st = w.s().state();
    let room = cfg.cap - st.receipts;
    let griefer = w.user(room);
    w.s().deposit(&griefer, &room);
    let buyer = w.user(5_000 * UNIT);
    // The receipt cap is full: plain deposits are refused...
    assert!(w.s().try_deposit(&buyer, &1).is_err());
    // ...but YT buys and every other market path still work.
    assert!(w.m().try_buy_yt_exact_out(&buyer, &(100 * UNIT), &(200 * UNIT), &0).is_ok());
    assert!(w.m().try_swap_exact_asset_for_pt(&buyer, &(100 * UNIT), &0, &0).is_ok());
    // The griefer is whole the moment they stop.
    let before = w.bal(&griefer);
    w.s().withdraw_receipts(&griefer, &room);
    assert_eq!(w.bal(&griefer) - before, room);
    w.m().remove_liquidity(&lp, &shares, &0, &0);
}

/// What the opt-in `scripts/prepay_ttl.mjs` does right after deploy for a long series: extend the
/// instance past expiry + a 30-day exit window (a native test contract has no code entry to extend).
fn deploy_prepay(w: &World, term: u64) {
    let target = ((term + 60 * DAY) / 5) as u32;
    w.env.deployer().extend_ttl_for_contract_instance(w.market.clone(), target, target);
}

/// The market instance (reserves, token addresses, admin) used to be bumped only to 30-60 days of
/// TTL, so after 60 idle days it was archived and the next call, including an LP exit, needed a
/// restore first (issue #14 / B-3). A 180-day term is longer than the 120 days mainnet gives a new
/// entry, so this is the case the opt-in prepay is for: it outlives maturity + 30 days untouched.
#[test]
fn defence_market_instance_is_prepaid_past_maturity() {
    let w = World::new(180 * DAY);
    let (_lp, _) = w.std_seed();
    deploy_prepay(&w, 180 * DAY);
    let itl = w.env.as_contract(&w.market, || w.env.storage().instance().get_ttl());
    println!("after deploy, seed and prepay: instance ttl {} days", itl as u64 * 5 / DAY);
    assert!(itl as u64 * 5 >= 180 * DAY + 30 * DAY, "outlives maturity + 30 days");
    // Idle for the whole term and the exit window: the instance is still there for an exit.
    w.skip(180 * DAY + 29 * DAY);
    assert!(w.env.as_contract(&w.market, || w.env.storage().instance().get_ttl()) > 0);
}

/// Users never pay to renew the market (USTRY-ISSUES decision 4): outside its final 7 days no call
/// renews the instance (or code), so a call costs no rent. Only as a last resort, still in use in
/// that final week, does a call renew it (to at least 30 days) rather than let it archive.
#[test]
fn defence_instance_renews_only_as_a_last_resort() {
    let w = World::new(180 * DAY);
    let (lp, shares) = w.std_seed();
    deploy_prepay(&w, 180 * DAY);
    let ttl = |w: &World| w.env.as_contract(&w.market, || w.env.storage().instance().get_ttl());
    let t0 = ttl(&w);
    // A day of trading, then a month: no call renews anything.
    let t = w.user(1_000 * UNIT);
    w.skip(DAY);
    w.m().swap_exact_asset_for_pt(&t, &(10 * UNIT), &0, &0);
    w.skip(30 * DAY);
    let pt = w.m().swap_exact_asset_for_pt(&t, &(10 * UNIT), &0, &0);
    w.m().swap_exact_pt_for_asset(&t, &pt, &0, &0);
    assert_eq!(ttl(&w), t0 - 31 * 17_280, "no renewal outside the final week");
    // Keep the LP's own entry alive (permissionless bump_lp) until the instance itself is in its
    // final week, which never renews the instance on the way.
    while (ttl(&w) as u64) * 5 >= 7 * DAY + 10 * DAY {
        let before = ttl(&w);
        w.skip(10 * DAY);
        w.m().bump_lp(&lp);
        assert_eq!(ttl(&w), before - 10 * 17_280, "bump_lp renews only the LP entry");
    }
    // Land three days before archival (inside the final week, never past it).
    w.skip(ttl(&w) as u64 * 5 - 3 * DAY);
    assert!((ttl(&w) as u64) * 5 < 7 * DAY && ttl(&w) > 0, "in the final week, not archived");
    w.m().remove_liquidity(&lp, &(shares / 2), &0, &0);
    assert!((ttl(&w) as u64) * 5 >= 29 * DAY, "the last-resort renewal keeps the market alive");
}
