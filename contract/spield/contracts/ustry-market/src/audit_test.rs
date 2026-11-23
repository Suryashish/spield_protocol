//! Adversarial audit tests for the USTRY stack (see `proper-test-of-ustry.md`).
//!
//! Each test is named `audit_hN_…` after the hypothesis it checks in the report. They run the
//! real series, NAV relay, claim tokens and market from the parent `test` module's `World`.
//! A test that *passes* means the behaviour described in its name was reproduced: for a defence
//! that means the defence held, for a finding it means the weakness is real.

extern crate std;

use super::*;
use soroban_sdk::{contract, contractimpl, symbol_short};
use std::{println, vec::Vec as StdVec};

// ------------------------------------------------------------------ a hostile "claim token"

/// Reports the right `series`, `kind` and `decimals`, so `bind_tokens` accepts it, but its
/// `steal` moves claims without the owner's signature.
#[contract]
pub struct EvilToken;

#[contractimpl]
impl EvilToken {
    pub fn __constructor(env: Env, series: Address, kind: u32) {
        env.storage().instance().set(&symbol_short!("s"), &series);
        env.storage().instance().set(&symbol_short!("k"), &kind);
    }
    pub fn series(env: Env) -> Address {
        env.storage().instance().get(&symbol_short!("s")).unwrap()
    }
    pub fn kind(env: Env) -> u32 {
        env.storage().instance().get(&symbol_short!("k")).unwrap()
    }
    pub fn decimals(_env: Env) -> u32 {
        7
    }
    pub fn issued(_env: Env, _owner: Address, _amount: i128, _mint: bool) {}
    pub fn steal(env: Env, from: Address, to: Address, amount: i128) {
        let s = Self::series(env.clone());
        let k = Self::kind(env.clone());
        UstrySeriesClient::new(&env, &s).transfer_claim(&from, &to, &amount, &k);
    }
}

fn series_params() -> SeriesParams {
    SeriesParams { max_age: DAY, grace: 7 * DAY, max_apr_bps: 2_000, cap: 10_000_000 * UNIT, split_cap: 10_000_000 * UNIT, window: 16 }
}

// ------------------------------------------------------------------ H1 — token binding trust

#[test]
fn audit_h1_a_hostile_token_bound_by_the_admin_can_move_any_holders_claims() {
    let w = World::new(90 * DAY);
    let s2 = w.env.register(
        UstrySeries,
        (w.admin.clone(), w.asset.clone(), w.nav.clone(), w.expiry, series_params()),
    );
    let evil: StdVec<Address> =
        (0..3u32).map(|k| w.env.register(EvilToken, (s2.clone(), k))).collect();
    let sc = UstrySeriesClient::new(&w.env, &s2);
    // Every on-chain check in bind_tokens passes: series(), kind() and decimals() all match.
    sc.bind_tokens(&evil[0], &evil[1], &evil[2]);

    let victim = w.user(1_000 * UNIT);
    sc.deposit(&victim, &(1_000 * UNIT));
    let thief = w.user(0);

    w.env.set_auths(&[]); // no signature from anyone
    EvilTokenClient::new(&w.env, &evil[0]).steal(&victim, &thief, &(1_000 * UNIT));
    w.env.mock_all_auths();

    sc.withdraw_receipts(&thief, &(1_000 * UNIT));
    assert_eq!(w.bal(&thief), 1_000 * UNIT);
    assert_eq!(sc.balance(&victim).receipt, 0);
}

// ------------------------------------------------------------------ H2 — compromised NAV publisher

#[test]
fn audit_h2_a_compromised_nav_publisher_moves_pt_principal_to_yt_up_to_the_rate_cap() {
    let term = 365 * DAY;
    let honest = World::new(term);
    let attacked = World::new(term);
    let setup = |w: &World| {
        let (a, face) = w.user_with_py(10_000 * UNIT);
        let b = w.user(0);
        w.yt().transfer(&a, &b, &face);
        (a, b, face)
    };
    let (ha, hb, hface) = setup(&honest);
    let (aa, ab, aface) = setup(&attacked);
    assert_eq!(hface, aface);

    // Honest NAV prints every 12h for 364 days.
    for w in [&honest, &attacked] {
        w.advance(364 * DAY);
        w.s().sync();
    }

    // The publisher key is compromised one day before expiry: two +50% prints 60 s apart
    // (max_move_bps = 5000 and the 60 s floor allow exactly this).
    let p = attacked.s().state().last_observation.price;
    let q = p * 3 / 2;
    let r = q * 3 / 2;
    attacked.skip(60);
    attacked.publish(q);
    attacked.skip(60);
    attacked.publish(r);
    let st = attacked.s().sync();
    // FIXED (H-1): the step bound allows max_apr × (time since the previous sample) — two
    // 60-second steps here — instead of the whole year's unused headroom.
    let step_cap = p + p * 2_000 * 120 / (10_000 * YEAR as i128) + 2;
    println!("H2: honest NAV {p}, spiked print {r}, high-water now {} (step bound {step_cap})", st.high_water);
    assert!(st.high_water <= step_cap, "one print can only move the mark by its step allowance");

    // FIXED (L-1): value_usd() never values above the rate-bounded high-water mark.
    let v = attacked.s().value_usd(&UNIT);
    println!("H2: value_usd(1 USTRY) after the spike = {v} (honest ~{})", p * UNIT / 100_000_000);
    assert!(v <= st.high_water * UNIT / 100_000_000);

    // The honest NAV resumes (two -33% steps, the move bound forbids one -55% step).
    attacked.skip(60);
    attacked.publish(r * 2 / 3);
    attacked.skip(60);
    attacked.publish(r * 2 / 3 * 2 / 3);
    attacked.s().sync();
    let status = attacked.s().status();
    println!("H2: after the honest price returns, entry_open = {}", status.entry_open);
    // Before the fix the ratcheted mark blocked new splits for months; now the honest price is
    // within dust of the mark and entry reopens with the next ordinary print.
    attacked.advance(DAY / 2);
    assert!(attacked.s().status().entry_open, "entry is not locked out by the spike");

    for w in [&honest, &attacked] {
        let left = w.expiry - w.now() + DAY;
        w.advance(left);
        w.s().finalize();
    }
    let pt_h = honest.s().redeem(&ha, &hface, &0);
    let yt_h = honest.s().claim_yield(&hb);
    let pt_a = attacked.s().redeem(&aa, &aface, &0);
    let yt_a = attacked.s().claim_yield(&ab);
    let loss = pt_h - pt_a;
    println!(
        "H2: PT holder gets {pt_h} honest vs {pt_a} attacked (loss {loss} = {:.2}% of the 10,000 USTRY deposit); YT holder {yt_h} -> {yt_a}",
        loss as f64 * 100.0 / (10_000 * UNIT) as f64
    );
    // FIXED (H-1): was 13.15% of the deposit; now dust.
    assert!(loss * 100_000 <= 10_000 * UNIT, "loss {loss} must be under 0.001% of the deposit");
}

// ------------------------------------------------------------------ H3 — just-in-time YT

fn jit_round_trip(fee_root: i128) -> (i128, i128) {
    let w = World::build(90 * DAY, fee_root, APY_350, 2_000);
    w.std_seed();
    w.advance(DAY);
    let atk = w.user(10_000 * UNIT);
    let before = w.bal(&atk);
    // 60 s before the next 12h print.
    w.skip(DAY / 2 - 60);
    let paid = w.m().buy_yt_exact_out(&atk, &(20_000 * UNIT), &(10_000 * UNIT), &0);
    let yt = w.yt().balance(&atk);
    w.skip(60);
    w.publish(World::nav_at(w.now()));
    w.m().sell_yt_exact_in(&atk, &yt, &0, &0);
    let claimed = w.s().claim_yield(&atk);
    let pnl = w.bal(&atk) - before;
    println!("H3 fee_root={fee_root}: paid {paid} for {yt} YT, yield claimed {claimed}, net P&L {pnl}");
    (pnl, claimed)
}

#[test]
fn audit_h3_buying_yt_just_before_a_nav_print_and_selling_just_after() {
    let (pnl_fee, claimed) = jit_round_trip(FEE_ROOT_010);
    assert!(claimed > 0, "the print did pay the YT");
    assert!(pnl_fee < 0, "with the recommended fee the round trip loses");
    let (pnl_zero, _) = jit_round_trip(0);
    println!("H3: with ln_fee_root = 0 the same round trip nets {pnl_zero}");
}

// ------------------------------------------------------------------ H4 — window flush at finalize

#[test]
fn audit_h4_more_than_window_post_expiry_prints_hide_the_last_pre_expiry_rise() {
    let run = |post_prints: u32| -> (i128, i128) {
        let w = World::new(30 * DAY);
        w.user_with_py(10_000 * UNIT);
        w.advance(29 * DAY);
        w.s().sync();
        let hw0 = w.s().state().high_water;
        // A genuine rise one hour before expiry, not yet folded by anyone. +0.04% over the 23 h
        // since the last print: inside the 20%/yr step allowance (~0.05%), so the rate bound
        // does not clamp it and the test isolates the window flush. (A rise above the step
        // allowance is clamped and caught up later — see the series test
        // `an_honest_jump_above_the_step_allowance_is_deferred_not_lost`.)
        w.skip(w.expiry - w.now() - 3_600);
        let peak = hw0 * 10_004 / 10_000;
        w.publish(peak);
        w.skip(3_600);
        for _ in 0..post_prints {
            w.skip(60);
            w.publish(peak);
        }
        (w.s().finalize().high_water, peak)
    };
    let (hw_1, peak) = run(1);
    let (hw_16, _) = run(16);
    println!("H4: peak {peak}; finalized high-water with 1 post-expiry print {hw_1}, with 16 {hw_16}");
    assert_eq!(hw_1, peak);
    assert!(hw_16 < peak, "the pre-expiry rise fell out of the 16-record window");
}

// ------------------------------------------------------------------ H5 — grace finalize, stale state

#[test]
fn audit_h5_a_grace_finalize_on_an_unsynced_series_pays_yt_nothing() {
    let w = World::new(30 * DAY);
    let (a, face) = w.user_with_py(10_000 * UNIT);
    let b = w.user(0);
    w.yt().transfer(&a, &b, &face);
    // The feed prints honestly through expiry, but nobody syncs, trades or finalizes.
    w.advance(31 * DAY);
    w.skip(8 * DAY); // past expiry + grace (7 days)
    let st = w.s().finalize();
    let owed = face
        * (FACTOR_SCALE * 100_000_000 / P0
            - FACTOR_SCALE * 100_000_000 / World::nav_at(w.expiry))
        / FACTOR_SCALE;
    println!("H5: finalized high-water {} (seed {P0}); YT would have earned ~{owed}", st.high_water);
    assert_eq!(st.high_water, P0);
    assert_eq!(w.s().claim_yield(&b), 0);
}

// ------------------------------------------------------------------ H6 — stranded value

#[test]
fn audit_h6_burned_pt_leaves_its_backing_locked_in_the_series_forever() {
    let w = World::new(30 * DAY);
    let (a, face) = w.user_with_py(1_000 * UNIT);
    w.pt().burn(&a, &face);
    w.advance(31 * DAY);
    w.s().finalize();
    w.s().claim_yield(&a);
    let st = w.s().state();
    println!("H6: face {} total_yt {} backing {} held {}", st.face, st.total_yt, st.backing, w.bal(&w.series));
    assert_eq!(st.face, 0);
    assert!(st.backing > 900 * UNIT, "nobody can ever claim this USTRY; there is no sweep");
}

// ------------------------------------------------------------------ H7 — access control (no mocks)

#[test]
fn audit_h7_every_privileged_or_owner_path_refuses_an_unsigned_caller() {
    let w = World::new(90 * DAY);
    let (lp, shares) = w.std_seed();
    let (alice, face) = w.user_with_py(1_000 * UNIT);
    let mallory = w.user(0);
    let nav = UstryNavClient::new(&w.env, &w.nav);
    w.env.set_auths(&[]);

    // claim token hooks
    assert!(w.pt().try_issued(&mallory, &UNIT, &true).is_err());
    assert!(w.pt().try_transfer(&alice, &mallory, &1).is_err());
    assert!(w.yt().try_burn(&alice, &1).is_err());
    // series owner + admin paths
    assert!(w.s().try_split(&alice, &1, &0).is_err());
    assert!(w.s().try_claim_yield(&alice).is_err());
    assert!(w.s().try_redeem(&alice, &1, &0).is_err());
    assert!(w.s().try_burn_claim(&alice, &1, &2).is_err());
    assert!(w.s().try_bind_tokens(&mallory, &mallory, &mallory).is_err());
    assert!(w.s().try_propose_admin(&mallory).is_err());
    // NAV relay
    assert!(nav.try_publish(&P0, &w.now()).is_err());
    assert!(nav.try_set_publisher(&mallory).is_err());
    assert!(nav.try_set_max_move_bps(&5_000).is_err());
    // market owner + admin paths
    assert!(w.m().try_remove_liquidity(&lp, &shares, &0, &0).is_err());
    assert!(w.m().try_buy_yt_exact_out(&alice, &UNIT, &UNIT, &0).is_err());
    assert!(w.m().try_swap_exact_pt_for_asset(&alice, &1, &0, &0).is_err());
    assert!(w.m().try_set_treasury(&mallory).is_err());
    assert!(w.m().try_schedule_fee_params(&0, &0).is_err());
    assert!(w.m().try_apply_fee_params().is_err());
    assert!(w.m().try_skim(&mallory).is_err());
    assert!(w.m().try_schedule_upgrade(&BytesN::from_array(&w.env, &[0; 32])).is_err());
    w.env.mock_all_auths();

    // bind_tokens is one-shot even for the admin
    let t = w.s().config().tokens;
    assert!(w.s().try_bind_tokens(&t.get(0).unwrap(), &t.get(1).unwrap(), &t.get(2).unwrap()).is_err());

    // transfer_from needs an allowance, consumes it exactly, and expires
    assert!(w.pt().try_transfer_from(&mallory, &alice, &mallory, &1).is_err());
    let seq = w.env.ledger().sequence();
    w.pt().approve(&alice, &mallory, &10, &(seq + 100));
    w.pt().transfer_from(&mallory, &alice, &mallory, &4);
    assert_eq!(w.pt().allowance(&alice, &mallory), 6);
    assert!(w.pt().try_transfer_from(&mallory, &alice, &mallory, &7).is_err());
    w.env.ledger().with_mut(|l| l.sequence_number = seq + 101);
    assert_eq!(w.pt().allowance(&alice, &mallory), 0);
    assert!(w.pt().try_transfer_from(&mallory, &alice, &mallory, &1).is_err());
    assert_eq!(w.pt().balance(&alice), face - 4);
}

#[test]
fn audit_h7b_approve_with_an_expiry_beyond_the_max_ttl() {
    let w = World::new(90 * DAY);
    let (alice, _) = w.user_with_py(1_000 * UNIT);
    let spender = w.user(0);
    let seq = w.env.ledger().sequence();
    let r = w.pt().try_approve(&alice, &spender, &1, &(seq + 7_000_000));
    println!("H7b: approve 7,000,000 ledgers ahead (max TTL 6,312,000) -> ok = {}", r.is_ok());
    let r2 = w.pt().try_approve(&alice, &spender, &1, &(seq + 1_000_000));
    assert!(r2.is_ok());
}

// ------------------------------------------------------------------ H8 — LP rounding and first LP

#[test]
fn audit_h8_repeated_small_add_remove_cycles_extract_nothing() {
    let w = World::new(90 * DAY);
    w.std_seed();
    w.advance(5 * DAY);
    let (atk, _) = w.user_with_py(2_000 * UNIT);
    w.mint_to(&atk, 2_000 * UNIT);
    let pt0 = w.pt().balance(&atk);
    let as0 = w.bal(&atk);
    for i in 0..150i128 {
        let s = w.m().add_liquidity(&atk, &(1_000_003 + i * 7), &(999_989 + i * 13), &1);
        w.m().remove_liquidity(&atk, &s, &0, &0);
    }
    let dpt = w.pt().balance(&atk) - pt0;
    let das = w.bal(&atk) - as0;
    println!("H8: after 150 add/remove cycles the attacker's PT changed {dpt}, USTRY {das}");
    assert!(dpt <= 0 && das <= 0);
}

#[test]
fn audit_h8b_a_hostile_first_lp_cannot_open_the_pool() {
    // FIXED (M-1): opening an empty pool needs the admin's signature as well as the LP's.
    let w = World::new(90 * DAY);
    let atk = w.user(100_010 * UNIT);
    let face = w.s().deposit_split(&atk, &(10 * UNIT), &0);
    let env = &w.env;
    // Real authorization: the attacker signs its own add_liquidity and the PT/USTRY pulls.
    let pt = w.s().config().tokens.get(1).unwrap();
    let hostile = (atk.clone(), face, 100_000 * UNIT, 0i128);
    env.mock_auths(&[MockAuth {
        address: &atk,
        invoke: &MockAuthInvoke {
            contract: &w.market,
            fn_name: "add_liquidity",
            args: hostile.clone().into_val(env),
            sub_invokes: &[
                MockAuthInvoke {
                    contract: &pt,
                    fn_name: "transfer",
                    args: (atk.clone(), w.market.clone(), face).into_val(env),
                    sub_invokes: &[],
                },
                MockAuthInvoke {
                    contract: &w.asset,
                    fn_name: "transfer",
                    args: (atk.clone(), w.market.clone(), 100_000 * UNIT).into_val(env),
                    sub_invokes: &[],
                },
            ],
        },
    }]);
    let r = w.m().try_add_liquidity(&hostile.0, &hostile.1, &hostile.2, &hostile.3);
    env.mock_all_auths();
    println!("H8b: hostile first deposit without the admin -> ok = {}", r.is_ok());
    assert!(r.is_err(), "nobody but the admin can open the pool");
    assert_eq!(w.m().reserves(), (0, 0));
    assert_eq!(w.m().total_shares(), 0);

    // The admin-signed seed opens it; later deposits need only their own signature.
    w.std_seed();
    let t = w.user(1_000 * UNIT);
    assert!(w.m().try_swap_exact_asset_for_pt(&t, &UNIT, &0, &0).is_ok(), "the seeded pool trades");
    let (later, lface) = w.user_with_py(1_000 * UNIT);
    w.mint_to(&later, 2_000 * UNIT);
    let (pr, ar) = w.m().reserves();
    let want_as = ar * lface / pr;
    let args = (later.clone(), lface, want_as, 1i128);
    let total = w.m().total_shares();
    // Exactly the contract's arithmetic: shares = min(by_pt, by_asset), pulls floored.
    let shares = (lface * total / pr).min(want_as * total / ar);
    let pull_pt = shares * pr / total;
    let pull_as = shares * ar / total;
    env.mock_auths(&[MockAuth {
        address: &later,
        invoke: &MockAuthInvoke {
            contract: &w.market,
            fn_name: "add_liquidity",
            args: args.clone().into_val(env),
            sub_invokes: &[
                MockAuthInvoke {
                    contract: &pt,
                    fn_name: "transfer",
                    args: (later.clone(), w.market.clone(), pull_pt).into_val(env),
                    sub_invokes: &[],
                },
                MockAuthInvoke {
                    contract: &w.asset,
                    fn_name: "transfer",
                    args: (later.clone(), w.market.clone(), pull_as).into_val(env),
                    sub_invokes: &[],
                },
            ],
        },
    }]);
    let r2 = w.m().try_add_liquidity(&args.0, &args.1, &args.2, &args.3);
    env.mock_all_auths();
    println!("H8b: a later LP with only its own signature -> {:?}", r2.as_ref().map(|_| ()).map_err(|e| std::format!("{e:?}")));
    assert!(r2.is_ok(), "deposits after the opening are permissionless");
}

// ------------------------------------------------------------------ H9 — randomised invariants

#[test]
fn audit_h9_randomised_operations_conserve_ustry_and_keep_every_invariant() {
    let w = World::new(90 * DAY);
    let (lp0, _) = w.std_seed();
    let mut actors = StdVec::new();
    actors.push(lp0);
    for _ in 0..4 {
        actors.push(w.user(50_000 * UNIT));
    }
    let minted = 200_000 * UNIT + 4 * 50_000 * UNIT;
    let nav = UstryNavClient::new(&w.env, &w.nav);
    let mut seed: u64 = 0x5eed_1234_abcd;
    let mut rnd = |m: u64| {
        seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        (seed >> 33) % m
    };
    let mut ok = [0u32; 10];
    for _ in 0..600 {
        let a = actors[rnd(actors.len() as u64) as usize].clone();
        let amt = (rnd(20_000) as i128 + 1) * UNIT / 10;
        let op = rnd(10) as usize;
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
                let p = w.pt().balance(&a).min(amt);
                let x = w.bal(&a).min(amt);
                p > 0 && x > 0 && w.m().try_add_liquidity(&a, &p, &x, &1).is_ok()
            }
            6 => {
                let s = w.m().lp_position(&a).0 / 3;
                s > 0 && w.m().try_remove_liquidity(&a, &s, &0, &0).is_ok()
            }
            7 => w.s().try_claim_yield(&a).is_ok(),
            8 => {
                let n = w.pt().balance(&a).min(w.yt().balance(&a)).min(amt);
                n > 0 && w.s().try_redeem(&a, &n, &0).is_ok()
            }
            _ => {
                w.skip(rnd(6 * 3_600) + 60);
                let _ = nav.try_publish(&World::nav_at(w.now()), &w.now());
                true
            }
        };
        if done {
            ok[op] += 1;
        }
        let st = w.s().state();
        assert!(w.bal(&w.series) >= st.receipts + st.backing, "series custody");
        assert!(w.m().custody_ok(), "market custody");
        let holders = actors.iter().chain(core::iter::once(&w.market));
        let (mut pt, mut yt) = (0i128, 0i128);
        for h in holders {
            pt += w.pt().balance(h);
            yt += w.yt().balance(h);
        }
        assert_eq!(pt, st.face, "PT supply");
        assert_eq!(yt, st.total_yt, "YT supply");
        assert_eq!(w.yt().balance(&w.market), 0, "the market never keeps YT");
    }
    println!("H9: successful ops by kind {ok:?}");

    // Wind down: expiry, finalize, everyone exits everything.
    let left = w.expiry - w.now() + DAY;
    w.advance(left);
    w.s().finalize();
    for a in &actors {
        let s = w.m().lp_position(a).0;
        if s > 0 {
            w.m().remove_liquidity(a, &s, &0, &0);
        }
        let p = w.pt().balance(a);
        if p > 0 {
            w.s().redeem(a, &p, &0);
        }
        w.s().claim_yield(a);
        let r = w.s().balance(a).receipt;
        if r > 0 {
            w.s().withdraw_receipts(a, &r);
        }
    }
    let total: i128 = actors.iter().map(|a| w.bal(a)).sum::<i128>()
        + w.bal(&w.treasury)
        + w.bal(&w.series)
        + w.bal(&w.market);
    println!(
        "H9: after full exit series holds {} , market holds {} , treasury {}",
        w.bal(&w.series),
        w.bal(&w.market),
        w.bal(&w.treasury)
    );
    assert_eq!(total, minted, "no USTRY created or destroyed");
    let st = w.s().state();
    assert!(w.bal(&w.series) >= st.receipts + st.backing);
}
