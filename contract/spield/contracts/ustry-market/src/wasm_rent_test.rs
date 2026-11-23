//! Storage rent with every contract running as its **compiled release WASM**, under mainnet's
//! state-archival settings (a new entry gets 120 days, nothing can be extended beyond 180).
//!
//! The rule being pinned: the series, the claim tokens and the market renew their instance (and
//! code) only in their final 7 days. Mainnet gives every new entry 120 days, so with no prepay at
//! all no user transaction pays rent until day 113 after deploy: a 60-day term, the 7-day grace and
//! about 46 days of exits. The opt-in prepay (`scripts/prepay_ttl.mjs --prepay`) extends that.
//! Rent is charged only when a TTL is extended, so "every live-until ledger is unchanged after the
//! call" is the same as "the call paid no rent".
//!
//! ```sh
//! cargo build --release --target wasm32v1-none \
//!   -p spield-ustry-market -p spield-ustry-series -p spield-ustry-nav -p spield-rwa-token
//! cargo test -p spield-ustry-market --features wasm-budget -- --nocapture wasm_rent
//! ```
extern crate std;

use soroban_sdk::{
    testutils::{Address as _, Deployer as _, IssuerFlags, Ledger as _},
    token::StellarAssetClient,
    Address, Env, String,
};

mod market {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/spield_ustry_market.wasm");
}
mod series {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/spield_ustry_series.wasm");
}
#[allow(clippy::too_many_arguments)]
mod nav {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/spield_ustry_nav.wasm");
}
mod claim {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/spield_rwa_token.wasm");
}

const UNIT: i128 = 10_000_000;
const DAY: u64 = 86_400;
const LEDGERS_PER_DAY: u32 = 17_280;
const START: u64 = 1_800_000_000;
const SEQ0: u32 = 1_000_000;
const P0: i128 = 108_000_000;
const SCALAR_12: i128 = 1_000_000_000_000;
/// Mainnet state-archival settings, read from the network on 2026-11-23.
const MIN_PERSISTENT_TTL: u32 = 2_073_600; // 120 days
const MAX_ENTRY_TTL: u32 = 3_110_400; // 180 days
const TERM: u64 = 60 * DAY;
const GRACE: u64 = 7 * DAY;

struct Rig {
    env: Env,
    series: Address,
    tokens: [Address; 3],
    market: Address,
}

impl Rig {
    /// Move the clock and the ledger sequence together (5 s ledgers), as the network does.
    fn at_day(&self, day: f64) {
        let secs = (day * DAY as f64) as u64;
        self.env.ledger().with_mut(|l| {
            l.timestamp = START + secs;
            l.sequence_number = SEQ0 + (secs / 5) as u32;
        });
    }
    fn seq(&self) -> u32 {
        self.env.ledger().sequence()
    }
    /// Absolute live-until ledger of every rent-bearing entry we deploy: instance and code of the
    /// series, each claim token and the market.
    fn live_until(&self) -> std::vec::Vec<(std::string::String, u32)> {
        let d = self.env.deployer();
        let mut out = std::vec::Vec::new();
        let named = [
            ("series", &self.series),
            ("receipt", &self.tokens[0]),
            ("pt", &self.tokens[1]),
            ("yt", &self.tokens[2]),
            ("market", &self.market),
        ];
        for (name, id) in named {
            out.push((std::format!("{name} instance"), self.seq() + d.get_contract_instance_ttl(id)));
            out.push((std::format!("{name} code"), self.seq() + d.get_contract_code_ttl(id)));
        }
        out
    }
    fn days_left(&self) -> std::vec::Vec<(std::string::String, f64)> {
        self.live_until()
            .into_iter()
            .map(|(n, u)| (n, (u - self.seq()) as f64 / LEDGERS_PER_DAY as f64))
            .collect()
    }
}

#[test]
fn wasm_rent_no_prepay_a_60_day_series_is_rent_free_to_day_113() {
    run(None);
}

#[test]
fn wasm_rent_opt_in_prepay_extends_a_90_day_exit_window() {
    run(Some(90.0));
}

/// One 60-day series, with no prepay (`None`) or prepaid the way `prepay_ttl.mjs` does for an exit
/// window of `Some(days)`, then used across the term, the grace and every day of the rent-free
/// window.
fn run(prepay_exit_days: Option<f64>) {
    let env = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.mock_all_auths();
    env.cost_estimate().budget().reset_unlimited();
    env.ledger().with_mut(|l| {
        l.timestamp = START;
        l.sequence_number = SEQ0;
        l.min_persistent_entry_ttl = MIN_PERSISTENT_TTL;
        l.min_temp_entry_ttl = 17_280;
        l.max_entry_ttl = MAX_ENTRY_TTL;
    });
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    sac.issuer().set_flag(IssuerFlags::ClawbackEnabledFlag);
    let asset = sac.address();
    let feed = env.register(nav::WASM, (admin.clone(), admin.clone(), asset.clone(), P0, START, 60u64, 5_000u32));
    let navc = nav::Client::new(&env, &feed);

    // ---- deploy (all of this is the deployer's transactions)
    let s = env.register(
        series::WASM,
        (
            admin.clone(),
            asset.clone(),
            feed.clone(),
            START + TERM,
            series::Params { max_age: DAY, grace: GRACE, max_apr_bps: 2_000, cap: 10_000_000 * UNIT, split_cap: 10_000_000 * UNIT, window: 16 },
        ),
    );
    let tok = |kind: u32| env.register(claim::WASM, (s.clone(), kind, String::from_str(&env, "C"), String::from_str(&env, "C")));
    let tokens = [tok(0), tok(1), tok(2)];
    let sc = series::Client::new(&env, &s);
    sc.bind_tokens(&tokens[0], &tokens[1], &tokens[2]);
    let m = env.register(market::WASM, (admin.clone(), Address::generate(&env)));
    let mc = market::Client::new(&env, &m);
    mc.initialize(&s, &(160 * SCALAR_12), &(SCALAR_12 / 1_000), &(SCALAR_12 * 35 / 1_000), &2_000);
    let mint = |who: &Address, a: i128| StellarAssetClient::new(&env, &asset).mint(who, &a);
    let lp = Address::generate(&env);
    mint(&lp, 200_000 * UNIT);
    let lp_face = sc.deposit_split(&lp, &(100_000 * UNIT), &0);
    let lp_shares = mc.add_liquidity(&lp, &lp_face, &(100_000 * UNIT), &0);
    let rig = Rig { env: env.clone(), series: s.clone(), tokens: tokens.clone(), market: m.clone() };

    // What a fresh deploy gets: mainnet's 120-day minimum for every new entry.
    for (name, days) in rig.days_left() {
        assert!((days - 120.0).abs() < 0.1, "{name}: a fresh entry should start at 120 days, got {days:.1}");
    }
    // The opt-in prepay: expiry + exit window + the 7-day renewal margin, capped at the max.
    let label = match prepay_exit_days {
        None => std::string::String::from("no prepay"),
        Some(d) => std::format!("prepay, {d} d exit window"),
    };
    let target_days = match prepay_exit_days {
        None => 120.0,
        Some(exit) => 60.0 + exit + 7.0,
    };
    if prepay_exit_days.is_some() {
        let target = ((target_days * LEDGERS_PER_DAY as f64) as u32).min(3_110_000);
        for id in [&s, &tokens[0], &tokens[1], &tokens[2], &m] {
            env.deployer().extend_ttl(id.clone(), target, target);
        }
    }
    for (name, days) in rig.days_left() {
        std::println!("{label}, after deploy: {name:<17} {days:6.1} days");
        assert!((days - target_days).abs() < 0.1, "{name}: expected {target_days} days, got {days:.1}");
    }
    let prepaid = rig.live_until();

    // ---- users, across the term, the grace and the exit window
    let alice = Address::generate(&env);
    let bob = Address::generate(&env);
    mint(&alice, 50_000 * UNIT);
    mint(&bob, 50_000 * UNIT);
    let mut checks = 0u32;
    let mut no_rent = |label: &str, rig: &Rig| {
        assert_eq!(rig.live_until(), prepaid, "{label}: a user transaction renewed (and paid rent for) an entry");
        checks += 1;
    };
    let mut price = P0;
    let mut publish = |rig: &Rig, day: f64| {
        price += 20_000;
        navc.publish(&price, &(START + (day * DAY as f64) as u64));
        let _ = rig;
    };

    for day in [0.5, 3.0, 12.0, 25.0, 31.0, 33.0, 45.0, 52.0, 58.5] {
        rig.at_day(day);
        publish(&rig, day);
        let face = sc.deposit_split(&alice, &(500 * UNIT), &0);
        no_rent(&std::format!("day {day}: deposit_split"), &rig);
        sc.deposit(&bob, &(100 * UNIT));
        no_rent(&std::format!("day {day}: deposit"), &rig);
        sc.split(&bob, &(50 * UNIT), &0);
        no_rent(&std::format!("day {day}: split"), &rig);
        let pt = mc.swap_exact_asset_for_pt(&bob, &(200 * UNIT), &0, &0);
        no_rent(&std::format!("day {day}: buy PT"), &rig);
        mc.swap_exact_pt_for_asset(&bob, &(pt / 2), &0, &0);
        no_rent(&std::format!("day {day}: sell PT"), &rig);
        let want = 20 * UNIT;
        mc.buy_yt_exact_out(&alice, &want, &(mc.quote_buy_yt(&want) + UNIT), &0);
        no_rent(&std::format!("day {day}: buy YT"), &rig);
        mc.sell_yt_exact_in(&alice, &(want / 2), &0, &0);
        no_rent(&std::format!("day {day}: sell YT"), &rig);
        claim::Client::new(&env, &tokens[2]).transfer(&alice, &bob, &UNIT);
        no_rent(&std::format!("day {day}: YT transfer"), &rig);
        claim::Client::new(&env, &tokens[1]).transfer(&alice, &bob, &UNIT);
        no_rent(&std::format!("day {day}: PT transfer"), &rig);
        sc.claim_yield(&alice);
        no_rent(&std::format!("day {day}: claim"), &rig);
        sc.redeem(&alice, &(face / 4), &0);
        no_rent(&std::format!("day {day}: combine"), &rig);
        sc.sync();
        no_rent(&std::format!("day {day}: sync"), &rig);
    }

    // Expiry, a post-expiry print, finalize.
    rig.at_day(60.5);
    publish(&rig, 60.5);
    sc.finalize();
    no_rent("day 60.5: finalize", &rig);

    // Exits, through the last day before the final week (the end of the rent-free window).
    let last = target_days - 7.0 - 0.5;
    rig.at_day(75.0);
    let h = sc.balance(&alice);
    sc.redeem(&alice, &(h.pt / 2), &0);
    no_rent("day 75: PT redeem", &rig);
    sc.claim_yield(&bob);
    no_rent("day 75: claim", &rig);
    rig.at_day(last - 5.0);
    mc.remove_liquidity(&lp, &(lp_shares / 2), &0, &0);
    no_rent("late LP exit", &rig);
    sc.withdraw_receipts(&bob, &(10 * UNIT));
    no_rent("late withdraw receipts", &rig);
    rig.at_day(last);
    let h = sc.balance(&alice);
    sc.redeem(&alice, &h.pt, &0);
    no_rent("last day: PT redeem", &rig);
    mc.remove_liquidity(&lp, &(lp_shares / 4), &0, &0);
    no_rent("last day: LP exit", &rig);
    std::println!("{label}: {checks} user transactions from day 0.5 to day {last}: none renewed anything");

    // ---- the safety net: still in use in the final week, the contracts renew themselves rather
    // than archive (that late user pays, the one case left).
    let late = target_days - 6.0;
    rig.at_day(late);
    for (name, days) in rig.days_left() {
        assert!(days < 7.0, "{name}: {days:.1} days left at day {late}");
    }
    sc.withdraw_receipts(&bob, &(10 * UNIT));
    mc.remove_liquidity(&lp, &(lp_shares / 8), &0, &0);
    let after = rig.days_left();
    for (name, days) in &after {
        std::println!("day {late:.0} after a late exit: {name:<17} {days:6.1} days");
    }
    for name in ["series instance", "series code", "receipt instance", "receipt code", "market instance", "market code"] {
        let days = after.iter().find(|(n, _)| n == name).unwrap().1;
        assert!(days >= 29.9, "{name} was not renewed by a late exit ({days:.1} days)");
    }
}
