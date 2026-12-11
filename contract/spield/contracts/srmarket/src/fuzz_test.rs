#![cfg(test)]
//! # srmarket property and fuzz suite (closes SOW 1 #2 for the live Blend market)
//!
//! `srmarket` is the PT/SR AMM live on mainnet in Blend Series 3 and 4. Its curve is a close
//! variant of the retired v1 curve (which has its own fuzz suite in `market/src/curve_test.rs`), but
//! it adds three things that suite never touched: a time-scaled fee, a re-derived anchor that moves
//! with every trade, and SR (not USDC) on the quote side. This file fuzzes all of it.
//!
//! ## Two layers
//! 1. **Pure curve properties.** `curve.rs` called directly with random pools, parameters and trades
//!    (fast, so tens of thousands of cases). Every case mixes in the exact mainnet settings: scalar
//!    root 160 and 40, fee root 0.25% and 0.10% a year, 20% treasury share, 30 and 60 day terms,
//!    and a 2 to 6 USDC pool like the live ones.
//! 2. **Stateful full-stack fuzz.** The real Blend v2 WASM, strategy, SR, yield and this market.
//!    Random sequences of every user action, admin pauses and time jumps (with and without an SR
//!    rate sync), with the pool's accounting checked after every single step.
//!
//! ## Reproducing a failure
//! Every random choice comes from a seeded generator, and every failure prints its seed. Run more
//! cases with `SRMARKET_FUZZ_SCALE=10 cargo test -p spield-srmarket --release fuzz -- --nocapture`.

extern crate std;

use std::collections::BTreeMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::{format, println, string::String as Str, vec, vec::Vec as V};

use crate::curve::{self, Params};
use crate::test::{setup_with_scalar_in, World, USDC};
use crate::{MAX_LN_FEE_ROOT, MAX_TREASURY_FEE_SHARE_BPS, MINIMUM_LIQUIDITY};
use soroban_sdk::{
    testutils::{EnvTestConfig, Ledger as _},
    vec as svec,
    xdr::ScErrorType,
    Address, Env,
};
use spield_shared::{
    amm_math::{exp_fixed, fdiv, fmul},
    math::mul_div_floor,
    Error, SCALAR_12 as S,
};

const NOW: u64 = 1_700_000_000;
const DAY: u64 = 86_400;

// Contract error codes this market is allowed to fail with (`spield_shared::Error`).
const E_PAUSED: u32 = 4;
const E_INVALID: u32 = 5;
const E_OVERFLOW: u32 = 6;
const E_NO_LIQ: u32 = 80;
const E_SLIPPAGE: u32 = 81;
const E_IMBALANCED: u32 = 84;
const E_EXPIRED: u32 = 101;
const E_DUST: u32 = 106;

/// Multiplier for every case count. 1 = the normal CI run.
fn scale() -> u64 {
    std::env::var("SRMARKET_FUZZ_SCALE")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1)
        .max(1)
}

/// A fresh host with no budget limit. Fresh per batch so host objects do not pile up.
fn unbudgeted() -> Env {
    let env = Env::default();
    env.cost_estimate().budget().reset_unlimited();
    env
}

// =================================================================================================
// Deterministic random numbers (splitmix64), so every failure replays from its seed.
// =================================================================================================

struct Rng(u64);
impl Rng {
    fn new(seed: u64) -> Self {
        Rng(seed ^ 0x9E37_79B9_7F4A_7C15)
    }
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: u64) -> u64 {
        if n == 0 {
            0
        } else {
            self.next() % n
        }
    }
    /// Uniform in [lo, hi].
    fn range(&mut self, lo: i128, hi: i128) -> i128 {
        if hi <= lo {
            return lo;
        }
        lo + (self.next() as u128 % ((hi - lo) as u128 + 1)) as i128
    }
    fn unit(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1u64 << 53) as f64
    }
    /// Log-uniform in [lo, hi]: every order of magnitude is equally likely.
    fn log_range(&mut self, lo: i128, hi: i128) -> i128 {
        let lo = lo.max(1);
        if hi <= lo {
            return lo;
        }
        let (l, h) = ((lo as f64).ln(), (hi as f64).ln());
        let x = (l + (h - l) * self.unit()).exp() as i128;
        x.clamp(lo, hi)
    }
    fn pct(&mut self, p: u64) -> bool {
        self.below(100) < p
    }
    /// A fraction of `x`, log-uniform from one unit up to `x * max_pct / 100`.
    fn part(&mut self, x: i128, max_pct: i128) -> i128 {
        if x <= 1 {
            return x.max(0);
        }
        self.log_range(1, (x / 100 * max_pct).max(1))
    }
}

// =================================================================================================
// Reporting: every property counts its checks and keeps a few failing examples with seeds.
// =================================================================================================

struct Report {
    name: &'static str,
    checks: u64,
    skipped: u64,
    fails: u64,
    examples: V<Str>,
    notes: V<Str>,
}
impl Report {
    fn new(name: &'static str) -> Self {
        Report { name, checks: 0, skipped: 0, fails: 0, examples: V::new(), notes: V::new() }
    }
    fn check(&mut self, ok: bool, msg: impl FnOnce() -> Str) {
        self.checks += 1;
        if !ok {
            self.fails += 1;
            if self.examples.len() < 8 {
                self.examples.push(msg());
            }
        }
    }
    fn skip(&mut self) {
        self.skipped += 1;
    }
    fn note(&mut self, n: Str) {
        self.notes.push(n);
    }
    fn done(self) {
        println!(
            "[srmarket fuzz] {:<52} checks {:>9}  skipped {:>7}  failures {}",
            self.name, self.checks, self.skipped, self.fails
        );
        for n in &self.notes {
            println!("    note: {n}");
        }
        for e in &self.examples {
            println!("    FAIL: {e}");
        }
        assert_eq!(self.fails, 0, "{}: {} failing checks (examples above)", self.name, self.fails);
    }
}

// =================================================================================================
// A pure model of the market's state machine, built from the SAME curve functions and the SAME
// reserve bookkeeping as `lib.rs`. Used by the pure properties; the stateful fuzz then checks that
// the real contract agrees with its own quotes.
// =================================================================================================

#[derive(Clone, Copy, Debug)]
struct Mkt {
    pt: i128,
    sr: i128,
    index: i128,
    root: i128,
    fee_root: i128,
    ln_rate: i128,
    expiry: u64,
    now: u64,
    share_bps: i128,
}

impl Mkt {
    fn params(&self, env: &Env) -> Result<Params, Error> {
        curve::try_params(
            env, self.pt, self.sr, self.index, self.root, self.fee_root, self.ln_rate, self.expiry,
            self.now,
        )
    }
    fn s2a(&self, env: &Env, sr: i128) -> i128 {
        mul_div_floor(env, sr, self.index, S).unwrap_or(0)
    }
    fn a2s(&self, env: &Env, a: i128) -> i128 {
        mul_div_floor(env, a, S, self.index).unwrap_or(0)
    }
    fn a2s_ceil(&self, env: &Env, a: i128) -> i128 {
        let f = self.a2s(env, a);
        if self.s2a(env, f) < a {
            f + 1
        } else {
            f
        }
    }
    fn cut(&self, env: &Env, fee_sr: i128) -> i128 {
        if fee_sr <= 0 {
            0
        } else {
            mul_div_floor(env, fee_sr, self.share_bps, 10_000).unwrap_or(0)
        }
    }
    /// `sync_implied_rate`: anchor on the PRE-trade params, price the POST-trade proportion.
    fn sync(&mut self, env: &Env, pre: &Params) {
        let asset = self.s2a(env, self.sr);
        if let Some(r) = curve::try_new_ln_implied_rate(env, self.pt, asset, pre) {
            self.ln_rate = r;
        }
    }
    fn spot(&self, env: &Env) -> Result<i128, Error> {
        let p = self.params(env)?;
        curve::try_spot_price(env, self.pt, &p)
    }
    /// `swap_exact_pt_for_sr`. Returns SR paid to the trader.
    fn sell_pt(&mut self, env: &Env, pt_in: i128) -> Result<i128, Error> {
        let p = self.params(env)?;
        let t = curve::try_sell_pt(env, pt_in, self.pt, &p)?;
        let sr_out = self.a2s(env, t.asset_amount);
        let tr = self.cut(env, self.a2s(env, t.fee_asset));
        let new_sr = self.sr - sr_out - tr;
        if new_sr < 0 {
            return Err(Error::InsufficientLiquidity);
        }
        self.pt += pt_in;
        self.sr = new_sr;
        self.sync(env, &p);
        Ok(sr_out)
    }
    /// `swap_exact_sr_for_pt`. Returns PT paid to the trader.
    fn buy_pt(&mut self, env: &Env, sr_in: i128) -> Result<i128, Error> {
        let p = self.params(env)?;
        let asset_in = self.s2a(env, sr_in);
        let t = curve::try_buy_pt_exact_in(env, asset_in, self.pt, &p)?;
        let tr = self.cut(env, self.a2s(env, t.fee_asset));
        self.pt -= t.pt_amount;
        self.sr = self.sr + sr_in - tr;
        self.sync(env, &p);
        Ok(t.pt_amount)
    }
    /// `buy_yt_exact_out`. Returns SR the trader pays.
    fn buy_yt(&mut self, env: &Env, yt_out: i128) -> Result<i128, Error> {
        if yt_out <= 0 {
            return Err(Error::InvalidAmount);
        }
        let p = self.params(env)?;
        let t = curve::try_sell_pt(env, yt_out, self.pt, &p)?;
        if t.asset_amount >= yt_out {
            return Err(Error::InsufficientLiquidity);
        }
        let total_sr = self.a2s_ceil(env, yt_out);
        let pool_sr = self.a2s(env, t.asset_amount);
        if pool_sr >= total_sr {
            return Err(Error::InsufficientLiquidity);
        }
        let user_sr = total_sr - pool_sr;
        let tr = self.cut(env, self.a2s(env, t.fee_asset));
        if self.sr < pool_sr + tr {
            return Err(Error::InsufficientLiquidity);
        }
        let py = self.s2a(env, total_sr); // yield::mint_py
        if py < yt_out {
            return Err(Error::DustAmount);
        }
        self.pt += py;
        self.sr -= pool_sr + tr;
        self.sync(env, &p);
        Ok(user_sr)
    }
    /// `sell_yt_exact_in`. Returns SR paid to the trader.
    fn sell_yt(&mut self, env: &Env, yt_in: i128) -> Result<i128, Error> {
        if yt_in <= 0 {
            return Err(Error::InvalidAmount);
        }
        let p = self.params(env)?;
        if yt_in > self.pt {
            return Err(Error::InsufficientLiquidity);
        }
        let t = curve::try_buy_pt_exact_out(env, yt_in, self.pt, &p)?;
        if t.asset_amount >= yt_in {
            return Err(Error::InsufficientLiquidity);
        }
        let retained = self.a2s_ceil(env, t.asset_amount);
        let released = self.a2s(env, yt_in);
        if retained >= released {
            return Err(Error::InsufficientLiquidity);
        }
        let user = released - retained;
        let tr = self.cut(env, self.a2s(env, t.fee_asset));
        let got = self.a2s(env, yt_in); // yield::redeem_py
        if got < user {
            return Err(Error::WithdrawShortfall);
        }
        self.pt -= yt_in;
        self.sr += got - user - tr;
        self.sync(env, &p);
        Ok(user)
    }
}

/// A random market. A quarter of all cases use the mainnet pool size (2 to 6 USDC), and the
/// parameters are biased toward the exact mainnet values.
fn gen_mkt(env: &Env, r: &mut Rng) -> Mkt {
    let secs: u64 = match r.below(5) {
        0 => r.range(600, DAY as i128) as u64,
        1 => r.range(DAY as i128, 30 * DAY as i128) as u64,
        2 => [30 * DAY, 60 * DAY][r.below(2) as usize],
        3 => r.range(30 * DAY as i128, 180 * DAY as i128) as u64,
        _ => r.range(180 * DAY as i128, 730 * DAY as i128) as u64,
    };
    let root = match r.below(4) {
        0 => 160 * S,
        1 => 40 * S,
        _ => r.range(5 * S, 500 * S),
    };
    let fee_root = match r.below(5) {
        0 => 25 * S / 10_000,
        1 => S / 1_000,
        2 => 0,
        3 => MAX_LN_FEE_ROOT,
        _ => r.range(0, MAX_LN_FEE_ROOT),
    };
    let apy = match r.below(4) {
        0 => 3 * S / 100,
        1 => r.range(0, 2 * S / 100),
        2 => r.range(2 * S / 100, 15 * S / 100),
        _ => r.range(15 * S / 100, 60 * S / 100),
    };
    let ln_rate = curve::try_ln_rate_from_apy(env, apy).unwrap();
    let index = if r.pct(30) { S } else { r.range(S, 3 * S / 2) };
    let total = if r.pct(25) {
        r.range(20_000_000, 60_000_000)
    } else {
        r.log_range(100_000, 1_000_000_000_000_000)
    };
    let prop = r.range(200, 9_800);
    let pt = (total * prop / 10_000).max(1);
    let asset = (total - pt).max(1);
    let sr = mul_div_floor(env, asset, S, index).unwrap().max(1);
    let share_bps = match r.below(3) {
        0 => 2_000,
        1 => 0,
        _ => r.range(0, MAX_TREASURY_FEE_SHARE_BPS as i128),
    };
    Mkt { pt, sr, index, root, fee_root, ln_rate, expiry: NOW + secs, now: NOW, share_bps }
}

/// Runs `n` cases, each with its own seed and a fresh host every 100 cases.
fn for_cases(n: u64, base_seed: u64, mut f: impl FnMut(&Env, u64, &mut Rng)) {
    let mut seeds = Rng::new(base_seed);
    let mut done = 0;
    while done < n {
        let env = unbudgeted();
        for _ in 0..100.min(n - done) {
            let seed = seeds.next();
            let mut r = Rng::new(seed);
            f(&env, seed, &mut r);
            done += 1;
        }
    }
}

fn rel(a: i128, b: i128) -> f64 {
    let d = (a - b).abs() as f64;
    let m = a.abs().max(b.abs()).max(1) as f64;
    d / m
}

// =================================================================================================
// LAYER 1: pure curve properties
// =================================================================================================

/// P1. No input the contract can pass makes the curve panic. Quote views map every `Err` to 0, so a
/// panic (an overflow, say) would turn "no quote" into a reverted view, and a clean error in a swap
/// into a host trap.
///
/// **What "can pass" means.** Trade amounts come straight from the caller, so they range over every
/// `i128`, including negative and `i128::MAX`. Reserves are token balances (non-negative). The index
/// comes from the yield contract (positive). The stored rate is only ever written by
/// `try_ln_rate_from_apy` or `try_new_ln_implied_rate` (non-negative). The admin sets the scalar
/// root (any positive `i128`) and the fee root (bounded by `MAX_LN_FEE_ROOT`). Expiry is any `u64`.
///
/// Values outside that domain (a negative reserve, a negative stored rate, a proportion that
/// `try_proportion` would never return) are also thrown at the curve. A panic there is reported
/// as a note, not a failure, because no transaction can produce those inputs.
#[test]
fn fuzz_p1_curve_never_panics_on_any_input() {
    let mut rep = Report::new("P1 curve: no panic on any reachable input");
    let wild = [
        0i128, -1, 1, 2, 999, S - 1, S, S + 1, i128::MAX, i128::MIN, i128::MAX / 2, -(i128::MAX / 2),
        1_000_000_000_000_000_000_000_000_000_000,
    ];
    let big = [S - 1, S, S + 1, i128::MAX, i128::MAX / 2, 1_000_000_000_000_000_000_000_000_000_000];
    // Silence the panic messages from this test only; other tests keep the normal hook.
    let prev = std::sync::Arc::new(std::panic::take_hook());
    {
        let prev = prev.clone();
        std::panic::set_hook(std::boxed::Box::new(move |info| {
            let quiet = std::thread::current().name().map_or(false, |n| n.contains("fuzz_p1"));
            if !quiet {
                prev(info);
            }
        }));
    }
    let mut unreachable: BTreeMap<&'static str, u64> = BTreeMap::new();
    let n = 6_000 * scale();
    let mut seeds = Rng::new(0x5EED_0001);
    let mut done = 0;
    while done < n {
        let mut env = unbudgeted();
        for _ in 0..100 {
            let seed = seeds.next();
            let mut r = Rng::new(seed);
            let mut m = gen_mkt(&env, &mut r);
            let mut reachable = true;
            let pick = |r: &mut Rng, set: &[i128]| set[r.below(set.len() as u64) as usize];
            // Reachable extremes.
            if r.pct(15) { m.pt = pick(&mut r, &big); }
            if r.pct(15) { m.sr = pick(&mut r, &big); }
            if r.pct(10) { m.index = pick(&mut r, &[1, S, 2 * S, 100 * S]); }
            if r.pct(10) { m.root = pick(&mut r, &[1, S, i128::MAX / 2, i128::MAX]); }
            if r.pct(10) { m.fee_root = pick(&mut r, &[0, 1, MAX_LN_FEE_ROOT]); }
            if r.pct(10) { m.ln_rate = pick(&mut r, &[0, 1, 10 * S, 40 * S]); }
            if r.pct(10) { m.expiry = [0, NOW, NOW + 1, u64::MAX][r.below(4) as usize]; }
            // Unreachable corruption, in a fifth of cases.
            if r.pct(20) {
                reachable = false;
                match r.below(4) {
                    0 => m.pt = pick(&mut r, &wild),
                    1 => m.sr = pick(&mut r, &wild),
                    2 => m.index = pick(&mut r, &wild),
                    _ => m.ln_rate = pick(&mut r, &wild),
                }
                if m.pt >= 0 && m.sr >= 0 && m.index > 0 && m.ln_rate >= 0 {
                    reachable = true;
                }
            }
            let amt = if r.pct(40) { pick(&mut r, &wild) } else { r.log_range(1, 1_000_000_000_000_000_000) };
            let amt2 = pick(&mut r, &wild);
            let mut calls: V<(&'static str, bool, std::boxed::Box<dyn Fn(&Env) + '_>)> = V::new();
            calls.push(("years_to_expiry", true, std::boxed::Box::new(move |_| { let _ = curve::years_to_expiry(m.expiry, m.now); })));
            calls.push(("try_proportion", true, std::boxed::Box::new(move |e| { let _ = curve::try_proportion(e, m.pt, m.sr); })));
            calls.push(("try_implied_apy", true, std::boxed::Box::new(move |e| { let _ = curve::try_implied_apy(e, amt); })));
            calls.push(("try_ln_rate_from_apy", true, std::boxed::Box::new(move |e| { let _ = curve::try_ln_rate_from_apy(e, amt); })));
            calls.push(("try_params", true, std::boxed::Box::new(move |e| { let _ = m.params(e); })));
            let ok_params = catch_unwind(AssertUnwindSafe(|| m.params(&env))).ok().and_then(|r| r.ok());
            if let Some(p) = ok_params {
                let p2 = p.clone();
                let p3 = p.clone();
                let p4 = p.clone();
                let p5 = p.clone();
                let p6 = p.clone();
                calls.push(("try_spot_price", true, std::boxed::Box::new(move |e| { let _ = curve::try_spot_price(e, m.pt, &p); })));
                // `try_price_at` only ever receives a proportion from `try_proportion` (in band).
                let in_band = amt2 >= S / 200 && amt2 <= S - S / 200;
                calls.push(("try_price_at", in_band, std::boxed::Box::new(move |e| { let _ = curve::try_price_at(e, amt2, &p2); })));
                calls.push(("try_sell_pt", true, std::boxed::Box::new(move |e| { let _ = curve::try_sell_pt(e, amt, m.pt, &p3); })));
                calls.push(("try_buy_pt_exact_in", true, std::boxed::Box::new(move |e| { let _ = curve::try_buy_pt_exact_in(e, amt, m.pt, &p4); })));
                calls.push(("try_buy_pt_exact_out", true, std::boxed::Box::new(move |e| { let _ = curve::try_buy_pt_exact_out(e, amt, m.pt, &p5); })));
                // Called with post-trade reserves, which are non-negative balances.
                let res_ok = amt >= 0 && amt2 >= 0;
                calls.push(("try_new_ln_implied_rate", res_ok, std::boxed::Box::new(move |e| { let _ = curve::try_new_ln_implied_rate(e, amt, amt2, &p6); })));
            }
            for (name, call_reachable, f) in calls.iter() {
                let res = catch_unwind(AssertUnwindSafe(|| f(&env)));
                if res.is_err() {
                    if reachable && *call_reachable {
                        rep.check(false, || format!("{name} panicked, seed {seed:#x}: {m:?} amt {amt} amt2 {amt2}"));
                    } else {
                        *unreachable.entry(name).or_insert(0) += 1;
                    }
                    env = unbudgeted();
                } else {
                    rep.checks += 1;
                }
            }
            done += 1;
        }
    }
    let _ = std::panic::take_hook();
    std::panic::set_hook(std::boxed::Box::new(move |info| prev(info)));
    if unreachable.is_empty() {
        rep.note("no panics on unreachable inputs either".into());
    } else {
        let list: V<Str> = unreachable.iter().map(|(k, v)| format!("{k} x{v}")).collect();
        rep.note(format!("panics only on inputs no transaction can produce: {}", list.join(", ")));
    }
    rep.done();
}

/// P2. The anchor identity the whole design rests on: at the pool's own proportion the spot price
/// equals `exp(-rate * years)`, the price is never above par for a non-negative rate, and reading
/// the rate back from that price returns the stored rate (so an untraded pool never drifts).
#[test]
fn fuzz_p2_anchor_identity_and_rate_readback() {
    let mut rep = Report::new("P2 spot == exp(-rate*t); rate reads back");
    let mut worst_readback = 0f64;
    for_cases(8_000 * scale(), 0x5EED_0002, |env, seed, r| {
        let m = gen_mkt(env, r);
        let p = match m.params(env) {
            Ok(p) => p,
            Err(_) => return rep.skip(),
        };
        let spot = match curve::try_spot_price(env, m.pt, &p) {
            Ok(s) => s,
            Err(e) => {
                return rep.check(false, || format!("seed {seed:#x}: no spot price at the pool's own proportion ({e:?}) {m:?}"));
            }
        };
        let target = exp_fixed(env, -fmul(env, m.ln_rate, p.years).unwrap()).unwrap();
        rep.check((spot - target).abs() <= 4, || {
            format!("seed {seed:#x}: spot {spot} != target {target} {m:?}")
        });
        rep.check(spot <= S + 4, || format!("seed {seed:#x}: spot {spot} above par {m:?}"));
        rep.check(p.fee_rate >= S, || format!("seed {seed:#x}: fee_rate {} < 1", p.fee_rate));
        if let Some(back) = curve::try_new_ln_implied_rate(env, m.pt, p.asset_reserve, &p) {
            // `ln_fixed` is accurate to about 1e-9 in absolute terms (its documented bound), and the
            // rate is `-ln(price) / years`, so the read-back can be off by about 1e-9 / years.
            // That only matters in the last day or so, as a display jitter in the shown APY.
            let allowed = 4_000 * S / p.years.max(1) + m.ln_rate / 1_000_000 + 2;
            let e = rel(back, m.ln_rate);
            if m.ln_rate > S / 100_000 {
                worst_readback = worst_readback.max(e);
                rep.check((back - m.ln_rate).abs() <= allowed, || {
                    format!("seed {seed:#x}: rate read back {back} vs stored {} ({e:e}, allowed {allowed}) {m:?}", m.ln_rate)
                });
            }
        }
    });
    rep.note(format!("worst relative rate read-back error {worst_readback:.2e} (all inside the ln precision bound; largest in the last day before expiry)"));
    rep.done();
}

/// P3. More PT in the pool always means cheaper PT, at every pair of proportions.
#[test]
fn fuzz_p3_price_falls_as_pt_share_rises() {
    let mut rep = Report::new("P3 price monotonic in proportion");
    for_cases(8_000 * scale(), 0x5EED_0003, |env, seed, r| {
        let m = gen_mkt(env, r);
        let p = match m.params(env) {
            Ok(p) => p,
            Err(_) => return rep.skip(),
        };
        let lo = S / 200 + 1;
        let hi = S - S / 200 - 1;
        let a = r.range(lo, hi);
        let b = r.range(lo, hi);
        let (q1, q2) = if a <= b { (a, b) } else { (b, a) };
        match (curve::try_price_at(env, q1, &p), curve::try_price_at(env, q2, &p)) {
            (Ok(p1), Ok(p2)) => rep.check(p1 >= p2, || {
                format!("seed {seed:#x}: price({q1})={p1} < price({q2})={p2}")
            }),
            // Pricing can fail (price <= 0) only at the PT-heavy end, never at the lighter one.
            (Err(_), Ok(p2)) => rep.check(false, || {
                format!("seed {seed:#x}: no price at {q1} but {p2} at heavier {q2}")
            }),
            _ => rep.skip(),
        }
    });
    rep.done();
}

/// Where the 3-pass fixed-point solver lands, as a share of the trade: the gap between what the
/// trade moved and what the post-trade marginal price says it should move.
#[derive(Default)]
struct Residuals {
    /// Buckets by trade size, as a share of the reserve it draws on: <1%, 1-10%, 10-50%, >50%.
    /// `hi` is the largest error in the trader's favour, `lo` the largest against the trader.
    hi: [f64; 4],
    lo: [f64; 4],
    count: [u64; 4],
}
impl Residuals {
    fn bucket(frac: f64) -> usize {
        if frac < 0.01 {
            0
        } else if frac < 0.10 {
            1
        } else if frac < 0.50 {
            2
        } else {
            3
        }
    }
    /// `signed` > 0 means the solver erred in the trader's favour.
    fn add(&mut self, frac: f64, signed: f64) {
        let b = Self::bucket(frac);
        self.hi[b] = self.hi[b].max(signed);
        self.lo[b] = self.lo[b].min(signed);
        self.count[b] += 1;
    }
    fn line(&self) -> Str {
        let names = ["<1%", "1-10%", "10-50%", ">50%"];
        let parts: V<Str> = (0..4)
            .map(|b| format!("{} for trader {:+.2e} / against {:+.2e} (n={})", names[b], self.hi[b], self.lo[b], self.count[b]))
            .collect();
        format!("solver error beyond rounding, by trade size: {}", parts.join("; "))
    }
}

/// Solver tolerance by trade-size bucket, used where the solver must be accurate (P6's agreement
/// between the two buy paths).
const RESIDUAL_LIMIT: [f64; 4] = [1e-5, 1e-3, 1e-2, 5e-2];

/// **The 3-pass solver is not exact, and that is measured, not hidden.** `try_sell_pt` and
/// `try_buy_pt_exact_in` price a trade at the post-trade proportion with a fixed three-pass
/// fixed-point iteration. The iteration oscillates around the answer and stops on the side that
/// favours the trader. Near a 50/50 pool and for trades under 1% of a reserve the miss is about
/// 1e-6; for trades of 10% to 100%+ of a reserve, lopsided pools (PT under ~15% or over ~85%) and
/// flat curves it reached 8.5% in the 10x run (2026-12-11).
///
/// Safety does not rest on the solver being exact, and each safety property is checked hard:
/// * the trader never gets a better price than the pre-trade spot (P4, P5);
/// * more input never gives less output (P4, P5);
/// * the solver never errs **against** the trader beyond rounding (here);
/// * no sequence of trades, including one big mispriced trade unwound in up to 100 accurately
///   priced slices, gains anything when a fee is set (P7, P12, P13).
///
/// So for the trader's-favour side the residual is reported per size bucket, and fails only past
/// `RESIDUAL_BLOWUP`, a guard against the iteration diverging.
const RESIDUAL_BLOWUP: f64 = 0.15;

/// The solver's miss is acceptable: never against the trader beyond 3 base units of rounding (plus
/// the bucket's relative limit), and in the trader's favour by no more than `RESIDUAL_BLOWUP`.
/// `for_trader` is the signed size of the miss in the trader's favour.
fn residual_ok(actual: i128, ideal: i128, bucket: usize, for_trader: bool) -> bool {
    let gap = (actual - ideal).abs() as f64;
    if for_trader {
        gap <= RESIDUAL_BLOWUP * ideal as f64 + 3.0
    } else {
        gap <= RESIDUAL_LIMIT[bucket] * ideal as f64 + 3.0
    }
}

/// P4. Selling PT: the trader gets something, never more than the spot value, never more than
/// the pool holds; a bigger sale never pays less in total, and never pays more per PT; the fee is
/// exactly the time-scaled share; the solver converges.
#[test]
fn fuzz_p4_sell_pt_is_bounded_monotonic_and_converged() {
    let mut rep = Report::new("P4 sell PT bounds, monotonicity, convergence");
    let mut res = Residuals::default();
    for_cases(8_000 * scale(), 0x5EED_0004, |env, seed, r| {
        let m = gen_mkt(env, r);
        let p = match m.params(env) {
            Ok(p) => p,
            Err(_) => return rep.skip(),
        };
        let spot = curve::try_spot_price(env, m.pt, &p).unwrap();
        let x = r.part(m.pt, 150);
        let t = match curve::try_sell_pt(env, x, m.pt, &p) {
            Ok(t) => t,
            Err(_) => return rep.skip(),
        };
        let ctx = || format!("seed {seed:#x} x {x} {m:?}");
        rep.check(t.asset_amount > 0 && t.fee_asset >= 0 && t.pt_amount == x, || format!("bad trade fields, {}", ctx()));
        rep.check(t.asset_amount < p.asset_reserve, || format!("pays out >= the reserve, {}", ctx()));
        rep.check(t.asset_amount <= fmul(env, x, spot).unwrap(), || {
            format!("sold above spot: got {} for {x} PT at spot {spot}, {}", t.asset_amount, ctx())
        });
        let pre = t.asset_amount + t.fee_asset;
        // fee == pre - pre/fee_rate, up to the floor in the division.
        let fee_ideal = pre - fdiv(env, pre, p.fee_rate).unwrap();
        rep.check((t.fee_asset - fee_ideal).abs() <= 1, || format!("fee {} vs {fee_ideal}, {}", t.fee_asset, ctx()));
        // Convergence: `pre` should equal x * price(post-trade proportion).
        if let Ok(q) = curve::try_proportion(env, m.pt + x, p.asset_reserve - pre) {
            if let Ok(px) = curve::try_price_at(env, q, &p) {
                let ideal = fmul(env, x, px).unwrap();
                if ideal > 1_000 {
                    let e = rel(pre, ideal);
                    let frac = x as f64 / m.pt as f64;
                    if (pre - ideal).abs() > 3 { res.add(frac, if pre > ideal { e } else { -e }); }
                    rep.check(residual_ok(pre, ideal, Residuals::bucket(frac), pre > ideal), || {
                        format!("solver residual {e:.2e} at {:.1}% of the PT reserve, {}", frac * 100.0, ctx())
                    });
                }
            }
        }
        // Monotonic in size: more PT never pays less in total...
        let x2 = x + r.part(x, 100);
        if let Ok(t2) = curve::try_sell_pt(env, x2, m.pt, &p) {
            rep.check(t2.asset_amount >= t.asset_amount, || {
                format!("selling {x2} pays {} < selling {x} pays {}, {}", t2.asset_amount, t.asset_amount, ctx())
            });
            // ...and never pays more per PT (the second slice prices worse).
            rep.check(
                (t2.asset_amount as f64) / (x2 as f64) <= (t.asset_amount as f64) / (x as f64) * (1.0 + 1e-7) + 2.0 / x as f64,
                || format!("bigger sale got a better average price, {}", ctx()),
            );
        }
    });
    rep.note(res.line());
    rep.done();
}

/// P5. Buying PT with an exact input: same family of properties, mirrored.
#[test]
fn fuzz_p5_buy_pt_exact_in_is_bounded_monotonic_and_converged() {
    let mut rep = Report::new("P5 buy PT (exact in) bounds, monotonicity, convergence");
    let mut res = Residuals::default();
    let mut huge_inversions = 0u64;
    for_cases(8_000 * scale(), 0x5EED_0005, |env, seed, r| {
        let m = gen_mkt(env, r);
        let p = match m.params(env) {
            Ok(p) => p,
            Err(_) => return rep.skip(),
        };
        let spot = curve::try_spot_price(env, m.pt, &p).unwrap();
        let a = r.part(p.asset_reserve, 150);
        let t = match curve::try_buy_pt_exact_in(env, a, m.pt, &p) {
            Ok(t) => t,
            Err(_) => return rep.skip(),
        };
        let ctx = || format!("seed {seed:#x} a {a} {m:?}");
        rep.check(t.pt_amount > 0 && t.pt_amount < m.pt && t.fee_asset >= 0, || format!("bad trade fields, {}", ctx()));
        let net = a - t.fee_asset;
        // Bought at or above spot: pt_out <= net / spot.
        rep.check(t.pt_amount <= fdiv(env, net, spot).unwrap(), || {
            format!("bought below spot: {} PT for {net} at spot {spot}, {}", t.pt_amount, ctx())
        });
        let fee_ideal = a - fdiv(env, a, p.fee_rate).unwrap();
        rep.check(t.fee_asset == fee_ideal, || format!("fee {} vs {fee_ideal}, {}", t.fee_asset, ctx()));
        if let Ok(q) = curve::try_proportion(env, m.pt - t.pt_amount, p.asset_reserve + net) {
            if let Ok(px) = curve::try_price_at(env, q, &p) {
                let ideal = fmul(env, t.pt_amount, px).unwrap();
                if ideal > 1_000 {
                    let e = rel(net, ideal);
                    let frac = net as f64 / p.asset_reserve as f64;
                    if (net - ideal).abs() > 3 { res.add(frac, if net < ideal { e } else { -e }); }
                    rep.check(residual_ok(net, ideal, Residuals::bucket(frac), net < ideal), || {
                        format!("solver residual {e:.2e} at {:.1}% of the asset reserve, {}", frac * 100.0, ctx())
                    });
                }
            }
        }
        let a2 = a + r.part(a, 100);
        if let Ok(t2) = curve::try_buy_pt_exact_in(env, a2, m.pt, &p) {
            rep.check(t2.pt_amount >= t.pt_amount, || {
                format!("paying {a2} buys {} < paying {a} buys {}, {}", t2.pt_amount, t.pt_amount, ctx())
            });
            // The small trade's fee rounds up and its output rounds down, one unit each.
            let worse_or_equal =
                (t2.pt_amount as f64) / (a2 as f64) <= (t.pt_amount as f64) / (a as f64) * (1.0 + 1e-7) + 3.0 / a as f64;
            if a2 * 2 <= p.asset_reserve {
                rep.check(worse_or_equal, || format!("bigger buy got a better average price, {}", ctx()));
            } else if !worse_or_equal {
                // Past half a reserve the solver's miss (see `RESIDUAL_BLOWUP`) grows faster than
                // the curve's slippage, so a bigger buy can average slightly better. Reported.
                huge_inversions += 1;
            }
        }
    });
    rep.note(res.line());
    rep.note(format!("average-price check is strict up to 50% of the reserve; above it, {huge_inversions} bigger buys averaged better (solver miss, not a profit: P13)"));
    rep.done();
}

/// P6. Buying an exact amount of PT (the leg a YT sale runs on): it costs at least the spot value,
/// at least what selling the same PT would pay (no free spread), and it agrees with the exact-in
/// solver: the money it charges buys back about the same PT through the other path.
#[test]
fn fuzz_p6_buy_pt_exact_out_agrees_with_exact_in() {
    let mut rep = Report::new("P6 buy PT (exact out) vs sell and exact-in");
    let mut worst_gap = [0f64; 4];
    for_cases(8_000 * scale(), 0x5EED_0006, |env, seed, r| {
        let m = gen_mkt(env, r);
        let p = match m.params(env) {
            Ok(p) => p,
            Err(_) => return rep.skip(),
        };
        let spot = curve::try_spot_price(env, m.pt, &p).unwrap();
        let n = r.part(m.pt, 95);
        let t = match curve::try_buy_pt_exact_out(env, n, m.pt, &p) {
            Ok(t) => t,
            Err(_) => return rep.skip(),
        };
        let ctx = || format!("seed {seed:#x} n {n} {m:?}");
        // The fee is charged on this path too: fee == cost - cost / fee_rate, up to rounding.
        let fee_ideal = t.asset_amount - fdiv(env, t.asset_amount, p.fee_rate).unwrap();
        rep.check((t.fee_asset - fee_ideal).abs() <= 2, || format!("exact-out fee {} vs {fee_ideal}, {}", t.fee_asset, ctx()));
        rep.check(t.asset_amount >= fmul(env, n, spot).unwrap(), || {
            format!("{n} PT bought for {} below spot value, {}", t.asset_amount, ctx())
        });
        if let Ok(s) = curve::try_sell_pt(env, n, m.pt, &p) {
            rep.check(t.asset_amount >= s.asset_amount, || {
                format!("buying {n} costs {} < selling {n} pays {}, {}", t.asset_amount, s.asset_amount, ctx())
            });
        }
        // Cross-solver agreement. If exact-in buys MORE than n for the same money, the exact-out
        // path overcharges (YT sellers lose); if LESS, it undercharges (a cheap route to PT).
        if let Ok(back) = curve::try_buy_pt_exact_in(env, t.asset_amount, m.pt, &p) {
            if n > 1_000 {
                let gap = (back.pt_amount - n) as f64 / n as f64;
                let frac = n as f64 / m.pt as f64;
                let b = Residuals::bucket(frac);
                if (back.pt_amount - n).abs() > 3 && gap.abs() > worst_gap[b].abs() {
                    worst_gap[b] = gap;
                }
                // Two solvers, each within its residual bound, can disagree by twice that.
                let ok = ((back.pt_amount - n).abs() as f64) <= 2.0 * RESIDUAL_LIMIT[b] * n as f64 + 3.0;
                rep.check(ok, || {
                    format!("exact-out charges {} for {n}; exact-in gives {} for it ({gap:+.2e}), {}", t.asset_amount, back.pt_amount, ctx())
                });
            }
        }
    });
    rep.note(format!(
        "worst exact-in vs exact-out gap beyond rounding (+ = exact-out overcharges): <1% {:+.2e}, 1-10% {:+.2e}, 10-50% {:+.2e}, >50% {:+.2e}",
        worst_gap[0], worst_gap[1], worst_gap[2], worst_gap[3]
    ));
    rep.done();
}

/// What an attacker holds during a no-arbitrage search.
#[derive(Clone, Copy, Debug, Default)]
struct Bag {
    sr: i128,
    pt: i128,
    yt: i128,
}

/// P7. **No sequence of trades extracts value from the pool.** An attacker starts with SR, makes
/// up to 10 random moves in one ledger (buy or sell PT, buy or sell YT, strip SR into PT+YT,
/// recombine PT+YT into SR, with random sizes and slicing), then closes everything back to SR.
/// They must never end with more SR than they started with.
///
/// This is the property most at risk in this design: the anchor is re-derived after every trade,
/// so prices are path dependent (ECO-01 measured that slicing a buy gets more PT). A path-dependent
/// curve with a small fee (0.25%/yr is about 0.02% on a 30-day term) is exactly where a cycle could
/// pay. A third of the cases set the fee to zero, the worst case.
#[test]
fn fuzz_p7_no_trade_sequence_extracts_value() {
    let mut rep = Report::new("P7 no profitable cycle (no-arbitrage)");
    let mut worst = 0i128;
    let mut worst_rel = 0f64;
    let mut steps = 0u64;
    let (mut zero_fee_cases, mut zero_fee_dust, mut fee_cases) = (0u64, 0u64, 0u64);
    for_cases(4_000 * scale(), 0x5EED_0007, |env, seed, r| {
        let mut m = gen_mkt(env, r);
        if r.pct(33) {
            m.fee_root = 0;
        }
        if m.params(env).is_err() {
            return rep.skip();
        }
        let start = m;
        let budget = r.part(m.sr, 60).max(10);
        let mut b = Bag { sr: budget, ..Default::default() };
        let mut log: V<Str> = V::new();
        for _ in 0..r.range(1, 10) {
            steps += 1;
            let mut trial = m;
            let mut nb = b;
            let ok = match r.below(6) {
                0 if b.sr > 0 => {
                    let s = r.part(b.sr, 100);
                    trial.buy_pt(env, s).map(|o| { nb.sr -= s; nb.pt += o; log.push(format!("buy_pt {s}->{o}")); }).is_ok()
                }
                1 if b.pt > 0 => {
                    let x = r.part(b.pt, 100);
                    trial.sell_pt(env, x).map(|o| { nb.pt -= x; nb.sr += o; log.push(format!("sell_pt {x}->{o}")); }).is_ok()
                }
                2 => {
                    let y = r.part(m.pt, 50);
                    match trial.buy_yt(env, y) {
                        Ok(c) if c <= b.sr => { nb.sr -= c; nb.yt += y; log.push(format!("buy_yt {y} for {c}")); true }
                        _ => false,
                    }
                }
                3 if b.yt > 0 => {
                    let y = r.part(b.yt, 100);
                    trial.sell_yt(env, y).map(|o| { nb.yt -= y; nb.sr += o; log.push(format!("sell_yt {y}->{o}")); }).is_ok()
                }
                4 if b.sr > 0 => {
                    let s = r.part(b.sr, 100);
                    let py = m.s2a(env, s);
                    if py > 0 { nb.sr -= s; nb.pt += py; nb.yt += py; log.push(format!("mint_py {s}->{py}")); true } else { false }
                }
                5 if b.pt.min(b.yt) > 0 => {
                    let q = r.part(b.pt.min(b.yt), 100);
                    let o = m.a2s(env, q);
                    if o > 0 { nb.pt -= q; nb.yt -= q; nb.sr += o; log.push(format!("redeem_py {q}->{o}")); true } else { false }
                }
                _ => false,
            };
            if ok {
                m = trial;
                b = nb;
            }
        }
        // Close out: recombine pairs, then sell what is left through the pool.
        let pairs = b.pt.min(b.yt);
        if pairs > 0 {
            let o = m.a2s(env, pairs);
            b.pt -= pairs;
            b.yt -= pairs;
            b.sr += o;
        }
        if b.pt > 0 {
            match m.clone().sell_pt(env, b.pt) {
                Ok(o) => { let _ = m.sell_pt(env, b.pt); b.sr += o; b.pt = 0; }
                Err(_) => {}
            }
        }
        if b.yt > 0 {
            match m.clone().sell_yt(env, b.yt) {
                Ok(o) => { let _ = m.sell_yt(env, b.yt); b.sr += o; b.yt = 0; }
                Err(_) => {}
            }
        }
        // A leftover that cannot be sold is valued at zero, so only accept dust-sized leftovers.
        if b.pt > 10 || b.yt > 10 {
            return rep.skip();
        }
        let profit = b.sr - budget;
        if profit > worst {
            worst = profit;
            worst_rel = profit as f64 / budget as f64;
        }
        // With any fee (every live market has one) the attacker must not gain a single unit.
        // With the fee set to zero there is nothing to absorb the floors in the fixed-point
        // arithmetic: each trade can round one base unit of SR (0.0000001 USDC) in the attacker's
        // favour (the `asset_pre` floor in `try_buy_pt_exact_out`, see P12). The 1x run saw at most
        // 2; the 10x run found 3 and 4 over 4 to 9 trades. So the bound is one unit per trade, the
        // same as P12; that is counted and reported, and anything above it fails.
        let allowed = if start.fee_root == 0 { log.len() as i128 } else { 0 };
        if start.fee_root == 0 {
            zero_fee_cases += 1;
            if profit > 0 && profit <= allowed { zero_fee_dust += 1; }
        } else {
            fee_cases += 1;
        }
        rep.check(profit <= allowed, || {
            format!("seed {seed:#x}: +{profit} SR on a {budget} SR budget via [{}] from {start:?}", log.join(", "))
        });
    });
    rep.note(format!("{steps} attacker moves; best result {worst:+} SR base units ({worst_rel:+.2e} of budget)"));
    rep.note(format!("with a fee: {fee_cases} sequences, none gained anything. Zero fee: {zero_fee_cases} sequences, {zero_fee_dust} gained base units of rounding (at most one per trade)"));
    rep.done();
}

/// P12. **Large round trips.** P4 and P5 show the 3-pass solver errs in the trader's favour on very
/// large trades (up to about 2% when a trade moves more than half a reserve). This targets exactly
/// that: buy (or sell) 10% to 95% of a reserve in one go, or in 2 to 6 slices, then unwind in one
/// go or in slices, and check the trader never ends ahead. Half the cases use a zero fee, half the
/// live fee roots (0.25% and 0.10% a year).
#[test]
fn fuzz_p12_large_round_trips_never_profit() {
    let mut rep = Report::new("P12 large round trips (10-95% of a reserve)");
    let (mut best, mut best_case) = (i128::MIN, Str::new());
    let mut best_with_fee = i128::MIN;
    let mut ran = 0u64;
    for_cases(4_000 * scale(), 0x5EED_000C, |env, seed, r| {
        let mut m = gen_mkt(env, r);
        m.fee_root = [0, 0, 25 * S / 10_000, S / 1_000][r.below(4) as usize];
        if m.params(env).is_err() {
            return rep.skip();
        }
        let start = m;
        let slices_in = r.range(1, 6);
        let slices_out = r.range(1, 6);
        let buy_first = r.pct(50);
        let mut steps: V<Str> = V::new();
        // Leg 1: a big move, maybe sliced.
        let (mut sr_bal, mut pt_bal) = (0i128, 0i128);
        let budget;
        if buy_first {
            budget = (m.sr as f64 * (0.10 + 0.85 * r.unit())) as i128;
            sr_bal = budget;
            for _ in 0..slices_in {
                let s_in = budget / slices_in;
                match m.buy_pt(env, s_in) {
                    Ok(o) => { sr_bal -= s_in; pt_bal += o; steps.push(format!("buy {s_in}->{o}")); }
                    Err(_) => break,
                }
            }
            // Leg 2: unwind all PT.
            let mut left = pt_bal;
            for i in 0..slices_out {
                let x = if i == slices_out - 1 { left } else { pt_bal / slices_out };
                if x <= 0 { continue; }
                match m.sell_pt(env, x) {
                    Ok(o) => { sr_bal += o; left -= x; steps.push(format!("sell {x}->{o}")); }
                    Err(_) => break,
                }
            }
            if left > 10 { return rep.skip(); }
            let profit = sr_bal - budget;
            ran += 1;
            if profit > best { best = profit; best_case = format!("seed {seed:#x} {}", steps.join(", ")); }
            if start.fee_root > 0 { best_with_fee = best_with_fee.max(profit); }
            // Zero fee: each trade may round by one unit in the trader's favour (see the note).
            let allowed = if start.fee_root == 0 { steps.len() as i128 } else { 0 };
            rep.check(profit <= allowed, || format!("seed {seed:#x}: +{profit} SR via [{}] from {start:?}", steps.join(", ")));
        } else {
            // Sell first: the attacker strips SR into PT+YT (at par) and keeps the YT aside.
            let pt_budget = (m.pt as f64 * (0.10 + 0.85 * r.unit())) as i128;
            pt_bal = pt_budget;
            for _ in 0..slices_in {
                let x = pt_budget / slices_in;
                match m.sell_pt(env, x) {
                    Ok(o) => { pt_bal -= x; sr_bal += o; steps.push(format!("sell {x}->{o}")); }
                    Err(_) => break,
                }
            }
            let sold = pt_budget - pt_bal;
            // Buy back exactly the PT sold, using exact-out (the solver YT sales use), sliced.
            let mut need = sold;
            for i in 0..slices_out {
                let n = if i == slices_out - 1 { need } else { sold / slices_out };
                if n <= 0 { continue; }
                let p = match m.params(env) { Ok(p) => p, Err(_) => break };
                match curve::try_buy_pt_exact_out(env, n, m.pt, &p) {
                    Ok(t) => {
                        // Apply it to the pool exactly as the contract would for the PT leg.
                        let cost_sr = m.a2s_ceil(env, t.asset_amount);
                        let tr = m.cut(env, m.a2s(env, t.fee_asset));
                        m.pt -= n;
                        m.sr += cost_sr - tr;
                        m.sync(env, &p);
                        sr_bal -= cost_sr;
                        need -= n;
                        steps.push(format!("buy_exact {n} for {cost_sr}"));
                    }
                    Err(_) => break,
                }
            }
            if need > 10 { return rep.skip(); }
            ran += 1;
            if sr_bal > best { best = sr_bal; best_case = format!("seed {seed:#x} {}", steps.join(", ")); }
            if start.fee_root > 0 { best_with_fee = best_with_fee.max(sr_bal); }
            let allowed = if start.fee_root == 0 { steps.len() as i128 } else { 0 };
            rep.check(sr_bal <= allowed, || format!("seed {seed:#x}: +{sr_bal} SR via [{}] from {start:?}", steps.join(", ")));
        }
    });
    rep.note(format!("{ran} completed round trips. With a live fee the best outcome was {best_with_fee:+} SR base units (never a gain)"));
    rep.note(format!("zero fee: best {best:+} base units, one unit of rounding per trade ({best_case})"));
    rep.note("source of the zero-fee unit: try_buy_pt_exact_out floors asset_pre; with any fee the gross-up rounds back up".into());
    rep.done();
}

/// P13. **The direct attack on the solver error.** P4 and P5 show the 3-pass solver can price one
/// big trade in a lopsided pool well in the trader's favour (8% at the extreme). Pricing a trade in
/// many small pieces converges, so the attack is: one big mispriced trade one way, then unwind it in
/// many small, accurately priced pieces (or the reverse order). If the solver error were larger
/// than the slippage the end-point convention charges plus the fee, this would profit.
///
/// Markets: the exact markets the 10x deep run flagged in P4/P5, then random markets biased to
/// lopsided proportions (0.6% to 6% or 94% to 99.4% PT), small pools and steep curves. Each case
/// runs both directions and both orders with 20 or 100 unwind slices.
#[test]
fn fuzz_p13_big_mispriced_trade_then_fine_unwind_never_profits() {
    let mut rep = Report::new("P13 one big trade + fine unwind (solver-error attack)");
    let flagged: [Mkt; 10] = [
        Mkt { pt: 2879406, sr: 16695914, index: 1110735819166, root: 5672282421106, fee_root: 17890845421, ln_rate: 29558802238, expiry: 1725095751, now: NOW, share_bps: 0 },
        Mkt { pt: 3934, sr: 83227, index: 1323066323925, root: 5204606302524, fee_root: 50000000000, ln_rate: 296289165036, expiry: 1745920876, now: NOW, share_bps: 2000 },
        Mkt { pt: 29333, sr: 374516, index: 1164920777210, root: 40000000000000, fee_root: 2500000000, ln_rate: 67598022676, expiry: 1751723962, now: NOW, share_bps: 2000 },
        Mkt { pt: 14845716, sr: 17825314, index: S, root: 40000000000000, fee_root: 17529399018, ln_rate: 91446543976, expiry: 1733331009, now: NOW, share_bps: 2000 },
        Mkt { pt: 139096504, sr: 104974652, index: 1253870328528, root: 40000000000000, fee_root: 0, ln_rate: 8957533528, expiry: 1750792817, now: NOW, share_bps: 2000 },
        Mkt { pt: 17869901325, sr: 46662762321, index: 1052418178450, root: 40000000000000, fee_root: 1000000000, ln_rate: 373915132050, expiry: 1759599733, now: NOW, share_bps: 0 },
        Mkt { pt: 643041, sr: 249453, index: S, root: 40000000000000, fee_root: 1000000000, ln_rate: 8559004728, expiry: 1761396988, now: NOW, share_bps: 0 },
        Mkt { pt: 666318, sr: 37535, index: 1205703868294, root: 40000000000000, fee_root: 0, ln_rate: 400189762676, expiry: 1744432128, now: NOW, share_bps: 4289 },
        Mkt { pt: 868000080322024, sr: 60938361803430, index: S, root: 40000000000000, fee_root: 0, ln_rate: 29558802238, expiry: 1753588630, now: NOW, share_bps: 3276 },
        Mkt { pt: 28591299, sr: 25692542, index: S, root: 21454536299557, fee_root: 0, ln_rate: 234727221356, expiry: 1735697119, now: NOW, share_bps: 2000 },
    ];
    // Exact-out buy of `n` PT applied to the pool as the contract does for a YT sale's PT leg.
    let buy_exact = |env: &Env, m: &mut Mkt, n: i128| -> Option<i128> {
        let p = m.params(env).ok()?;
        let t = curve::try_buy_pt_exact_out(env, n, m.pt, &p).ok()?;
        let cost = m.a2s_ceil(env, t.asset_amount);
        let tr = m.cut(env, m.a2s(env, t.fee_asset));
        m.pt -= n;
        m.sr += cost - tr;
        m.sync(env, &p);
        Some(cost)
    };
    let (mut ran, mut gained_with_fee, mut worst_fee, mut worst_zero) = (0u64, 0u64, i128::MIN, i128::MIN);
    let (mut worst_rel, mut worst_case) = (f64::MIN, Str::new());
    let total = 3_000 * scale();
    for_cases(total, 0x5EED_000D, |env, seed, r| {
        let i = (seed % 1_000) as usize;
        let start = if r.pct(20) {
            flagged[i % flagged.len()]
        } else {
            let mut m = gen_mkt(env, r);
            let tot = r.log_range(10_000, 1_000_000_000_000);
            let prop = if r.pct(50) { r.range(60, 600) } else { r.range(9_400, 9_940) };
            m.pt = (tot * prop / 10_000).max(1);
            m.sr = mul_div_floor(env, (tot - m.pt).max(1), S, m.index).unwrap().max(1);
            if r.pct(50) { m.root = r.range(5 * S, 60 * S); }
            m
        };
        let mut start = start;
        if r.pct(50) { start.fee_root = [0, 25 * S / 10_000, S / 1_000][r.below(3) as usize]; }
        if start.params(env).is_err() { return rep.skip(); }
        let k: i128 = if r.pct(50) { 20 } else { 100 };
        let big_first = r.pct(50);
        let sell_side = r.pct(50);
        let mut m = start;
        let frac = 0.05 + 0.85 * r.unit();
        let mut trades = 0i128;
        let profit: i128;
        if sell_side {
            // PT -> SR, then buy the same PT back.
            let x = ((m.pt as f64) * frac) as i128;
            if x < k * 10 { return rep.skip(); }
            let mut got = 0i128;
            if big_first {
                match m.sell_pt(env, x) { Ok(o) => got += o, Err(_) => return rep.skip() }
                trades += 1;
                let mut need = x;
                for j in 0..k {
                    let n = if j == k - 1 { need } else { x / k };
                    match buy_exact(env, &mut m, n) { Some(c) => { got -= c; need -= n; trades += 1; } None => return rep.skip() }
                }
            } else {
                let mut sold = 0i128;
                for _ in 0..k {
                    match m.sell_pt(env, x / k) { Ok(o) => { got += o; sold += x / k; trades += 1; } Err(_) => return rep.skip() }
                }
                match buy_exact(env, &mut m, sold) { Some(c) => { got -= c; trades += 1; } None => return rep.skip() }
            }
            profit = got;
        } else {
            // SR -> PT, then sell all of it back.
            let a = ((m.sr as f64) * frac) as i128;
            if a < k * 10 { return rep.skip(); }
            let (mut sr, mut pt) = (-a, 0i128);
            if big_first {
                match m.buy_pt(env, a) { Ok(o) => pt += o, Err(_) => return rep.skip() }
                trades += 1;
                let mut left = pt;
                for j in 0..k {
                    let n = if j == k - 1 { left } else { pt / k };
                    if n <= 0 { continue; }
                    match m.sell_pt(env, n) { Ok(o) => { sr += o; left -= n; trades += 1; } Err(_) => return rep.skip() }
                }
            } else {
                for _ in 0..k {
                    match m.buy_pt(env, a / k) { Ok(o) => { pt += o; trades += 1; } Err(_) => return rep.skip() }
                }
                match m.sell_pt(env, pt) { Ok(o) => { sr += o; trades += 1; } Err(_) => return rep.skip() }
            }
            profit = sr;
        }
        ran += 1;
        let base = if sell_side { start.pt } else { start.sr } as f64 * frac;
        let rel_p = profit as f64 / base.max(1.0);
        if start.fee_root > 0 && rel_p > worst_rel {
            worst_rel = rel_p;
            worst_case = format!("seed {seed:#x} {} {} k={k} frac {:.2}: {profit:+} SR from {start:?}",
                if sell_side { "sell-side" } else { "buy-side" }, if big_first { "big-then-fine" } else { "fine-then-big" }, frac);
        }
        if start.fee_root > 0 {
            worst_fee = worst_fee.max(profit);
            if profit > 0 { gained_with_fee += 1; }
            rep.check(profit <= 0, || format!("seed {seed:#x}: +{profit} SR with a fee, {}", worst_case));
        } else {
            worst_zero = worst_zero.max(profit);
            rep.check(profit <= trades, || format!("seed {seed:#x}: +{profit} SR at zero fee over {trades} trades from {start:?}"));
        }
    });
    rep.note(format!("{ran} attacks completed; with a fee {gained_with_fee} gained anything, best {worst_fee:+} SR base units; zero fee best {worst_zero:+}"));
    rep.note(format!("closest to profit with a fee (relative to the trade): {worst_rel:+.2e}, {worst_case}"));
    rep.note("zero-fee gains are the exact-out floor: one base unit per trade, 100-slice unwinds of tiny amounts".into());
    rep.done();
}

/// P8. The stored rate moves the right way: selling PT makes PT cheaper so the implied rate rises;
/// buying PT makes it fall. The rate is never negative.
///
/// A tiny trade moves the rate by less than the `ln` precision (about 1e-9 / years, see P2), so for
/// those the direction is checked within that bound. Any trade of at least 0.1% of the pool must
/// move the rate the right way, strictly.
#[test]
fn fuzz_p8_implied_rate_moves_with_the_flow() {
    let mut rep = Report::new("P8 implied rate direction");
    let mut material = 0u64;
    for_cases(8_000 * scale(), 0x5EED_0008, |env, seed, r| {
        let m = gen_mkt(env, r);
        let p = match m.params(env) {
            Ok(p) => p,
            Err(_) => return rep.skip(),
        };
        let before = m.ln_rate;
        let noise = 4_000 * S / p.years.max(1) + before / 1_000_000 + 2;
        let x = r.part(m.pt, 50);
        let mut sold = m;
        if sold.sell_pt(env, x).is_ok() {
            let big = x >= m.pt / 1_000 && p.years >= S / 100;
            if big { material += 1; }
            let ok = sold.ln_rate >= 0 && if big { sold.ln_rate > before } else { sold.ln_rate >= before - noise };
            rep.check(ok, || format!("seed {seed:#x}: selling {x} PT moved the rate {before} -> {} {m:?}", sold.ln_rate));
        } else {
            rep.skip();
        }
        let s_in = r.part(m.sr, 50);
        let mut bought = m;
        if bought.buy_pt(env, s_in).is_ok() {
            let big = s_in >= m.sr / 1_000 && p.years >= S / 100;
            if big { material += 1; }
            let ok = bought.ln_rate >= 0 && if big { bought.ln_rate < before } else { bought.ln_rate <= before + noise };
            rep.check(ok, || format!("seed {seed:#x}: buying with {s_in} SR moved the rate {before} -> {} {m:?}", bought.ln_rate));
        } else {
            rep.skip();
        }
    });
    rep.note(format!("{material} trades of at least 0.1% of the pool (and 3.65+ days out) checked for a strict move"));
    rep.done();
}

/// P9. Time: with the pool untouched, PT walks up to par and the fee shrinks toward zero as expiry
/// approaches; one minute out, PT is within 0.01% of par.
#[test]
fn fuzz_p9_price_converges_to_par_and_fee_decays() {
    let mut rep = Report::new("P9 par convergence and fee decay over time");
    for_cases(6_000 * scale(), 0x5EED_0009, |env, seed, r| {
        let m = gen_mkt(env, r);
        let total = m.expiry - m.now;
        let later = Mkt { now: m.now + (r.unit() * total as f64) as u64, ..m };
        let (p0, p1) = match (m.params(env), later.params(env)) {
            (Ok(a), Ok(b)) => (a, b),
            _ => return rep.skip(),
        };
        let (s0, s1) = (curve::try_spot_price(env, m.pt, &p0), curve::try_spot_price(env, later.pt, &p1));
        if let (Ok(s0), Ok(s1)) = (s0, s1) {
            rep.check(s1 + 4 >= s0, || format!("seed {seed:#x}: price fell with time {s0} -> {s1} {m:?}"));
        }
        rep.check(p1.fee_rate <= p0.fee_rate, || format!("seed {seed:#x}: fee rose with time {m:?}"));
        let last = Mkt { now: m.expiry - 60, ..m };
        if let Ok(s) = last.spot(env) {
            rep.check(s >= S - S / 10_000, || format!("seed {seed:#x}: one minute out PT is {s} {m:?}"));
        }
    });
    rep.done();
}

/// P10. APY and its log form are inverses, so the rate a market opens at is the rate it shows.
#[test]
fn fuzz_p10_apy_and_log_rate_are_inverses() {
    let mut rep = Report::new("P10 apy <-> ln(1+apy) round trip");
    for_cases(10_000 * scale(), 0x5EED_000A, |env, seed, r| {
        let apy = r.range(0, 2 * S);
        let ln = curve::try_ln_rate_from_apy(env, apy).unwrap();
        let back = curve::try_implied_apy(env, ln).unwrap();
        rep.check((back - apy).abs() <= 2_000 + apy / 1_000_000_000, || {
            format!("seed {seed:#x}: apy {apy} -> ln {ln} -> apy {back}")
        });
    });
    rep.done();
}

/// P11. Scale-free pricing: a pool and a trade both k times bigger give k times the output, so no
/// pool size is systematically favoured by rounding (the live pools are a few USDC).
#[test]
fn fuzz_p11_pricing_is_scale_free() {
    let mut rep = Report::new("P11 scale invariance (k x pool, k x trade)");
    let mut worst = 0f64;
    for_cases(6_000 * scale(), 0x5EED_000B, |env, seed, r| {
        let m = gen_mkt(env, r);
        let k = r.range(2, 1_000);
        let big = Mkt { pt: m.pt * k, sr: m.sr * k, ..m };
        let (p, pk) = match (m.params(env), big.params(env)) {
            (Ok(a), Ok(b)) => (a, b),
            _ => return rep.skip(),
        };
        let x = r.part(m.pt, 50);
        if let (Ok(a), Ok(b)) = (curve::try_sell_pt(env, x, m.pt, &p), curve::try_sell_pt(env, x * k, big.pt, &pk)) {
            if a.asset_amount > 100_000 {
                // The small trade's output is floored by up to a few units; scaled by k that is up
                // to 4k. Anything beyond that, plus a 1e-8 relative allowance for the ln/exp
                // series, would be a real size-dependent bias.
                let diff = (b.asset_amount - a.asset_amount * k).abs();
                let allowed = 4 * k + b.asset_amount / 100_000_000;
                let e = rel(b.asset_amount, a.asset_amount * k);
                worst = worst.max(e);
                rep.check(diff <= allowed, || format!("seed {seed:#x}: x{k} sale pays {} vs {} (diff {diff}, allowed {allowed}) {m:?}", b.asset_amount, a.asset_amount * k));
            }
        } else {
            rep.skip();
        }
    });
    rep.note(format!("worst relative difference {worst:e}"));
    rep.done();
}

// =================================================================================================
// LAYER 2: stateful fuzz on the full stack (real Blend v2 WASM)
// =================================================================================================

#[derive(Debug, Clone, PartialEq)]
enum Out {
    Ok,
    C(u32),
    Host(Str),
}

fn outcome<T: core::fmt::Debug, C: core::fmt::Debug>(
    r: &Result<Result<T, C>, Result<soroban_sdk::Error, soroban_sdk::InvokeError>>,
) -> Out {
    match r {
        Ok(Ok(_)) => Out::Ok,
        Ok(Err(e)) => Out::Host(format!("conversion {e:?}")),
        Err(Ok(e)) if e.is_type(ScErrorType::Contract) => Out::C(e.get_code()),
        Err(Ok(e)) => Out::Host(format!("{e:?}")),
        Err(Err(e)) => Out::Host(format!("{e:?}")),
    }
}

fn m_scalar_root(w: &World) -> i128 {
    w.m().scalar_root()
}

/// The smaller leg of an add, for the drift note.
fn actual_or(pt: i128, sr: i128) -> i128 {
    pt.min(sr)
}

/// Everything the invariants compare, read from public views and token balances.
#[derive(Clone, Debug, PartialEq)]
struct Snap {
    pt_res: i128,
    sr_res: i128,
    total_shares: i128,
    last_rate: i128,
    treasury_earned: i128,
    holds: V<(i128, i128, i128, i128)>, // per actor: SR, PT, YT, LP shares
}

struct Sim {
    w: World,
    r: Rng,
    seed: u64,
    actors: V<Address>,
    /// Actors that have ever held LP shares (the share-sum invariant runs over them).
    lps: V<Address>,
    synced: bool,
    paused: bool,
    buy_yt_count: i128,
    last_treasury: i128,
    pool_usdc: i128,
    rep: Report,
    ops: BTreeMap<&'static str, (u64, u64)>,
    quote_gaps: u64,
    /// Of those gaps: the trade gave the trader less than the quote (needs the slippage setting).
    quote_worse: u64,
    quote_exact: u64,
    trace: V<Str>,
    /// YT buys that quoted a price and then reverted (the quote skips one reserve check).
    quoted_but_refused_yt: u64,
    /// Largest relative move of the stored rate caused by a proportional add (integer rounding of
    /// the pulled amounts shifts the ratio slightly), with the pool it happened in.
    add_drift: (f64, i128, i128, i128),
}

impl Sim {
    fn new(seed: u64) -> Sim {
        let mut r = Rng::new(seed);
        let term = match r.below(3) {
            0 => 30 * DAY,
            1 => 60 * DAY,
            _ => r.range(2 * DAY as i128, 180 * DAY as i128) as u64,
        };
        let apy_bps = if r.pct(40) { 300 } else { r.range(50, 2_000) as u32 };
        let root = match r.below(3) {
            0 => 160 * S,
            1 => 40 * S,
            _ => r.range(20 * S, 300 * S),
        };
        let fee_root = match r.below(4) {
            0 => 25 * S / 10_000,
            1 => S / 1_000,
            2 => 0,
            _ => r.range(0, MAX_LN_FEE_ROOT),
        };
        let tr_bps = match r.below(3) {
            0 => 2_000,
            1 => 0,
            _ => r.range(0, MAX_TREASURY_FEE_SHARE_BPS as i128) as u32,
        };
        // Pool size in USDC base units: the live mainnet size (2.5 + 2.5), or larger.
        let pool_usdc = match r.below(4) {
            0 => 25 * USDC / 10,
            1 => 100 * USDC,
            2 => 10_000 * USDC,
            _ => 500_000 * USDC,
        };
        // No snapshot file per world: the fuzz builds hundreds and the repo tracks test_snapshots/.
        let quiet = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
        let w = setup_with_scalar_in(quiet, term, apy_bps, fee_root, tr_bps, root);
        let (lp0, _) = w.seed(pool_usdc, pool_usdc);
        let mut actors = vec![lp0.clone()];
        for _ in 0..5 {
            let (a, _) = w.user_with_sr(pool_usdc);
            actors.push(a);
        }
        let mut sim = Sim {
            w,
            r,
            seed,
            actors,
            lps: vec![lp0],
            synced: true,
            paused: false,
            buy_yt_count: 0,
            last_treasury: 0,
            pool_usdc,
            rep: Report::new("stateful"),
            ops: BTreeMap::new(),
            quote_gaps: 0,
            quote_worse: 0,
            quote_exact: 0,
            trace: V::new(),
            quoted_but_refused_yt: 0,
            add_drift: (0.0, 0, 0, 0),
        };
        sim.trace.push(format!(
            "seed {seed:#x}: term {}d apy {apy_bps}bps root {} fee_root {fee_root} treasury {tr_bps}bps pool {} USDC",
            term / DAY,
            root / S,
            pool_usdc / USDC
        ));
        sim
    }

    fn env(&self) -> &Env {
        &self.w.env
    }
    fn reset_budget(&self) {
        self.w.env.cost_estimate().budget().reset_unlimited();
    }
    fn now(&self) -> u64 {
        self.w.env.ledger().timestamp()
    }
    fn expired(&self) -> bool {
        self.now() >= self.w.expiry
    }
    fn deadline(&self) -> u32 {
        self.w.env.ledger().sequence() + 100
    }
    fn yt_bal(&self, a: &Address) -> i128 {
        self.w.y().balance(a)
    }

    fn snap(&self) -> Snap {
        let m = self.w.m();
        let (pt_res, sr_res) = m.reserves();
        Snap {
            pt_res,
            sr_res,
            total_shares: m.total_shares(),
            last_rate: m.last_ln_implied_rate(),
            treasury_earned: m.treasury_earned(),
            holds: self
                .actors
                .iter()
                .map(|a| (self.w.sr().balance(a), self.w.pt().balance(a), self.yt_bal(a), m.lp_position(a).0))
                .collect(),
        }
    }

    fn fail(&mut self, msg: Str) {
        let t = self.trace.iter().rev().take(6).cloned().collect::<V<_>>().join(" | ");
        let seed = self.seed;
        self.rep.check(false, || format!("seed {seed:#x}: {msg}  [recent: {t}]"));
    }

    fn tally(&mut self, op: &'static str, o: &Out) {
        let e = self.ops.entry(op).or_insert((0, 0));
        if *o == Out::Ok {
            e.0 += 1;
        } else {
            e.1 += 1;
        }
    }

    /// A failed call must be a clean contract error from the allowed list, never a host trap.
    fn expect_clean(&mut self, op: &'static str, o: &Out, allowed: &[u32]) {
        self.tally(op, o);
        match o {
            Out::Ok => {}
            Out::C(c) if allowed.contains(c) => {}
            other => self.fail(format!("{op} failed with {other:?}, allowed {allowed:?}")),
        }
        // Before expiry and unpaused, an Expired/Paused error is wrong; after, a success is wrong.
        if let Out::C(c) = o {
            if *c == E_EXPIRED && !self.expired() {
                self.fail(format!("{op} said SeriesExpired before expiry"));
            }
            if *c == E_PAUSED && !self.paused {
                self.fail(format!("{op} said Paused while unpaused"));
            }
        }
    }

    /// Trades must be refused when paused or expired, whatever else is true.
    fn gated(&mut self, op: &'static str, o: &Out) {
        if self.paused && !matches!(o, Out::C(E_PAUSED)) {
            self.fail(format!("{op} while paused returned {o:?}"));
        } else if !self.paused && self.expired() && !matches!(o, Out::C(E_EXPIRED)) {
            self.fail(format!("{op} after expiry returned {o:?}"));
        }
    }

    /// Quote vs execution. With the SR rate synced in this ledger they must match exactly; without
    /// a sync the trade prices on a fresher index, and the gap is counted (that is the stale-rate
    /// seam the app covers with its slippage setting).
    /// `paying` is true when `got` is what the trader paid (a YT buy), so more is worse for them.
    fn compare_quote(&mut self, op: &'static str, quote: i128, got: i128, synced_before: bool) {
        let paying = op == "buy_yt";
        if quote != got && !synced_before && (if paying { got > quote } else { got < quote }) {
            self.quote_worse += 1;
        }
        if quote == got {
            self.quote_exact += 1;
        } else if synced_before {
            self.fail(format!("{op}: quote {quote} but executed {got} with the rate synced"));
        } else {
            self.quote_gaps += 1;
        }
    }

    /// The stored rate must move with a material trade (the `tofix.md` #34 regression: it used to
    /// stay frozen at the seed rate). `pt_sold` is true when PT went into the pool.
    fn rate_moved(&mut self, op: &'static str, before: i128, size: i128, reserve: i128, pt_sold: bool) {
        let after = self.w.m().last_ln_implied_rate();
        let years_left = self.w.expiry.saturating_sub(self.now()) as i128 * S / (365 * DAY as i128);
        if size >= reserve / 1_000 && size > 1_000 && years_left >= S / 100 {
            // The rate is floored at 0 (PT at or above par): buying more PT cannot take it lower.
            let ok = if pt_sold { after > before } else { after < before || (before == 0 && after == 0) };
            if !ok {
                self.fail(format!("{op} of {size} (reserve {reserve}) moved the rate {before} -> {after}"));
            }
        }
    }

    /// Liveness: a non-zero quote, with the rate synced, means the trade must go through. Without
    /// this, a bug that made every trade revert with an allowed error would pass unnoticed.
    fn quoted_must_fill(&mut self, op: &'static str, quote: i128, o: &Out, synced: bool) {
        if quote > 0 && synced && *o != Out::Ok {
            if op == "buy_yt" {
                self.quoted_but_refused_yt += 1;
            } else {
                self.fail(format!("{op} quoted {quote} with the rate synced, then refused with {o:?}"));
            }
        }
    }

    fn invariants(&mut self) {
        self.reset_budget();
        let mut errs: V<Str> = V::new();
        let earned;
        {
            let m = self.w.m();
            let me = self.w.market.clone();
            let (pt_res, sr_res) = m.reserves();
            let pt_bal = self.w.pt().balance(&me);
            let sr_bal = self.w.sr().balance(&me);
            // I1. The book equals the vault: reserves are exactly the tokens the market holds.
            if pt_bal != pt_res || sr_bal != sr_res {
                errs.push(format!("reserves ({pt_res}, {sr_res}) != balances ({pt_bal}, {sr_bal})"));
            }
            if pt_res < 0 || sr_res < 0 {
                errs.push(format!("negative reserve ({pt_res}, {sr_res})"));
            }
            // I2. Shares add up: locked minimum + every LP's shares == total.
            let total = m.total_shares();
            let sum: i128 = self.lps.iter().map(|a| m.lp_position(a).0).sum();
            if total > 0 && total != sum + MINIMUM_LIQUIDITY {
                errs.push(format!("total shares {total} != {MINIMUM_LIQUIDITY} + LP sum {sum}"));
            }
            // I3. Every LP's claim fits inside the reserves.
            let (lp_pt, lp_sr) = self.lps.iter().fold((0i128, 0i128), |(a, b), l| {
                let (_, p, s) = m.lp_position(l);
                (a + p, b + s)
            });
            if lp_pt > pt_res || lp_sr > sr_res {
                errs.push(format!("LP claims ({lp_pt}, {lp_sr}) exceed reserves ({pt_res}, {sr_res})"));
            }
            // I4. The treasury received exactly what the market recorded, and the record never shrinks.
            earned = m.treasury_earned();
            let tbal = self.w.sr().balance(&self.w.treasury);
            if earned != tbal {
                errs.push(format!("treasury_earned {earned} != treasury SR balance {tbal}"));
            }
            if earned < self.last_treasury {
                errs.push(format!("treasury_earned fell {} -> {earned}", self.last_treasury));
            }
            // I5. YT left in the market is only the mint rounding dust from YT purchases.
            let yt_dust = self.yt_bal(&me);
            if yt_dust > 2 * self.buy_yt_count + 2 {
                errs.push(format!("market holds {yt_dust} YT after {} YT buys", self.buy_yt_count));
            }
            // I6. Views never revert, whatever the argument, and are never negative.
            let sizes = [0i128, -5, 1, 1_000, USDC, self.pool_usdc, i128::MAX];
            for s in sizes {
                for (name, o) in [
                    ("quote_sell_pt", outcome(&m.try_quote_sell_pt(&s))),
                    ("quote_buy_pt", outcome(&m.try_quote_buy_pt(&s))),
                    ("quote_buy_yt", outcome(&m.try_quote_buy_yt(&s))),
                    ("quote_sell_yt", outcome(&m.try_quote_sell_yt(&s))),
                    ("fee_preview", outcome(&m.try_fee_preview(&s))),
                ] {
                    if o != Out::Ok {
                        errs.push(format!("{name}({s}) reverted: {o:?}"));
                    }
                }
                for v in [m.quote_sell_pt(&s), m.quote_buy_pt(&s), m.quote_buy_yt(&s), m.quote_sell_yt(&s)] {
                    if v < 0 {
                        errs.push(format!("a quote for {s} returned {v}"));
                    }
                }
            }
            // I7. Price and rate are sane: PT never quotes above par, the rate is never negative.
            let price = m.pt_price();
            let apy = m.implied_apy();
            if price < 0 || price > S + 4 {
                errs.push(format!("pt_price {price} outside [0, 1]"));
            }
            if apy < 0 || m.last_ln_implied_rate() < 0 {
                errs.push(format!("negative rate: apy {apy}, ln {}", m.last_ln_implied_rate()));
            }
        }
        self.last_treasury = earned;
        for e in errs {
            self.fail(e);
        }
    }

    /// A random actor with at least `min` of what `f` measures.
    fn actor_with(&mut self, f: impl Fn(&Sim, &Address) -> i128, min: i128) -> Option<(Address, i128)> {
        let n = self.actors.len() as u64;
        let start = self.r.below(n) as usize;
        for i in 0..self.actors.len() {
            let a = self.actors[(start + i) % self.actors.len()].clone();
            let v = f(self, &a);
            if v >= min {
                return Some((a, v));
            }
        }
        None
    }

    /// A trade size: usually a slice of what is held, sometimes dust, sometimes far too big.
    fn size(&mut self, held: i128) -> i128 {
        match self.r.below(10) {
            0 => self.r.range(1, 10).min(held),
            1 => held,
            _ => self.r.part(held, 100),
        }
    }

    // ------------------------------------------------------------------------------- the actions

    fn op_sell_pt(&mut self) {
        let Some((a, held)) = self.actor_with(|s, a| s.w.pt().balance(a), 1) else { return self.op_mint_py() };
        let x = self.size(held);
        let q = self.w.m().quote_sell_pt(&x);
        let synced = self.synced;
        let rate0 = self.w.m().last_ln_implied_rate();
        let pt_res0 = self.w.m().reserves().0;
        self.reset_budget();
        let res = self.w.m().try_swap_exact_pt_for_sr(&a, &x, &0i128, &self.deadline());
        let o = outcome(&res);
        self.trace.push(format!("sell_pt {x} -> {o:?}"));
        if self.paused || self.expired() {
            return self.gated("sell_pt", &o);
        }
        self.expect_clean("sell_pt", &o, &[E_NO_LIQ, E_DUST, E_INVALID, E_OVERFLOW]);
        self.quoted_must_fill("sell_pt", q, &o, synced);
        if let Ok(Ok(got)) = res {
            self.synced = true;
            self.compare_quote("sell_pt", q, got, synced);
            self.rate_moved("sell_pt", rate0, x, pt_res0, true);
        }
    }

    fn op_buy_pt(&mut self) {
        let Some((a, held)) = self.actor_with(|s, a| s.w.sr().balance(a), 1) else { return };
        let x = self.size(held);
        let q = self.w.m().quote_buy_pt(&x);
        let synced = self.synced;
        let rate0 = self.w.m().last_ln_implied_rate();
        let sr_res0 = self.w.m().reserves().1;
        self.reset_budget();
        let res = self.w.m().try_swap_exact_sr_for_pt(&a, &x, &0i128, &self.deadline());
        let o = outcome(&res);
        self.trace.push(format!("buy_pt {x} -> {o:?}"));
        if self.paused || self.expired() {
            return self.gated("buy_pt", &o);
        }
        self.expect_clean("buy_pt", &o, &[E_NO_LIQ, E_DUST, E_INVALID, E_OVERFLOW]);
        self.quoted_must_fill("buy_pt", q, &o, synced);
        if let Ok(Ok(got)) = res {
            self.synced = true;
            self.compare_quote("buy_pt", q, got, synced);
            self.rate_moved("buy_pt", rate0, x, sr_res0, false);
        }
    }

    fn op_buy_yt(&mut self) {
        let Some((a, held)) = self.actor_with(|s, a| s.w.sr().balance(a), 2) else { return };
        let (pt_res, _) = self.w.m().reserves();
        let y = match self.r.below(10) {
            0 => self.r.range(1, 10),
            1 => pt_res * 2,
            _ => self.r.part(pt_res.max(2), 60),
        };
        let q = self.w.m().quote_buy_yt(&y);
        // Authorize all the SR the actor has; the market refunds the difference.
        let max_in = held;
        let sr_before = self.w.sr().balance(&a);
        let synced = self.synced;
        self.reset_budget();
        let res = self.w.m().try_buy_yt_exact_out(&a, &y, &max_in, &self.deadline());
        let o = outcome(&res);
        self.trace.push(format!("buy_yt {y} -> {o:?}"));
        if self.paused || self.expired() {
            return self.gated("buy_yt", &o);
        }
        self.expect_clean("buy_yt", &o, &[E_NO_LIQ, E_DUST, E_INVALID, E_OVERFLOW, E_SLIPPAGE]);
        if q <= max_in {
            self.quoted_must_fill("buy_yt", q, &o, synced);
        }
        if let Ok(Ok(paid)) = res {
            self.synced = true;
            self.buy_yt_count += 1;
            let spent = sr_before - self.w.sr().balance(&a);
            if spent != paid {
                self.fail(format!("buy_yt returned {paid} but the actor's SR fell by {spent} (refund wrong)"));
            }
            self.compare_quote("buy_yt", q, paid, synced);
        }
    }

    fn op_sell_yt(&mut self) {
        let Some((a, held)) = self.actor_with(|s, a| s.yt_bal(a), 1) else { return self.op_mint_py() };
        let y = self.size(held);
        let q = self.w.m().quote_sell_yt(&y);
        let synced = self.synced;
        self.reset_budget();
        let res = self.w.m().try_sell_yt_exact_in(&a, &y, &0i128, &self.deadline());
        let o = outcome(&res);
        self.trace.push(format!("sell_yt {y} -> {o:?}"));
        if self.paused || self.expired() {
            return self.gated("sell_yt", &o);
        }
        self.expect_clean("sell_yt", &o, &[E_NO_LIQ, E_DUST, E_INVALID, E_OVERFLOW]);
        self.quoted_must_fill("sell_yt", q, &o, synced);
        if let Ok(Ok(got)) = res {
            self.synced = true;
            self.compare_quote("sell_yt", q, got, synced);
        }
    }

    /// Strip SR into PT + YT through the yield contract (how traders get PT and YT to sell).
    fn op_mint_py(&mut self) {
        if self.expired() {
            return;
        }
        let Some((a, held)) = self.actor_with(|s, a| s.w.sr().balance(a), 10) else { return };
        let s = self.r.part(held, 60).max(10);
        self.reset_budget();
        let o = outcome(&self.w.y().try_mint_py(&a, &a, &s));
        self.trace.push(format!("mint_py {s} -> {o:?}"));
        self.tally("mint_py", &o);
        if o == Out::Ok {
            self.synced = true;
        }
    }

    fn op_add_liquidity(&mut self) {
        let (pt_res, sr_res) = self.w.m().reserves();
        let total = self.w.m().total_shares();
        let Some((a, pt_held)) = self.actor_with(|s, a| s.w.pt().balance(a), 2) else { return self.op_mint_py() };
        let sr_held = self.w.sr().balance(&a);
        if sr_held < 2 || pt_res == 0 || sr_res == 0 {
            return;
        }
        // Size the add to the pool's ratio, limited by what the actor holds.
        let want = self.r.part(total, 40).max(1);
        let pt_in = (mul_div_floor(self.env(), want, pt_res, total).unwrap() + 1).min(pt_held);
        let sr_in = (mul_div_floor(self.env(), want, sr_res, total).unwrap() + 1).min(sr_held);
        let imbalanced = self.r.pct(15);
        let (pt_in, sr_in) = if imbalanced { (pt_in, (sr_in / 2).max(1)) } else { (pt_in, sr_in) };
        let min_shares = if imbalanced { 0 } else { 1 };
        let pre = self.snap();
        self.reset_budget();
        let res = self.w.m().try_add_liquidity(&a, &pt_in, &sr_in, &min_shares);
        let o = outcome(&res);
        self.trace.push(format!("add_liq {pt_in}/{sr_in} -> {o:?}"));
        if self.paused || self.expired() {
            return self.gated("add_liquidity", &o);
        }
        self.expect_clean("add_liquidity", &o, &[E_IMBALANCED, E_INVALID, E_SLIPPAGE]);
        if let Ok(Ok(shares)) = res {
            if !self.lps.contains(&a) {
                self.lps.push(a.clone());
            }
            // The LP is charged no more than they offered, and in the pool's ratio.
            let post = self.snap();
            let i = self.actors.iter().position(|x| *x == a).unwrap();
            let paid_pt = pre.holds[i].1 - post.holds[i].1;
            let paid_sr = pre.holds[i].0 - post.holds[i].0;
            if paid_pt > pt_in || paid_sr > sr_in || paid_pt <= 0 || paid_sr <= 0 {
                self.fail(format!("add pulled ({paid_pt}, {paid_sr}) for an offer of ({pt_in}, {sr_in})"));
            }
            // Shares are never worth more than what was paid in: the new LP cannot dilute others.
            let claim_pt = mul_div_floor(self.env(), post.pt_res, shares, post.total_shares).unwrap();
            let claim_sr = mul_div_floor(self.env(), post.sr_res, shares, post.total_shares).unwrap();
            if claim_pt > paid_pt || claim_sr > paid_sr {
                self.fail(format!("new LP's claim ({claim_pt}, {claim_sr}) exceeds payment ({paid_pt}, {paid_sr})"));
            }
            // The stored rate is exactly what the curve gives for the reserves the add left behind,
            // anchored on the pre-add state (`sync_implied_rate`). A perfectly proportional add
            // would leave it unchanged; the floors on the pulled amounts shift the ratio by up to
            // one base unit per leg, so in a small pool the rate can move a little. Measured below.
            let index = self.w.y().py_index();
            let expected = curve::try_params(
                self.env(), pre.pt_res, pre.sr_res, index, m_scalar_root(&self.w), self.w.m().ln_fee_root(),
                pre.last_rate, self.w.expiry, self.now(),
            )
            .ok()
            .and_then(|p| {
                let asset = mul_div_floor(self.env(), post.sr_res, index, S).ok()?;
                curve::try_new_ln_implied_rate(self.env(), post.pt_res, asset, &p)
            })
            .unwrap_or(pre.last_rate);
            if post.last_rate != expected {
                self.fail(format!("add stored rate {} but the curve gives {expected} (pre {})", post.last_rate, pre.last_rate));
            }
            // Relative to a positive rate only: from exactly 0 any move reads as 100%.
            let drift = if pre.last_rate > 0 { rel(post.last_rate, pre.last_rate) } else { 0.0 };
            if drift > self.add_drift.0 {
                self.add_drift = (drift, pre.pt_res, pre.sr_res, actual_or(paid_pt, paid_sr));
            }
        }
    }

    fn op_remove_liquidity(&mut self) {
        let Some((a, held)) = self.actor_with(|s, a| s.w.m().lp_position(a).0, 1) else { return };
        let sh = if self.r.pct(25) { held } else { self.r.part(held, 100) };
        let (_, exp_pt, exp_sr) = {
            let m = self.w.m();
            let (pt_res, sr_res) = m.reserves();
            let total = m.total_shares();
            (
                0,
                mul_div_floor(self.env(), pt_res, sh, total).unwrap(),
                mul_div_floor(self.env(), sr_res, sh, total).unwrap(),
            )
        };
        self.reset_budget();
        let res = self.w.m().try_remove_liquidity(&a, &sh, &exp_pt, &exp_sr);
        let o = outcome(&res);
        self.trace.push(format!("remove_liq {sh} -> {o:?}"));
        // Exits stay open while paused and after expiry: any failure here traps LP funds.
        self.expect_clean("remove_liquidity", &o, &[]);
        if let Ok(Ok((p, s))) = res {
            if p != exp_pt || s != exp_sr {
                self.fail(format!("remove paid ({p}, {s}), pro-rata is ({exp_pt}, {exp_sr})"));
            }
        }
    }

    /// Composite: buy PT then sell it all back in the same ledger. Must not profit.
    fn op_round_trip_pt(&mut self) {
        if self.paused || self.expired() {
            return;
        }
        let Some((a, held)) = self.actor_with(|s, a| s.w.sr().balance(a), 10) else { return };
        let s = self.r.part(held, 50).max(10);
        self.reset_budget();
        let Ok(Ok(pt)) = self.w.m().try_swap_exact_sr_for_pt(&a, &s, &0i128, &self.deadline()) else { return };
        self.synced = true;
        self.reset_budget();
        let back = self.w.m().try_swap_exact_pt_for_sr(&a, &pt, &0i128, &self.deadline());
        self.trace.push(format!("rt_pt {s} -> {pt} PT -> {back:?}"));
        if let Ok(Ok(out)) = back {
            self.tally("round_trip_pt", &Out::Ok);
            if out > s {
                self.fail(format!("PT round trip profited: {s} SR -> {pt} PT -> {out} SR"));
            }
        }
    }

    /// Composite: buy YT then sell it straight back. Must not profit.
    fn op_round_trip_yt(&mut self) {
        if self.paused || self.expired() {
            return;
        }
        let Some((a, held)) = self.actor_with(|s, a| s.w.sr().balance(a), 10) else { return };
        let (pt_res, _) = self.w.m().reserves();
        let y = self.r.part(pt_res.max(2), 30).max(1);
        let yt0 = self.yt_bal(&a);
        self.reset_budget();
        let Ok(Ok(paid)) = self.w.m().try_buy_yt_exact_out(&a, &y, &held, &self.deadline()) else { return };
        self.synced = true;
        self.buy_yt_count += 1;
        let got_yt = self.yt_bal(&a) - yt0;
        self.reset_budget();
        let back = self.w.m().try_sell_yt_exact_in(&a, &got_yt, &0i128, &self.deadline());
        self.trace.push(format!("rt_yt {y} for {paid} -> {back:?}"));
        if let Ok(Ok(out)) = back {
            self.tally("round_trip_yt", &Out::Ok);
            if out > paid {
                self.fail(format!("YT round trip profited: paid {paid} for {y} YT, sold for {out}"));
            }
        }
    }

    /// Composite: add liquidity and remove it at once. The LP gets back no more than they put in.
    fn op_add_remove(&mut self) {
        if self.paused || self.expired() {
            return;
        }
        let (pt_res, sr_res) = self.w.m().reserves();
        let total = self.w.m().total_shares();
        let Some((a, pt_held)) = self.actor_with(|s, a| s.w.pt().balance(a), 2) else { return };
        let sr_held = self.w.sr().balance(&a);
        if total == 0 || sr_held < 2 {
            return;
        }
        let want = self.r.part(total, 30).max(1);
        let pt_in = (mul_div_floor(self.env(), want, pt_res, total).unwrap() + 1).min(pt_held);
        let sr_in = (mul_div_floor(self.env(), want, sr_res, total).unwrap() + 1).min(sr_held);
        let (sr0, pt0) = (self.w.sr().balance(&a), self.w.pt().balance(&a));
        self.reset_budget();
        let Ok(Ok(sh)) = self.w.m().try_add_liquidity(&a, &pt_in, &sr_in, &1i128) else { return };
        if !self.lps.contains(&a) {
            self.lps.push(a.clone());
        }
        self.reset_budget();
        let o = outcome(&self.w.m().try_remove_liquidity(&a, &sh, &0i128, &0i128));
        self.trace.push(format!("add_remove {pt_in}/{sr_in} -> {o:?}"));
        self.expect_clean("add_remove", &o, &[]);
        let (sr1, pt1) = (self.w.sr().balance(&a), self.w.pt().balance(&a));
        if sr1 > sr0 || pt1 > pt0 {
            self.fail(format!("add+remove gained: SR {sr0}->{sr1}, PT {pt0}->{pt1}"));
        }
    }

    /// Composite: a slippage floor one unit above the quote must refuse and change nothing.
    fn op_slippage_probe(&mut self) {
        if self.paused || self.expired() || !self.synced {
            return;
        }
        let pre = self.snap();
        let kind = self.r.below(4);
        let res = match kind {
            0 => {
                let Some((a, h)) = self.actor_with(|s, a| s.w.pt().balance(a), 1) else { return };
                let x = self.r.part(h, 50);
                let q = self.w.m().quote_sell_pt(&x);
                if q == 0 { return; }
                self.reset_budget();
                outcome(&self.w.m().try_swap_exact_pt_for_sr(&a, &x, &(q + 1), &self.deadline()))
            }
            1 => {
                let Some((a, h)) = self.actor_with(|s, a| s.w.sr().balance(a), 1) else { return };
                let x = self.r.part(h, 50);
                let q = self.w.m().quote_buy_pt(&x);
                if q == 0 { return; }
                self.reset_budget();
                outcome(&self.w.m().try_swap_exact_sr_for_pt(&a, &x, &(q + 1), &self.deadline()))
            }
            2 => {
                let Some((a, _)) = self.actor_with(|s, a| s.w.sr().balance(a), 10) else { return };
                let (pt_res, _) = self.w.m().reserves();
                let y = self.r.part(pt_res.max(2), 30);
                let q = self.w.m().quote_buy_yt(&y);
                if q <= 1 { return; }
                self.reset_budget();
                outcome(&self.w.m().try_buy_yt_exact_out(&a, &y, &(q - 1), &self.deadline()))
            }
            _ => {
                let Some((a, h)) = self.actor_with(|s, a| s.yt_bal(a), 1) else { return };
                let y = self.r.part(h, 50);
                let q = self.w.m().quote_sell_yt(&y);
                if q == 0 { return; }
                self.reset_budget();
                outcome(&self.w.m().try_sell_yt_exact_in(&a, &y, &(q + 1), &self.deadline()))
            }
        };
        self.trace.push(format!("slippage_probe {kind} -> {res:?}"));
        self.tally("slippage_probe", &if res == Out::C(E_SLIPPAGE) { Out::Ok } else { res.clone() });
        if res != Out::C(E_SLIPPAGE) {
            self.fail(format!("a floor one past the quote returned {res:?}, not SlippageExceeded"));
        }
        if self.snap() != pre {
            self.fail("a refused trade changed state".into());
        }
    }

    fn op_pause_toggle(&mut self) {
        self.reset_budget();
        if self.paused {
            self.w.m().unpause();
        } else {
            self.w.m().pause();
        }
        self.paused = !self.paused;
        self.trace.push(format!("paused={}", self.paused));
        self.tally("pause_toggle", &Out::Ok);
    }

    /// Move time. Half the jumps sync SR's rate (as any user action would); half leave it stale,
    /// which is how mainnet looks between transactions.
    fn op_advance(&mut self) {
        let secs = match self.r.below(4) {
            0 => self.r.range(5, 60),
            1 => self.r.range(60, 3_600),
            2 => self.r.range(3_600, DAY as i128),
            _ => self.r.range(DAY as i128, 5 * DAY as i128),
        } as u64;
        let sync = self.r.pct(50);
        if sync {
            self.w.advance(secs);
            self.synced = true;
        } else {
            let t = self.now();
            self.w.env.ledger().set_timestamp(t + secs);
            self.w.oracle().set_price_stable(&svec![&self.w.env, 1_0000000, 1_0000000]);
            self.synced = false;
        }
        let seq = self.w.env.ledger().sequence();
        self.w.env.ledger().set_sequence_number(seq + (secs / 5).max(1) as u32);
        self.trace.push(format!("advance {secs}s sync={sync}"));
        self.tally("advance", &Out::Ok);
    }

    fn step(&mut self) {
        match self.r.below(100) {
            0..=13 => self.op_sell_pt(),
            14..=27 => self.op_buy_pt(),
            28..=37 => self.op_buy_yt(),
            38..=47 => self.op_sell_yt(),
            48..=53 => self.op_mint_py(),
            54..=60 => self.op_add_liquidity(),
            61..=66 => self.op_remove_liquidity(),
            67..=71 => self.op_round_trip_pt(),
            72..=75 => self.op_round_trip_yt(),
            76..=78 => self.op_add_remove(),
            79..=84 => self.op_slippage_probe(),
            85..=86 => self.op_pause_toggle(),
            _ => self.op_advance(),
        }
        self.invariants();
    }

    /// After the run: unpause, go past expiry, and every LP must get all of its share out.
    fn wind_down(&mut self) {
        if self.paused {
            self.op_pause_toggle();
        }
        let to = self.w.expiry + DAY;
        let now = self.now();
        if now < to {
            self.w.advance(to - now);
        }
        // Trading is closed after expiry.
        if let Some((a, _)) = self.actor_with(|s, a| s.w.sr().balance(a), 1) {
            self.reset_budget();
            let o = outcome(&self.w.m().try_swap_exact_sr_for_pt(&a, &1i128, &0i128, &0u32));
            if o != Out::C(E_EXPIRED) {
                self.fail(format!("a trade after expiry returned {o:?}"));
            }
        }
        for lp in self.lps.clone() {
            let sh = self.w.m().lp_position(&lp).0;
            if sh > 0 {
                self.reset_budget();
                let o = outcome(&self.w.m().try_remove_liquidity(&lp, &sh, &0i128, &0i128));
                if o != Out::Ok {
                    self.fail(format!("LP could not exit {sh} shares after expiry: {o:?}"));
                }
            }
        }
        self.invariants();
        let total = self.w.m().total_shares();
        if total != MINIMUM_LIQUIDITY {
            self.fail(format!("after every LP exited, total shares is {total}, not the locked {MINIMUM_LIQUIDITY}"));
        }
    }
}

/// The stateful fuzz: random pools (including the live mainnet size and settings), random action
/// sequences, invariants after every step, and a full wind-down past expiry.
#[test]
fn fuzz_stateful_full_stack() {
    let seeds = 10 * scale();
    let steps_per = 120;
    let mut rep = Report::new("STATEFUL full stack (real Blend WASM)");
    let mut ops: BTreeMap<&'static str, (u64, u64)> = BTreeMap::new();
    let (mut exact, mut gaps, mut worse, mut total_steps) = (0u64, 0u64, 0u64, 0u64);
    let mut yt_refused = 0u64;
    let mut drift = (0.0f64, 0i128, 0i128, 0i128);
    let mut base = Rng::new(0x5EED_5747);
    for _ in 0..seeds {
        let seed = base.next();
        let mut sim = Sim::new(seed);
        println!("    {}", sim.trace[0]);
        for _ in 0..steps_per {
            sim.step();
            total_steps += 1;
        }
        sim.wind_down();
        exact += sim.quote_exact;
        gaps += sim.quote_gaps;
        worse += sim.quote_worse;
        yt_refused += sim.quoted_but_refused_yt;
        if sim.add_drift.0 > drift.0 {
            drift = sim.add_drift;
        }
        for (k, (a, b)) in &sim.ops {
            let e = ops.entry(k).or_insert((0, 0));
            e.0 += a;
            e.1 += b;
        }
        rep.fails += sim.rep.fails;
        for e in sim.rep.examples {
            if rep.examples.len() < 8 {
                rep.examples.push(e);
            }
        }
    }
    rep.checks = total_steps;
    let mix: V<Str> = ops.iter().map(|(k, (a, b))| format!("{k} {a}/{b}")).collect();
    rep.note(format!("{seeds} pools x {steps_per} steps = {total_steps} steps; invariants checked after each"));
    rep.note(format!("actions (succeeded/refused): {}", mix.join(", ")));
    rep.note(format!("quote == execution: {exact} exact; {gaps} differed, all after a time jump with no SR sync ({worse} of them worse for the trader than quoted)"));
    rep.note(format!("YT buys that were quoted and then refused: {yt_refused} (quote_buy_yt skips the SR-reserve check that buy_yt makes)"));
    rep.note(format!(
        "proportional adds: stored rate always equals the curve's; largest rate move from rounding {:.2e} relative (pool {} PT / {} SR, smaller leg {} units)",
        drift.0, drift.1, drift.2, drift.3
    ));
    rep.done();
}
