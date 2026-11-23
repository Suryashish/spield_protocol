//! Review C: what a hostile/failed SEP-40 feed does to the PT/USTRY market.
extern crate std;

use super::*;
use soroban_sdk::{
    contract, contractimpl, Symbol,
    testutils::{Address as _, Ledger as _},
    token::StellarAssetClient,
};
use spield_ustry_series::{Asset, Params as SeriesParams, PriceData, UstrySeries, UstrySeriesClient};

const UNIT: i128 = 10_000_000;
const DAY: u64 = 86_400;
const START: u64 = 1_800_000_000;
const P0: i128 = 108_000_000;
const FEE_ROOT_010: i128 = SCALAR_12 / 1_000;
const APY_350: i128 = SCALAR_12 * 35 / 1_000;

#[contracttype]
#[derive(Clone)]
enum K {
    Burn,
}

/// RedStone-like feed. After `burn(true)` its `prices` spins forever (a malicious upgrade).
#[contract]
pub struct BurnFeed;
#[contractimpl]
impl BurnFeed {
    pub fn burn(env: Env, on: bool) {
        env.storage().instance().set(&K::Burn, &on);
    }
    pub fn base(env: Env) -> Asset {
        Asset::Other(Symbol::new(&env, "USD"))
    }
    pub fn decimals(_env: Env) -> u32 {
        8
    }
    pub fn prices(env: Env, _asset: Asset, _records: u32) -> Option<Vec<PriceData>> {
        if env.storage().instance().get::<_, bool>(&K::Burn).unwrap_or(false) {
            let mut x = 0u64;
            while x != u64::MAX {
                x += env.storage().instance().has(&K::Burn) as u64;
            }
        }
        Some(soroban_sdk::vec![&env, PriceData { price: P0, timestamp: START }])
    }
}

fn default_budget<T>(env: &Env, f: impl FnOnce() -> T) -> std::thread::Result<T> {
    env.cost_estimate().budget().reset_default();
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f));
    env.cost_estimate().budget().reset_unlimited();
    r
}

#[test]
fn exploit_a_budget_burning_feed_blocks_every_market_swap_but_not_lp_or_series_exits() {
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
    let asset = sac.address();
    let feed = env.register(BurnFeed, ());
    let series = env.register(
        UstrySeries,
        (
            admin.clone(),
            asset.clone(),
            feed.clone(),
            START + 60 * DAY,
            SeriesParams { max_age: DAY, grace: 7 * DAY, max_apr_bps: 2_000, cap: 10_000_000 * UNIT, split_cap: 10_000_000 * UNIT, window: 16 },
        ),
    );
    let mut t = std::vec::Vec::new();
    for kind in 0..3u32 {
        t.push(env.register(
            spield_rwa_token::ClaimToken,
            (series.clone(), kind, soroban_sdk::String::from_str(&env, "C"), soroban_sdk::String::from_str(&env, "C")),
        ));
    }
    let s = UstrySeriesClient::new(&env, &series);
    s.bind_tokens(&t[0], &t[1], &t[2]);
    let treasury = Address::generate(&env);
    let market = env.register(UstryMarket, (admin.clone(), treasury));
    let m = UstryMarketClient::new(&env, &market);
    m.initialize(&series, &(40 * SCALAR_12), &FEE_ROOT_010, &APY_350, &2_000);
    let sac_c = StellarAssetClient::new(&env, &asset);

    // Seed the pool, then give a trader some PT.
    let lp = Address::generate(&env);
    sac_c.mint(&lp, &(200_000 * UNIT));
    let face = s.deposit_split(&lp, &(100_000 * UNIT), &0);
    let shares = m.add_liquidity(&lp, &face, &(100_000 * UNIT), &0);
    let trader = Address::generate(&env);
    sac_c.mint(&trader, &(1_000 * UNIT));
    let pt_face = s.deposit_split(&trader, &(1_000 * UNIT), &0);

    // Healthy: a swap works under the default (mainnet-like) budget.
    default_budget(&env, || m.swap_exact_pt_for_asset(&trader, &UNIT, &0, &0)).expect("healthy swap");

    // Control: the LP exit fits the default budget while the feed is healthy.
    default_budget(&env, || m.remove_liquidity(&lp, &(shares / 4), &0, &0)).expect("healthy LP exit");

    // The feed owner ships a malicious upgrade (no timelock on RedStone's wrapper).
    BurnFeedClient::new(&env, &feed).burn(&true);

    let r = default_budget(&env, || m.try_remove_liquidity(&lp, &(shares / 2), &0, &0)).expect("LP exit ran");
    std::println!("LP exit result: {:?}", r);
    r.expect("LP exit ok").expect("LP exit ok2");
    default_budget(&env, || s.claim_yield(&trader)).expect("claim");
    default_budget(&env, || s.redeem(&trader, &UNIT, &0)).expect("combine");

    // Exits first (a budget panic leaves the host frame stack dirty), then the swaps.
    // Every swap calls series.sync(), which reads the feed, and budget exhaustion cannot be caught.
    assert!(default_budget(&env, || m.swap_exact_pt_for_asset(&trader, &UNIT, &0, &0)).is_err(), "sell PT");
    assert!(default_budget(&env, || m.swap_exact_asset_for_pt(&trader, &UNIT, &0, &0)).is_err(), "buy PT");
    assert!(default_budget(&env, || m.sell_yt_exact_in(&trader, &UNIT, &0, &0)).is_err(), "sell YT");

    // Series-level exits and LP exit never touch the feed and still work.
    let _ = pt_face;
}
