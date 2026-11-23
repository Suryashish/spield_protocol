//! Review C (oracle / governance / configuration). Tests named `exploit_*` PASS when the weakness
//! is demonstrated; `defence_*` pass when a defence holds.
extern crate std;

use super::*;
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, Ledger as _},
    token::StellarAssetClient,
};
use spield_ustry_nav::{UstryNav, UstryNavClient};
use std::println;

const UNIT: i128 = 10_000_000;
const DAY: u64 = 86_400;
const START: u64 = 1_800_000_000;
const TERM: u64 = 30 * DAY;
const P0: i128 = 108_000_000; // $1.08

// ---------------------------------------------------------------- scripted feed

#[contracttype]
#[derive(Clone)]
enum SKey {
    Records,
}

/// A SEP-40 feed that returns exactly the records the test stored (oldest first), like RedStone.
#[contract]
pub struct ScriptedFeed;
#[contractimpl]
impl ScriptedFeed {
    pub fn set(env: Env, records: Vec<PriceData>) {
        env.storage().instance().set(&SKey::Records, &records);
    }
    pub fn base(env: Env) -> Asset {
        Asset::Other(Symbol::new(&env, "USD"))
    }
    pub fn decimals(_env: Env) -> u32 {
        8
    }
    pub fn prices(env: Env, _asset: Asset, records: u32) -> Option<Vec<PriceData>> {
        let all: Vec<PriceData> = env.storage().instance().get(&SKey::Records).unwrap();
        let from = all.len().saturating_sub(records);
        Some(all.slice(from..))
    }
}

fn pd(price: i128, timestamp: u64) -> PriceData {
    PriceData { price, timestamp }
}

struct W {
    env: Env,
    admin: Address,
    asset: Address,
    feed: Address,
    series: Address,
}

impl W {
    /// `scripted`: ScriptedFeed (true) or the real spield-ustry-nav (false).
    fn new(scripted: bool, max_apr_bps: u32) -> Self {
        let env = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.mock_all_auths();
        env.cost_estimate().budget().reset_unlimited();
        env.ledger().set_timestamp(START);
        env.ledger().with_mut(|l| l.min_persistent_entry_ttl = 120_960);
        let admin = Address::generate(&env);
        let sac = env.register_stellar_asset_contract_v2(admin.clone());
        let asset = sac.address();
        let feed = if scripted {
            let id = env.register(ScriptedFeed, ());
            ScriptedFeedClient::new(&env, &id).set(&soroban_sdk::vec![&env, pd(P0, START)]);
            id
        } else {
            env.register(
                UstryNav,
                (admin.clone(), admin.clone(), asset.clone(), P0, START, 60u64, 5_000u32),
            )
        };
        let series = env.register(
            UstrySeries,
            (
                admin.clone(),
                asset.clone(),
                feed.clone(),
                START + TERM,
                Params { max_age: 90_000, grace: 7 * DAY, max_apr_bps, cap: 1_000_000 * UNIT, split_cap: 1_000_000 * UNIT, window: 16 },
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
        Self { env, admin, asset, feed, series }
    }
    fn c(&self) -> UstrySeriesClient<'_> {
        UstrySeriesClient::new(&self.env, &self.series)
    }
    fn user(&self, amount: i128) -> Address {
        let u = Address::generate(&self.env);
        StellarAssetClient::new(&self.env, &self.asset).mint(&u, &amount);
        u
    }
    fn at(&self, t: u64) {
        self.env.ledger().set_timestamp(t);
    }
    fn script(&self, records: std::vec::Vec<PriceData>) {
        let mut v = Vec::new(&self.env);
        for r in records {
            v.push_back(r);
        }
        ScriptedFeedClient::new(&self.env, &self.feed).set(&v);
    }
}

// ---------------------------------------------------------------- C-1 pending upgrade survives rotation

/// A hot deployer key that schedules an upgrade and then hands the series to the multisig leaves
/// that upgrade pending: the multisig inherits an armed upgrade and must notice and cancel it.
/// Neither the governance module, `accept_admin`, nor `ustry_admin_accept.mjs` clears or checks it.
#[test]
fn exploit_a_scheduled_upgrade_survives_admin_rotation() {
    let w = W::new(false, 800);
    let c = w.c();
    let multisig = Address::generate(&w.env);
    let evil = BytesN::from_array(&w.env, &[0xEE; 32]);
    let eta = c.schedule_upgrade(&evil); // by the old (hot) admin
    c.propose_admin(&multisig);
    c.accept_admin(); // multisig takes over
    assert_eq!(c.config().admin, multisig);
    let pending = c.pending_upgrade().expect("still pending after the handoff");
    assert_eq!(pending.wasm_hash, evil);
    assert_eq!(pending.eta, eta);
    // Nothing in the rotation touched it: the new admin only discovers it by looking.
    w.at(eta + 1);
    assert!(c.pending_upgrade().is_some());
}

// ---------------------------------------------------------------- C-2 hostile publisher vs rate cap

/// The testnet feed admin/publisher walks the price up at the relay's maximum rate for a whole
/// term. The series must clamp high-water to anchor * (1 + max_apr * t / year).
fn walk_up(max_apr_bps: u32) -> (i128, i128, i128) {
    let w = W::new(false, max_apr_bps);
    let c = w.c();
    let a = w.user(1_000 * UNIT);
    let face = c.deposit_split(&a, &(1_000 * UNIT), &0);
    let nav = UstryNavClient::new(&w.env, &w.feed);
    let mut price = P0;
    let mut t = START;
    let mut k = 0;
    while t < START + TERM {
        t += 3_600;
        w.at(t);
        // +0.5% per hour for 30 days (x36): well inside the relay's per-publish bound.
        let next = price * 1005 / 1000;
        if next != price {
            nav.publish(&next, &t);
            price = next;
        }
        k += 1;
        if k % 8 == 0 {
            c.sync();
        }
    }
    w.at(START + TERM);
    let s = c.finalize();
    // What a PT holder redeems vs the honest-NAV outcome.
    let redeemed = c.redeem(&a, &face, &0); // combine pre... finalized: PT alone
    let _ = redeemed;
    let honest_hw = P0 + P0 * 360 * TERM as i128 / (10_000 * 365 * DAY as i128); // 3.6%/yr real NAV
    (s.high_water, honest_hw, P0 + P0 * max_apr_bps as i128 * TERM as i128 / (10_000 * 365 * DAY as i128))
}

#[test]
fn defence_a_hostile_publisher_cannot_beat_the_mainnet_rate_cap_over_a_term() {
    let (hw, honest, cap) = walk_up(800);
    println!("hostile publisher, apr cap 800bps, 30d: high_water={hw} cap={cap} honest(3.6%)={honest}");
    assert!(hw <= cap, "high-water {hw} above the linear cap {cap}");
    // Worst-case value moved from PT to YT per unit of face, in bps of face.
    let excess_bps = (hw - honest) * 10_000 / honest;
    println!("excess over honest NAV growth: {excess_bps} bps of face");
    assert!(excess_bps <= 40);
}

#[test]
fn defence_the_testnet_profile_cap_2000bps_moves_at_most_about_1_6_percent_in_30_days() {
    let (hw, honest, cap) = walk_up(2_000);
    println!("hostile publisher, apr cap 2000bps, 30d: high_water={hw} cap={cap} honest={honest}");
    assert!(hw <= cap);
    let excess_bps = (hw - honest) * 10_000 / honest;
    println!("excess over honest: {excess_bps} bps of face");
}

// ---------------------------------------------------------------- C-3 one bad print poisons the fold

/// The review's scenario: one non-positive print in the requested window. Before 0.3.0 `fold`
/// rejected EVERY record, so the valid prints were never folded (all-or-nothing); near maturity
/// that forced `finalize` onto the grace path, which does not fold, and the YT holders' yield for
/// the unfolded part of the term went to PT holders. Now an individually invalid record is skipped.
fn run_poison(poison: bool) -> (i128, i128) {
    let w = W::new(true, 800);
    let c = w.c();
    let a = w.user(1_000 * UNIT);
    // A single holder of PT+YT: split, then send the PT to a second wallet so yield is visible.
    let face = c.deposit_split(&a, &(1_000 * UNIT), &0);
    let pt_holder = Address::generate(&w.env);
    let cfg = c.config();
    let pt = spield_rwa_token::ClaimTokenClient::new(&w.env, &cfg.tokens.get(1).unwrap());
    pt.transfer(&a, &pt_holder, &face);
    // Honest 3.6%/yr growth: prints every 12h for 29 days; the feed keeps only the newest 9.
    let mut recs = std::vec::Vec::new();
    let mut t = START;
    let mut price = P0;
    while t + 43_200 < START + TERM {
        t += 43_200;
        price += P0 * 360 * 43_200 / (10_000 * 365 * DAY as i128);
        recs.push(pd(price, t));
    }
    // The bad print sits mid-window (the provider glitch), valid prints on both sides.
    let n = recs.len();
    let mut view = std::vec::Vec::new();
    view.push(pd(P0, START));
    view.extend(recs[..n - 1].iter().cloned());
    if poison {
        let tp = recs[n - 5].timestamp + 1;
        view.insert(n - 3, pd(-1, tp));
    }
    w.at(START + TERM - 1);
    w.script(view.clone());
    // Keeper tries to sync every 6h until expiry: with the poison it never folds.
    let synced = c.sync();
    println!("poison={poison}: stored high_water after sync = {}", synced.high_water);
    // Post-expiry print proves the boundary.
    let mut with_boundary = view.clone();
    with_boundary.push(pd(price + 1, START + TERM + 10));
    w.at(START + TERM + 3_600);
    w.script(with_boundary);
    let fin = c.try_finalize();
    println!("poison={poison}: finalize at expiry+1h -> {}", if fin.is_ok() { "ok" } else { "MaturityPending" });
    // Regression: the bad print must not push finalize onto the grace path.
    assert!(fin.is_ok(), "poison={poison}: finalize needed the grace path");
    let yt_paid = c.claim_yield(&a);
    let pt_paid = c.redeem(&pt_holder, &face, &0);
    println!("poison={poison}: YT yield paid={yt_paid}, PT redeemed={pt_paid}");
    (yt_paid, pt_paid)
}

/// Was `exploit_one_non_positive_print_in_the_window_forfeits_the_terms_yield_to_pt_holders`
/// (clean run: YT 28,521,015, PT 9,971,478,983; the exploit paid YT 0 and PT 9,999,999,999).
/// The bad print carries no price, so its own effect is nil: the run with it must match the clean
/// run to the stroop, and finalize must take the boundary path at expiry + 1 h, not the grace path.
#[test]
fn defence_one_non_positive_print_costs_only_itself() {
    let (yt_clean, pt_clean) = run_poison(false);
    let (yt_bad, pt_bad) = run_poison(true);
    assert_eq!((yt_clean, pt_clean), (28_521_015, 9_971_478_983));
    assert_eq!(yt_bad, yt_clean, "yt paid {yt_bad} (clean run paid {yt_clean})");
    assert_eq!(pt_bad, pt_clean);
}
