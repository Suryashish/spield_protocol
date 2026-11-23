//! Mainnet-profile audit tests (see `proper-test-of-ustry.md`, "Mainnet / guarded launch").
//!
//! Mainnet has **no Spield relay**: the series reads RedStone's SEP-40 wrapper directly and
//! nothing calls `sync()` on a schedule. These tests reproduce that setting:
//!
//! * `RedStoneLike` behaves like the live wrapper as read on 2026-11-21: oldest-first records,
//!   **only the last 10 retained**, a heartbeat of ~43,215 s, `base = Other(USD)`, 8 decimals;
//! * series parameters are `scripts/ustry_v2.mjs`' guarded-launch mainnet profile (30-day term,
//!   `max_age` 90,000, `grace` 7 days, `max_apr_bps` 800, cap 1,000 USTRY, `window` 16). MN-3
//!   also runs the previous 2000 for comparison;
//! * the market uses `deploy_ustry_market.mjs`' defaults (scalar root 160, fee root 10 bps,
//!   opening APY 3.5%, treasury share 2000 bps).

extern crate std;

use super::*;
use soroban_sdk::{contract, contractimpl, symbol_short, Symbol};
use spield_ustry_series::{Asset as SAsset, PriceData as SPrice};
use std::println;

const RETAINED: u32 = 10;
const HEARTBEAT: u64 = 43_215;
/// The guarded-launch profile (scripts/ustry_v2.mjs): 25 h, so one late 12 h heartbeat is tolerated.
const MAX_AGE: u64 = 90_000;
/// The guarded-launch `max_apr_bps`.
const APR: u32 = 800;
const GRACE: u64 = 7 * DAY;
const CAP: i128 = 1_000 * UNIT;

#[contract]
pub struct RedStoneLike;

#[contractimpl]
impl RedStoneLike {
    pub fn push(env: Env, price: i128, timestamp: u64) {
        let mut h: soroban_sdk::Vec<SPrice> = env
            .storage()
            .instance()
            .get(&symbol_short!("h"))
            .unwrap_or_else(|| soroban_sdk::Vec::new(&env));
        h.push_back(SPrice { price, timestamp });
        while h.len() > RETAINED {
            h.pop_front();
        }
        env.storage().instance().set(&symbol_short!("h"), &h);
    }
    pub fn base(env: Env) -> SAsset {
        SAsset::Other(Symbol::new(&env, "USD"))
    }
    pub fn decimals(_env: Env) -> u32 {
        8
    }
    pub fn prices(env: Env, _asset: SAsset, records: u32) -> Option<soroban_sdk::Vec<SPrice>> {
        let h: soroban_sdk::Vec<SPrice> = env.storage().instance().get(&symbol_short!("h"))?;
        let from = h.len().saturating_sub(records);
        Some(h.slice(from..))
    }
}

struct Mw {
    env: Env,
    asset: Address,
    feed: Address,
    series: Address,
    market: Address,
    expiry: u64,
    last_print: core::cell::Cell<u64>,
}

impl Mw {
    fn new(max_apr_bps: u32) -> Self {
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
        let feed = env.register(RedStoneLike, ());
        RedStoneLikeClient::new(&env, &feed).push(&P0, &START);
        let expiry = START + 30 * DAY;
        let series = env.register(
            UstrySeries,
            (
                admin.clone(),
                asset.clone(),
                feed.clone(),
                expiry,
                SeriesParams { max_age: MAX_AGE, grace: GRACE, max_apr_bps, cap: CAP, split_cap: CAP, window: 16 },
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
        let treasury = Address::generate(&env);
        let market = env.register(UstryMarket, (admin.clone(), treasury));
        UstryMarketClient::new(&env, &market).initialize(
            &series,
            &(160 * SCALAR_12),
            &(SCALAR_12 / 1_000),
            &(SCALAR_12 * 35 / 1_000),
            &2_000,
        );
        Self { env, asset, feed, series, market, expiry, last_print: core::cell::Cell::new(START) }
    }
    fn s(&self) -> UstrySeriesClient<'_> {
        UstrySeriesClient::new(&self.env, &self.series)
    }
    fn m(&self) -> UstryMarketClient<'_> {
        UstryMarketClient::new(&self.env, &self.market)
    }
    fn tok(&self, kind: u32) -> FacadeClient<'_> {
        FacadeClient::new(&self.env, &self.s().config().tokens.get(kind).unwrap())
    }
    fn bal(&self, who: &Address) -> i128 {
        token::Client::new(&self.env, &self.asset).balance(who)
    }
    fn user(&self, ustry: i128) -> Address {
        let u = Address::generate(&self.env);
        StellarAssetClient::new(&self.env, &self.asset).mint(&u, &ustry);
        u
    }
    fn now(&self) -> u64 {
        self.env.ledger().timestamp()
    }
    fn at(&self, t: u64) {
        let dt = t - self.now();
        self.env.ledger().with_mut(|l| {
            l.timestamp = t;
            l.sequence_number += (dt / 5) as u32;
        });
    }
    fn push(&self, price: i128) {
        RedStoneLikeClient::new(&self.env, &self.feed).push(&price, &self.now());
        self.last_print.set(self.now());
    }
    /// RedStone heartbeat prints on the world's growth line until `t`. Nobody syncs.
    fn heartbeat_until(&self, t: u64) {
        while self.last_print.get() + HEARTBEAT <= t {
            self.at(self.last_print.get() + HEARTBEAT);
            self.push(World::nav_at(self.now()));
        }
        if self.now() < t {
            self.at(t);
        }
    }
}

// ------------------------------------------------------------------ MN-1

/// Without a relay, nothing folds NAV during the term. Whether YT is ever paid then depends on
/// someone calling `finalize` (or `sync`) while RedStone still retains the last pre-expiry print.
#[test]
fn audit_mn1_without_a_keeper_yt_yield_survives_only_if_someone_finalizes_within_redstone_retention() {
    let mut results = std::vec::Vec::new();
    for days_after in [1u64, 3, 4, 5, 6, 8] {
        let w = Mw::new(APR);
        let a = w.user(500 * UNIT);
        let face = w.s().deposit_split(&a, &(500 * UNIT), &0);
        let b = Address::generate(&w.env);
        w.tok(2).transfer(&a, &b, &face);
        w.heartbeat_until(w.expiry + days_after * DAY);
        let fin = w.s().try_finalize();
        let yield_b = if fin.is_ok() { w.s().claim_yield(&b) } else { -1 };
        println!(
            "MN-1: finalize {days_after}d after expiry -> finalized={} high_water={} YT paid {yield_b}",
            fin.is_ok(),
            w.s().state().high_water
        );
        results.push((days_after, yield_b));
    }
    let full = results[0].1;
    assert!(full > 0, "a prompt finalize pays the whole term's yield");
    assert_eq!(results.iter().find(|r| r.0 == 6).unwrap().1, 0, "after ~4.5 days it is gone");
    assert_eq!(results.iter().find(|r| r.0 == 8).unwrap().1, 0, "the grace path pays nothing either");
}

// ------------------------------------------------------------------ MN-2

/// The app shows `status().state` (a simulated fold); `claim_yield` pays from the stored state.
#[test]
fn audit_mn2_claim_yield_without_a_sync_pays_less_than_the_app_shows() {
    let w = Mw::new(APR);
    let a = w.user(500 * UNIT);
    w.s().deposit_split(&a, &(500 * UNIT), &0);
    w.heartbeat_until(START + 15 * DAY);
    let h = w.s().balance(&a);
    let st = w.s().status().state;
    // frontend/src/lib/ustry.ts `entitlement(h, status.state)`
    let shown = h.accrued
        + if h.factor > st.factor { h.yt * (h.factor - st.factor) / FACTOR_SCALE } else { 0 };
    let paid = w.s().claim_yield(&a);
    println!("MN-2: day 15, app shows {shown} claimable, claim_yield pays {paid}");
    assert!(shown > 0);
    assert_eq!(paid, 0, "nothing was ever folded on chain");
    w.s().sync();
    let after = w.s().claim_yield(&a);
    println!("MN-2: after one permissionless sync(), the same claim pays {after}");
    assert_eq!(after, shown);
}

// ------------------------------------------------------------------ MN-3

/// RedStone-side failure or manipulation one minute before expiry, mainnet profile.
#[test]
fn audit_mn3_a_bad_redstone_print_at_expiry_with_the_mainnet_profile() {
    for apr in [2_000u32, 800] {
        let run = |bad: bool| -> i128 {
            let w = Mw::new(apr);
            let a = w.user(1_000 * UNIT);
            let face = w.s().deposit_split(&a, &(1_000 * UNIT), &0);
            let b = Address::generate(&w.env);
            w.tok(2).transfer(&a, &b, &face);
            w.heartbeat_until(w.expiry - 60);
            w.s().sync();
            w.push(if bad { World::nav_at(w.now()) * 2 } else { World::nav_at(w.now()) });
            w.heartbeat_until(w.expiry + DAY);
            w.s().finalize();
            w.s().redeem(&a, &face, &0)
        };
        let honest = run(false);
        let attacked = run(true);
        let moved = honest - attacked;
        println!(
            "MN-3: max_apr_bps {apr}: PT pays {honest} honest vs {attacked} after a 2x print ({:.4}% of principal moved to YT)",
            moved as f64 * 100.0 / (1_000 * UNIT) as f64
        );
        // FIXED (H-1): was 1.322% (2000) / 0.358% (800). A print can now only use the allowance
        // since the previous sample — at most one 12h heartbeat: 0.027% (2000) / 0.011% (800).
        let bound = 1_000 * UNIT * apr as i128 * HEARTBEAT as i128 / (10_000 * YEAR as i128) + 2;
        assert!(moved <= bound, "moved {moved} > one heartbeat's allowance {bound}");
    }
}

// ------------------------------------------------------------------ MN-4

/// RedStone heartbeat jitter is 43,210–43,220 s. With the old 13 h `max_age`, a print 1 h 05 min
/// late closed entry; the 25 h launch profile rides through it. Only a whole missed heartbeat
/// closes entry (YT buys, splits), and every exit stays open throughout.
#[test]
fn audit_mn4_a_late_redstone_heartbeat_blocks_entry_only() {
    let w = Mw::new(APR);
    let lp = w.user(800 * UNIT);
    let f = w.s().deposit_split(&lp, &(400 * UNIT), &0);
    let shares = w.m().add_liquidity(&lp, &f, &(400 * UNIT), &0);
    let u = w.user(100 * UNIT);
    let uf = w.s().deposit_split(&u, &(50 * UNIT), &0);
    w.heartbeat_until(START + 5 * DAY);
    assert!(w.m().yt_entry_open());
    // 1 h 05 min late: the failure the 13 h profile had (MN-L1) — now still open.
    w.at(w.last_print.get() + HEARTBEAT + 3_900);
    println!("MN-4: print 1h05m late -> yt_entry_open = {}", w.m().yt_entry_open());
    assert!(w.m().yt_entry_open(), "the launch profile tolerates a late heartbeat");
    // A whole heartbeat missed, past the 25 h max_age.
    let late = w.last_print.get() + MAX_AGE + 300;
    w.at(late - 60);
    let open = w.m().yt_entry_open();
    let buy = w.m().try_buy_yt_exact_out(&u, &UNIT, &(10 * UNIT), &0);
    println!("MN-4: max_age + 4 min after the last print: yt_entry_open={open}, buy_yt -> {:?}", buy.as_ref().err());
    assert!(!open);
    assert_eq!(code(buy), MarketError::NavStale as u32);
    assert!(w.m().try_sell_yt_exact_in(&u, &(uf / 4), &0, &0).is_ok());
    assert!(w.m().try_swap_exact_pt_for_asset(&u, &(uf / 4), &0, &0).is_ok());
    assert!(w.s().try_redeem(&u, &(uf / 4), &0).is_ok());
    assert!(w.m().try_remove_liquidity(&lp, &(shares / 4), &0, &0).is_ok());
    w.at(late);
    w.push(World::nav_at(w.now()));
    assert!(w.m().yt_entry_open(), "reopens on the next print");
}

// ------------------------------------------------------------------ MN-5

/// The 1,000-USTRY guarded-launch cap: YT buys stop with a clear error, everything else works.
#[test]
fn audit_mn5_the_guarded_launch_cap_stops_entry_cleanly() {
    let w = Mw::new(APR);
    let lp = w.user(700 * UNIT);
    let f = w.s().deposit_split(&lp, &(350 * UNIT), &0);
    w.m().add_liquidity(&lp, &f, &(350 * UNIT), &0);
    // Fill the series to 120 USTRY under the split cap (YT buys mint through it; plain receipts
    // count against the separate receipt cap and cannot block them, #11).
    let st0 = w.s().state();
    let filler = w.user(CAP);
    w.s().deposit_split(&filler, &(CAP - st0.backing - 120 * UNIT), &0);
    let buyer = w.user(2_000 * UNIT);
    let mut bought = 0i128;
    let err = loop {
        // Pull-max: `max_asset_in` must not exceed the wallet balance, or the SAC refuses (#10).
        match w.m().try_buy_yt_exact_out(&buyer, &(50 * UNIT), &w.bal(&buyer), &0) {
            Ok(Ok(_)) => bought += 50 * UNIT,
            other => {
                println!("MN-5: stop error {other:?}");
                break code(other.map(|r| r.unwrap()));
            }
        }
        if bought > 20_000 * UNIT {
            break 0;
        }
    };
    let st = w.s().state();
    println!(
        "MN-5: YT bought before the split cap {bought}; series backing {} / split cap {CAP}; stop code {err}",
        st.backing
    );
    assert_eq!(err, MarketError::SeriesCapReached as u32);
    let y = w.tok(2).balance(&buyer);
    assert!(w.m().try_sell_yt_exact_in(&buyer, &(y / 2), &0, &0).is_ok());
    let total = w.s().state();
    assert!(w.bal(&w.series) >= total.receipts + total.backing);
}

/// Before the cap, the pool's own USTRY bounds YT buys: the pool pays for every PT the split mints.
#[test]
fn audit_mn6_pool_depth_not_the_cap_limits_yt_buys_at_launch_size() {
    let w = Mw::new(APR);
    let lp = w.user(700 * UNIT);
    let f = w.s().deposit_split(&lp, &(350 * UNIT), &0);
    w.m().add_liquidity(&lp, &f, &(350 * UNIT), &0);
    let buyer = w.user(2_000 * UNIT);
    let mut bought = 0i128;
    let err = loop {
        match w.m().try_buy_yt_exact_out(&buyer, &(10 * UNIT), &w.bal(&buyer), &0) {
            Ok(Ok(_)) => bought += 10 * UNIT,
            other => break code(other.map(|r| r.unwrap())),
        }
    };
    let (pr, ar) = w.m().reserves();
    let st = w.s().state();
    println!(
        "MN-6: 350:350 pool sells {} YT before error {err}; pool now PT {pr} : USTRY {ar}; series {} / cap {CAP}",
        bought / UNIT,
        st.receipts + st.backing
    );
    assert_eq!(err, Error::InsufficientLiquidity as u32);
    assert!(st.receipts + st.backing < CAP);
}

// ------------------------------------------------------------------ MN-7 (the fix for MN-1)

/// `scripts/ustry_keeper.mjs`' policy, every 6 h: `finalize()` if finalizable, else `sync()` if
/// the stored state lags the feed. Returns how many transactions it submitted.
fn keeper_tick(w: &Mw) -> u32 {
    let st = w.s().status();
    if st.state.finalized {
        return 0;
    }
    if w.now() >= w.expiry && st.finalizable {
        w.s().finalize();
        1
    } else if !st.synced {
        w.s().sync();
        1
    } else {
        0
    }
}

fn run_with_keeper(keeper_stops_at: u64, finalize_at: u64) -> (i128, u32) {
    let w = Mw::new(APR);
    let a = w.user(500 * UNIT);
    let face = w.s().deposit_split(&a, &(500 * UNIT), &0);
    let b = Address::generate(&w.env);
    w.tok(2).transfer(&a, &b, &face);
    let mut txs = 0;
    let mut t = START;
    while t < keeper_stops_at {
        t += 6 * 3_600;
        w.heartbeat_until(t);
        txs += keeper_tick(&w);
    }
    w.heartbeat_until(finalize_at.max(w.now()));
    if !w.s().state().finalized {
        w.s().finalize();
    }
    (w.s().claim_yield(&b), txs)
}

#[test]
fn audit_mn7_the_keeper_cadence_pays_yt_in_full_even_if_it_stops_after_expiry() {
    let w0 = Mw::new(APR);
    let expiry = w0.expiry;
    // Reference: a prompt finalize one day after expiry (MN-1's best case).
    let (full, _) = run_with_keeper(START, expiry + DAY);
    // The keeper runs the whole term and finalizes by itself.
    let (kept, txs) = run_with_keeper(expiry + 2 * DAY, expiry + 2 * DAY);
    // The keeper dies 6 h after expiry, before any post-expiry print; nobody finalizes until the
    // grace path, 8 days later. Its last syncs already folded every pre-expiry print.
    let (died, _) = run_with_keeper(expiry + 6 * 3_600, expiry + 8 * DAY);
    println!("MN-7: prompt finalize pays {full}; keeper all term pays {kept} using {txs} txs; keeper dead after expiry, grace finalize pays {died}");
    assert!(full > 0);
    assert_eq!(kept, full, "the keeper's own finalize pays the full yield");
    assert_eq!(died, full, "syncing through expiry protects YT even if finalize comes on the grace path");
    assert!(txs <= 70, "about two syncs a day plus one finalize over 30 days");
}
