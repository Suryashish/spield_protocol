//! Resource cost with every contract running as its **compiled release WASM**.
//!
//! `srstack.md` §1 records why this exists: a native test fixture omits VM instantiation and
//! per-module memory, and once reported a path at 22% of memory that did not run on chain at all.
//! These numbers include that cost.
//!
//! Needs the release WASMs built first, so it is behind a feature:
//! ```sh
//! cargo build --release --target wasm32v1-none \
//!   -p spield-ustry-market -p spield-ustry-series -p spield-ustry-nav -p spield-rwa-token
//! cargo test -p spield-ustry-market --features wasm-budget -- --nocapture wasm
//! ```
extern crate std;

use soroban_sdk::{
    testutils::{Address as _, IssuerFlags, Ledger as _},
    token::StellarAssetClient,
    Address, Env, String,
};

mod market {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/spield_ustry_market.wasm");
}
mod series {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/spield_ustry_series.wasm");
}
// The generated client mirrors ustry-nav's 8-argument constructor.
#[allow(clippy::too_many_arguments)]
mod nav {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/spield_ustry_nav.wasm");
}
mod claim {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/spield_rwa_token.wasm");
}

const UNIT: i128 = 10_000_000;
const DAY: u64 = 86_400;
const START: u64 = 1_800_000_000;
const P0: i128 = 108_000_000;
const SCALAR_12: i128 = 1_000_000_000_000;
/// Read from the network's `ConfigSettingContractComputeV0` (`srstack.md` §1).
const TX_MAX_INSTRUCTIONS: i64 = 400_000_000;
const TX_MEMORY_LIMIT: i64 = 41_943_040;

fn cost(env: &Env, label: &str) {
    cost_only(env, label);
    let r = env.cost_estimate().resources();
    // Half the ceiling, not the ceiling: leave room for what the fixture still cannot see.
    assert!(r.instructions < TX_MAX_INSTRUCTIONS / 2, "{label}: instructions");
    assert!(r.mem_bytes < TX_MEMORY_LIMIT / 2, "{label}: memory");
}

fn cost_only(env: &Env, label: &str) {
    let r = env.cost_estimate().resources();
    std::println!(
        "{:<26} insns {:>11} ({:>5.1}%)  mem {:>10} ({:>5.1}%)  reads {:>2}  writes {:>2}  wbytes {:>6}",
        label,
        r.instructions,
        r.instructions as f64 * 100.0 / TX_MAX_INSTRUCTIONS as f64,
        r.mem_bytes,
        r.mem_bytes as f64 * 100.0 / TX_MEMORY_LIMIT as f64,
        r.disk_read_entries + r.memory_read_entries,
        r.write_entries,
        r.write_bytes,
    );
}

#[test]
fn wasm_every_path_fits_the_mainnet_budget_with_room() {
    let env = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.mock_all_auths();
    env.cost_estimate().budget().reset_unlimited();
    env.ledger().set_timestamp(START);
    env.ledger().with_mut(|l| {
        l.min_persistent_entry_ttl = 500_000;
        l.min_temp_entry_ttl = 500_000;
        l.max_entry_ttl = 6_312_000;
    });
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    sac.issuer().set_flag(IssuerFlags::ClawbackEnabledFlag);
    let asset = sac.address();
    let feed = env.register(nav::WASM, (admin.clone(), admin.clone(), asset.clone(), P0, START, 60u64, 5_000u32));
    let s = env.register(
        series::WASM,
        (
            admin.clone(),
            asset.clone(),
            feed.clone(),
            START + 90 * DAY,
            series::Params { max_age: DAY, grace: 7 * DAY, max_apr_bps: 2_000, cap: 10_000_000 * UNIT, split_cap: 10_000_000 * UNIT, window: 16 },
        ),
    );
    let tok = |kind: u32| env.register(claim::WASM, (s.clone(), kind, String::from_str(&env, "C"), String::from_str(&env, "C")));
    let (r, pt, yt) = (tok(0), tok(1), tok(2));
    let sc = series::Client::new(&env, &s);
    sc.bind_tokens(&r, &pt, &yt);
    let m = env.register(market::WASM, (admin.clone(), Address::generate(&env)));
    let mc = market::Client::new(&env, &m);
    mc.initialize(&s, &(160 * SCALAR_12), &(SCALAR_12 / 1_000), &(SCALAR_12 * 35 / 1_000), &2_000);

    let mint = |who: &Address, a: i128| StellarAssetClient::new(&env, &asset).mint(who, &a);
    let lp = Address::generate(&env);
    mint(&lp, 200_000 * UNIT);
    let face = sc.deposit_split(&lp, &(100_000 * UNIT), &0);
    mc.add_liquidity(&lp, &face, &(100_000 * UNIT), &0);

    let t = Address::generate(&env);
    mint(&t, 10_000 * UNIT);
    env.cost_estimate().budget().reset_unlimited();
    let got_pt = mc.swap_exact_asset_for_pt(&t, &(1_000 * UNIT), &0, &0);
    cost(&env, "swap_exact_asset_for_pt");
    env.cost_estimate().budget().reset_unlimited();
    mc.swap_exact_pt_for_asset(&t, &got_pt, &0, &0);
    cost(&env, "swap_exact_pt_for_asset");

    // Where the memory goes: the series primitives on their own.
    env.ledger().set_timestamp(START + DAY / 4);
    nav::Client::new(&env, &feed).publish(&(P0 + 10_000), &(START + DAY / 4));
    env.cost_estimate().budget().reset_unlimited();
    sc.sync();
    cost_only(&env, "  series.sync (folds 1)");
    env.cost_estimate().budget().reset_unlimited();
    sc.state();
    cost_only(&env, "  series.state (pure)");
    let probe = Address::generate(&env);
    mint(&probe, 10 * UNIT);
    env.cost_estimate().budget().reset_unlimited();
    sc.deposit_split(&probe, &(10 * UNIT), &0);
    cost_only(&env, "  series.deposit_split");
    env.cost_estimate().budget().reset_unlimited();
    claim::Client::new(&env, &yt).transfer(&probe, &lp, &UNIT);
    cost_only(&env, "  yt.transfer");

    // Force the YT buy to fold a fresh NAV sample, its most expensive shape.
    env.ledger().set_timestamp(START + DAY / 2);
    nav::Client::new(&env, &feed).publish(&(P0 + 20_000), &(START + DAY / 2));
    let n = 2_000 * UNIT;
    let max_in = mc.quote_buy_yt(&n) + UNIT;
    env.cost_estimate().budget().reset_unlimited();
    mc.buy_yt_exact_out(&t, &n, &max_in, &0);
    cost(&env, "buy_yt_exact_out (+fold)");
    env.cost_estimate().budget().reset_unlimited();
    mc.sell_yt_exact_in(&t, &n, &0, &0);
    cost(&env, "sell_yt_exact_in");

    let shares = mc.lp_position(&lp).0;
    assert_eq!(claim::Client::new(&env, &yt).balance(&m), 0, "no YT left in the market");
    mint(&lp, 2_000 * UNIT);
    let more_pt = sc.deposit_split(&lp, &(1_000 * UNIT), &0);
    env.cost_estimate().budget().reset_unlimited();
    mc.add_liquidity(&lp, &more_pt, &(1_000 * UNIT), &1);
    cost(&env, "add_liquidity");
    env.cost_estimate().budget().reset_unlimited();
    mc.remove_liquidity(&lp, &(shares / 4), &0, &0);
    cost(&env, "remove_liquidity");
}

// ------------------------------------------------------------------ RedStone mainnet fork

/// The same paths on the **mainnet configuration**: genuine USTRY SAC and RedStone's SEP-40
/// wrapper, both from captured mainnet state (`ustry-series/fixtures/redstone-mainnet.txt`,
/// refreshed by `scripts/fetch_redstone_fork.mjs`). RedStone's wrapper is not the testnet relay,
/// so every NAV fold here costs what it will cost on mainnet.
#[test]
fn wasm_every_path_fits_on_the_redstone_mainnet_fork() {
    use soroban_ledger_snapshot::LedgerSnapshot;
    use soroban_sdk::xdr::{LedgerEntry, LedgerEntryData, LedgerEntryExt, LedgerKey, Limits, ReadXdr};
    const FIXTURE: &str = include_str!("../../ustry-series/fixtures/redstone-mainnet.txt");
    // sha256("Public Global Stellar Network ; September 2015")
    const PUBNET: &str = "7ac33997544e3175d266bd022439b22cdb16508c01163f26e5cb2a3e1045a979";

    let (mut seq, mut now) = (0u32, 0u64);
    let (mut token, mut oracle) = (std::string::String::new(), std::string::String::new());
    let mut entries = std::vec::Vec::new();
    for line in FIXTURE.lines().filter(|l| !l.starts_with('#')) {
        let f: std::vec::Vec<&str> = line.split(' ').collect();
        match f[0] {
            "sequence" => seq = f[1].parse().unwrap(),
            "timestamp" => now = f[1].parse().unwrap(),
            "token" => token = f[1].into(),
            "oracle" => oracle = f[1].into(),
            "entry" => {
                let k = LedgerKey::from_xdr_base64(f[1], Limits::none()).unwrap();
                let v = LedgerEntry {
                    last_modified_ledger_seq: f[4].parse().unwrap(),
                    data: LedgerEntryData::from_xdr_base64(f[2], Limits::none()).unwrap(),
                    ext: LedgerEntryExt::V0,
                };
                let live: u32 = f[3].parse().unwrap();
                entries.push((std::boxed::Box::new(k), (std::boxed::Box::new(v), (live > 0).then_some(live))));
            }
            _ => {}
        }
    }
    let mut id = [0u8; 32];
    for (i, b) in id.iter_mut().enumerate() {
        *b = u8::from_str_radix(&PUBNET[2 * i..2 * i + 2], 16).unwrap();
    }
    let mut env = Env::from_ledger_snapshot(LedgerSnapshot {
        protocol_version: 25,
        sequence_number: seq,
        timestamp: now,
        network_id: id,
        base_reserve: 5_000_000,
        min_persistent_entry_ttl: 120_960,
        min_temp_entry_ttl: 17_280,
        max_entry_ttl: 3_110_400,
        ledger_entries: entries,
    });
    env.set_config(soroban_sdk::testutils::EnvTestConfig { capture_snapshot_at_drop: false });
    env.mock_all_auths();
    env.cost_estimate().budget().reset_unlimited();
    let asset = Address::from_str(&env, &token);
    let feed = Address::from_str(&env, &oracle);

    let admin = Address::generate(&env);
    let s = env.register(
        series::WASM,
        (
            admin.clone(),
            asset.clone(),
            feed,
            now + 30 * DAY,
            series::Params { max_age: 13 * 3_600, grace: 7 * DAY, max_apr_bps: 2_000, cap: 10_000_000 * UNIT, split_cap: 10_000_000 * UNIT, window: 16 },
        ),
    );
    let tok = |kind: u32| env.register(claim::WASM, (s.clone(), kind, String::from_str(&env, "C"), String::from_str(&env, "C")));
    let (r, pt, yt) = (tok(0), tok(1), tok(2));
    let sc = series::Client::new(&env, &s);
    sc.bind_tokens(&r, &pt, &yt);
    let m = env.register(market::WASM, (admin.clone(), Address::generate(&env)));
    let mc = market::Client::new(&env, &m);
    mc.initialize(&s, &(160 * SCALAR_12), &(SCALAR_12 / 1_000), &(SCALAR_12 * 35 / 1_000), &2_000);

    let mint = |who: &Address, a: i128| StellarAssetClient::new(&env, &asset).mint(who, &a);
    let lp = Address::generate(&env);
    mint(&lp, 2_000 * UNIT);
    let face = sc.deposit_split(&lp, &(1_000 * UNIT), &0);
    mc.add_liquidity(&lp, &face, &(1_000 * UNIT), &0);

    std::println!("-- RedStone mainnet fork --");
    let t = Address::generate(&env);
    mint(&t, 1_000 * UNIT);
    env.cost_estimate().budget().reset_unlimited();
    let got_pt = mc.swap_exact_asset_for_pt(&t, &(10 * UNIT), &0, &0);
    cost(&env, "swap_exact_asset_for_pt");
    env.cost_estimate().budget().reset_unlimited();
    mc.swap_exact_pt_for_asset(&t, &got_pt, &0, &0);
    cost(&env, "swap_exact_pt_for_asset");
    let n = 20 * UNIT;
    let max_in = mc.quote_buy_yt(&n) + UNIT;
    env.cost_estimate().budget().reset_unlimited();
    mc.buy_yt_exact_out(&t, &n, &max_in, &0);
    cost(&env, "buy_yt_exact_out");
    env.cost_estimate().budget().reset_unlimited();
    mc.sell_yt_exact_in(&t, &n, &0, &0);
    cost(&env, "sell_yt_exact_in");
    let shares = mc.lp_position(&lp).0;
    env.cost_estimate().budget().reset_unlimited();
    mc.remove_liquidity(&lp, &(shares / 4), &0, &0);
    cost(&env, "remove_liquidity");
}
