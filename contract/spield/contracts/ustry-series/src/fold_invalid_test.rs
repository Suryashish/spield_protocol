//! 0.3.0: an individually invalid feed record (non-positive price, timestamp beyond the allowed
//! clock skew) costs only itself. `fold` skips it instead of discarding the whole window, so the
//! valid records around it still fold, and `finalize` still finds a valid post-expiry sample.
//!
//! The property pinned here is stronger than "the result looks right": folding a window that
//! contains bad records must give exactly the state folding the same window with them removed
//! gives. A hostile feed can already return any strictly ordered list, so skipping hands it
//! nothing it did not have, and both rate bounds still hold.
extern crate std;

use super::*;
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, Ledger as _},
    token::StellarAssetClient,
};

const UNIT: i128 = 10_000_000;
const DAY: u64 = 86_400;
const HALF_DAY: u64 = 43_200;
const START: u64 = 1_800_000_000;
const TERM: u64 = 30 * DAY;
const EXPIRY: u64 = START + TERM;
const P0: i128 = 108_000_000; // $1.08

// ---------------------------------------------------------------- scripted feed

#[contracttype]
#[derive(Clone)]
enum LKey {
    Records,
}

/// Returns the newest `records` of whatever the test stored, in the order stored (like RedStone).
#[contract]
pub struct ListFeed;
#[contractimpl]
impl ListFeed {
    pub fn set(env: Env, records: Vec<PriceData>) {
        env.storage().instance().set(&LKey::Records, &records);
    }
    pub fn base(env: Env) -> Asset {
        Asset::Other(Symbol::new(&env, "USD"))
    }
    pub fn decimals(_env: Env) -> u32 {
        8
    }
    pub fn prices(env: Env, _asset: Asset, records: u32) -> Option<Vec<PriceData>> {
        let all: Vec<PriceData> = env.storage().instance().get(&LKey::Records).unwrap();
        let from = all.len().saturating_sub(records);
        Some(all.slice(from..))
    }
}

fn pd(price: i128, timestamp: u64) -> PriceData {
    PriceData { price, timestamp }
}

/// Honest growth, about 3.6% a year, from the seed price.
fn honest(t: u64) -> i128 {
    P0 + P0 * 360 * (t - START) as i128 / (10_000 * 365 * DAY as i128)
}

struct W {
    env: Env,
    asset: Address,
    feed: Address,
    series: Address,
}

impl W {
    fn new(max_apr_bps: u32) -> Self {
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
        let feed = env.register(ListFeed, ());
        ListFeedClient::new(&env, &feed).set(&soroban_sdk::vec![&env, pd(P0, START)]);
        let series = env.register(
            UstrySeries,
            (
                admin,
                asset.clone(),
                feed.clone(),
                EXPIRY,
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
        Self { env, asset, feed, series }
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
    fn script(&self, records: &[PriceData]) {
        let mut v = Vec::new(&self.env);
        for r in records {
            v.push_back(r.clone());
        }
        ListFeedClient::new(&self.env, &self.feed).set(&v);
    }
    fn solvent(&self) -> bool {
        let s = self.c().state();
        token::Client::new(&self.env, &self.asset).balance(&self.series) >= s.receipts + s.backing
    }
}

/// Insert `bads` into `records` and keep the whole list strictly ascending by timestamp.
fn with_bads(records: &[PriceData], bads: &[PriceData]) -> std::vec::Vec<PriceData> {
    let mut all: std::vec::Vec<PriceData> = records.iter().chain(bads.iter()).cloned().collect();
    all.sort_by_key(|p| p.timestamp);
    all
}

// ---------------------------------------------------------------- position in the window

/// Ten honest prints, 12 h apart, the newest at `now`. The window (16) holds all of them plus up
/// to six bad ones.
fn honest_window(now: u64) -> std::vec::Vec<PriceData> {
    (0..10u64).rev().map(|k| pd(honest(now - k * HALF_DAY), now - k * HALF_DAY)).collect()
}

/// Sync a fresh series once against `bads` mixed into the honest window; return the stored state.
fn sync_with(bads: &[PriceData]) -> (State, bool) {
    let w = W::new(800);
    let c = w.c();
    let a = w.user(1_000 * UNIT);
    c.deposit_split(&a, &(1_000 * UNIT), &0);
    let now = START + 7 * DAY;
    w.at(now);
    w.script(&with_bads(&honest_window(now), bads));
    let ok = c.status().oracle_ok;
    let s = c.sync();
    // Idempotent: a second sync over the same window (bad records still inside) changes nothing.
    assert_eq!(c.sync(), s);
    assert!(w.solvent());
    (s, ok)
}

fn bad_kinds(ts: u64) -> std::vec::Vec<PriceData> {
    std::vec![pd(-1, ts), pd(0, ts), pd(i128::MIN, ts)]
}

#[test]
fn a_bad_record_at_the_start_middle_or_end_of_the_window_costs_only_itself() {
    let now = START + 7 * DAY;
    let (clean, clean_ok) = sync_with(&[]);
    assert!(clean_ok);
    assert!(clean.high_water > P0, "the clean run must actually fold something");
    assert_eq!(clean.last_observation.timestamp, now);

    let first = now - 9 * HALF_DAY;
    let mid = now - 5 * HALF_DAY;
    let positions = [("start", first - 1), ("middle", mid + 1), ("end", now + 1)];
    for (name, ts) in positions {
        for bad in bad_kinds(ts) {
            let (s, ok) = sync_with(std::slice::from_ref(&bad));
            assert!(ok, "{name}: a bad record must not mark the oracle as down ({bad:?})");
            assert_eq!(s, clean, "{name}: {bad:?} changed the folded state");
        }
    }
    // A record dated beyond the 60 s skew allowance (newest end of a window), with a spiked price.
    let (s, ok) = sync_with(&[pd(P0 * 3, now + 61)]);
    assert!(ok);
    assert_eq!(s, clean, "a future-dated spike changed the folded state");
}

#[test]
fn several_bad_records_in_one_window_cost_only_themselves() {
    let now = START + 7 * DAY;
    let (clean, _) = sync_with(&[]);
    let bads = [
        pd(-1, now - 9 * HALF_DAY - 5),
        pd(0, now - 7 * HALF_DAY + 3),
        pd(i128::MIN, now - 7 * HALF_DAY + 9),
        pd(-123, now - 4 * HALF_DAY + 1),
        pd(0, now - 2 * HALF_DAY + 1),
        pd(P0 * 5, now + 61),
    ];
    let (s, ok) = sync_with(&bads);
    assert!(ok);
    assert_eq!(s, clean);

    // Bad records only: nothing usable, so this is still a broken feed (not "everything is fine").
    let w = W::new(800);
    let c = w.c();
    let a = w.user(10 * UNIT);
    c.deposit_split(&a, &UNIT, &0);
    w.at(START + DAY);
    w.script(&[pd(-1, START + 10), pd(0, START + 20), pd(P0 * 9, START + DAY + 100)]);
    assert!(!c.status().oracle_ok);
    assert_eq!(c.sync(), c.state());
}

/// Ordering stays a whole-response rule and applies to the bad records too, so skipping never
/// lets a record be folded twice or out of order.
#[test]
fn ordering_violations_still_reject_the_whole_response_even_around_a_bad_record() {
    let w = W::new(800);
    let c = w.c();
    let a = w.user(10 * UNIT);
    c.deposit_split(&a, &UNIT, &0);
    let now = START + 2 * DAY;
    w.at(now);
    let before = c.state();
    let good = pd(honest(now - 100), now - 100);
    for list in [
        // duplicate stamp on a valid and an invalid record
        std::vec![pd(P0, START + 10), good.clone(), pd(-1, now - 100)],
        // backwards stamp on a bad record between valid ones
        std::vec![pd(P0, START + 10), good.clone(), pd(-1, now - 200), pd(honest(now), now)],
        // backwards stamp on a valid record after a bad one
        std::vec![pd(-1, now - 50), good.clone(), pd(honest(now), now)],
    ] {
        w.script(&list);
        assert!(!c.status().oracle_ok);
        assert_eq!(c.sync(), before, "ordering violation must not be half-applied");
    }
    // Records already folded are not folded again even when bad records ride along.
    w.script(&[pd(P0, START + 10), good.clone(), pd(-1, now - 50)]);
    let once = c.sync();
    assert_eq!(once.last_observation, good);
    assert_eq!(c.sync(), once);
}

// ---------------------------------------------------------------- finalize

/// Run to just after expiry with `extra` mixed into a window that holds the pre-expiry prints and
/// a valid post-expiry sample; return what a one-shot finalize produced and what YT was paid.
fn finalize_with(extra: &[PriceData], post_expiry_valid: bool) -> (Result<State, ()>, i128) {
    let w = W::new(800);
    let c = w.c();
    let a = w.user(1_000 * UNIT);
    let face = c.deposit_split(&a, &(1_000 * UNIT), &0);
    let pt_holder = Address::generate(&w.env);
    let cfg = c.config();
    spield_rwa_token::ClaimTokenClient::new(&w.env, &cfg.tokens.get(1).unwrap()).transfer(&a, &pt_holder, &face);
    let now = EXPIRY + 3_600; // inside the grace period: only the boundary path can finalize
    w.at(now);
    let mut recs: std::vec::Vec<PriceData> =
        (1..=8u64).rev().map(|k| pd(honest(EXPIRY - k * HALF_DAY), EXPIRY - k * HALF_DAY)).collect();
    if post_expiry_valid {
        recs.push(pd(honest(EXPIRY) + 1, EXPIRY + 10));
    }
    w.script(&with_bads(&recs, extra));
    let res = c.try_finalize().map(|r| r.unwrap()).map_err(|_| ());
    if res.is_ok() {
        // Everyone can exit; YT is paid for the folded term.
        let yt = c.claim_yield(&a);
        c.redeem(&pt_holder, &face, &0);
        assert!(w.solvent());
        return (res, yt);
    }
    (res, 0)
}

#[test]
fn a_bad_record_cannot_stop_finalize_while_a_valid_post_expiry_sample_exists() {
    let (clean, yt_clean) = finalize_with(&[], true);
    let clean = clean.expect("clean finalize");
    assert!(clean.finalized);
    assert!(yt_clean > 0, "the clean run must pay YT for the term");

    let cases: [(&str, std::vec::Vec<PriceData>); 6] = [
        ("bad before the pre-expiry prints", std::vec![pd(-1, EXPIRY - 8 * HALF_DAY - 1)]),
        ("bad in the middle", std::vec![pd(0, EXPIRY - 4 * HALF_DAY + 1)]),
        ("bad between the last pre-expiry print and the post-expiry sample", std::vec![pd(-7, EXPIRY - 5)]),
        ("bad after the post-expiry sample", std::vec![pd(i128::MIN, EXPIRY + 20)]),
        ("future-dated spike after it", std::vec![pd(P0 * 4, EXPIRY + 3_600 + 61)]),
        (
            "all of them",
            std::vec![
                pd(-1, EXPIRY - 8 * HALF_DAY - 1),
                pd(0, EXPIRY - 4 * HALF_DAY + 1),
                pd(-7, EXPIRY - 5),
                pd(i128::MIN, EXPIRY + 20),
                pd(P0 * 4, EXPIRY + 3_600 + 61),
            ],
        ),
    ];
    for (name, bads) in cases {
        let (res, yt) = finalize_with(&bads, true);
        let s = res.unwrap_or_else(|_| panic!("{name}: finalize returned MaturityPending"));
        assert_eq!(s, clean, "{name}: finalized state differs from the clean run");
        assert_eq!(yt, yt_clean, "{name}: YT payout differs from the clean run");
    }
}

#[test]
fn a_bad_post_expiry_record_does_not_prove_the_boundary_and_the_grace_path_still_works() {
    // No valid post-expiry sample, only bad ones: finalize must wait (as with no sample at all).
    let bads = [pd(-1, EXPIRY + 10), pd(0, EXPIRY + 20), pd(P0 * 4, EXPIRY + 3_600 + 61)];
    let (res, _) = finalize_with(&bads, false);
    assert!(res.is_err(), "bad records alone must not count as a post-expiry sample");

    // And once the grace period has passed it finalizes without reading the feed at all, however
    // many bad records sit in it (here the feed is not even consulted: stored state is frozen).
    let w = W::new(800);
    let c = w.c();
    let a = w.user(10 * UNIT);
    c.deposit_split(&a, &UNIT, &0);
    w.at(EXPIRY + 3_600);
    w.script(&[pd(-1, EXPIRY - 100), pd(0, EXPIRY + 10)]);
    assert_eq!(c.try_finalize().unwrap_err().unwrap(), soroban_sdk::Error::from(SeriesError::MaturityPending));
    let stored = c.state();
    w.at(EXPIRY + 7 * DAY);
    let s = c.finalize();
    assert!(s.finalized);
    assert_eq!(s.high_water, stored.high_water);
}

// ---------------------------------------------------------------- a hostile feed

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

/// A feed that mixes non-positive prints, future-dated prints, spikes up to `i128::MAX` and honest
/// prints, with strictly increasing stamps, over a whole term. Every step:
/// * the state folded from the full window equals the state folded from the same window with the
///   invalid records removed (so skipping gave the feed nothing extra), and
/// * the mark never falls, the factor never rises, the mark stays under the linear-from-seed bound
///   and under the per-step bound, and the series stays solvent with every exit working.
#[test]
fn a_hostile_feed_mixing_bad_and_spiked_records_cannot_exceed_either_rate_bound() {
    let (mut bad_seen, mut rose, mut moved) = (0u32, 0u32, 0u32);
    for seed in 1..=20u64 {
        let mut r = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
        let apr_bps = 1 + r.below(10_000) as u32;
        let w = W::new(apr_bps);
        let c = w.c();
        let a = w.user(1_000 * UNIT);
        let face = c.deposit_split(&a, &(100 * UNIT), &0);
        let seed_state = c.state();
        let mut prev = seed_state.clone();
        let mut history: std::vec::Vec<PriceData> = std::vec![pd(P0, START)];
        let mut t = START;
        let mut t_last = START;
        for _ in 0..40 {
            t += 1 + r.below(3 * DAY / 2);
            w.at(t);
            for _ in 0..(1 + r.below(5)) {
                let ts = (t_last + 1 + r.below(DAY / 3)).min(t + 60).max(t_last + 1);
                t_last = ts;
                let price = match r.below(8) {
                    0 => 0,
                    1 => -1 - r.below(1_000_000) as i128,
                    2 => i128::MIN,
                    3 => i128::MAX,
                    4 => P0 * 3 / 2 + r.below(P0 as u64 * 2) as i128, // spike
                    _ => P0 + r.below(3_000_000) as i128 - 500_000,
                };
                history.push(pd(price, ts));
            }
            // one record in six is dated beyond the skew allowance, with a spiked price
            if r.below(6) == 0 {
                t_last = t_last.max(t + 61) + r.below(DAY);
                history.push(pd(P0 * 10, t_last));
            }
            let window: std::vec::Vec<PriceData> = history[history.len().saturating_sub(16)..].to_vec();
            let valid = |p: &PriceData| p.price > 0 && p.timestamp <= t + MAX_SKEW;
            let filtered: std::vec::Vec<PriceData> = window.iter().filter(|p| valid(p)).cloned().collect();
            bad_seen += window.iter().filter(|p| !valid(p)).count() as u32;

            w.script(&filtered);
            let (want_state, want_ok) = {
                let s = c.status();
                (s.state, s.oracle_ok)
            };
            w.script(&window);
            let got = c.status();
            assert_eq!(got.oracle_ok, want_ok, "seed {seed}: oracle_ok differs from the filtered feed");
            assert_eq!(got.state, want_state, "seed {seed}: skipping bad records changed the outcome");

            let st = c.sync();
            assert!(st.high_water >= prev.high_water, "seed {seed}: mark fell");
            assert!(st.factor <= prev.factor, "seed {seed}: factor rose");
            // total bound: linear from the seed sample
            let dt = st.last_observation.timestamp.saturating_sub(seed_state.anchor.timestamp) as i128;
            let linear = seed_state.anchor.price
                + seed_state.anchor.price * apr_bps as i128 * dt / (10_000 * YEAR)
                + 1;
            assert!(st.high_water <= linear, "seed {seed}: {} > linear {linear}", st.high_water);
            // step bound: at most the allowance for the time actually folded in this sync
            let covered = st.last_observation.timestamp.saturating_sub(prev.last_observation.timestamp) as i128;
            let x = apr_bps as f64 / 10_000.0 * covered as f64 / YEAR as f64;
            let step_cap = (prev.high_water as f64 * x.exp()) as i128 + 64;
            assert!(st.high_water <= step_cap.max(prev.high_water), "seed {seed}: step {} vs {step_cap}", st.high_water);
            if st != prev {
                moved += 1;
                if st.high_water > prev.high_water {
                    rose += 1;
                }
            }
            prev = st;
            assert!(w.solvent());
            let _ = c.try_claim_yield(&a);
        }
        w.at(EXPIRY + 8 * DAY);
        c.finalize();
        c.redeem(&a, &face, &0);
        c.claim_yield(&a);
        assert!(w.solvent());
    }
    std::println!("hostile mixed feed: {bad_seen} bad records, {moved} syncs changed state, {rose} raised the mark");
    assert!(bad_seen > 200 && moved > 50 && rose > 10, "fuzz was vacuous");
}
