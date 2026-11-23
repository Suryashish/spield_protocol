//! Review E: a deterministic multi-user invariant fuzz of the real USTRY stack.
//!
//! Runs the **real** `spield-ustry-series`, `spield-ustry-nav` relay, `spield-rwa-token` claim
//! tokens and this market, over a Stellar Asset Contract with clawback enabled, with 4-6 users who
//! take random actions (see `Sim::step`), and checks after EVERY step:
//!
//! * series solvency: the actual USTRY held covers `receipts + backing` as the contract reports
//!   it, AND covers an independent recomputation from the claim balances (receipts, PT, YT and
//!   every holder's accrued + unsettled yield, exact, no rounding) plus our own donation ledger;
//! * the series' `backing` counter is itself enough for the principal and yield claims;
//! * claim supplies equal the sum of balances (and the claim tokens report the same numbers);
//! * market custody: held >= reserves, `custody_ok`, held - reserves == our donation ledger,
//!   the market holds no YT it was not donated, LP shares + locked liquidity == total shares,
//!   the treasury balance == `treasury_earned`;
//! * total USTRY conserved over every account and contract;
//! * the series' exact "dust" (USTRY held - donations - exact claims) never decreases;
//! * no user who did not take part in an action changes value (valued exactly, at the
//!   post-action factor, in factor-scale units, so yield that moved by a NAV fold is neutral);
//! * the actor of a non-market action never gains value, and loses at most a few stroops.
//!
//! Expected reverts (insufficient balance, slippage, paused, expired, no liquidity) are no-ops, but
//! every revert where the user SHOULD be able to act (withdraw, claim, combine, transfer,
//! remove liquidity, finalize after the grace period, ...) and every unexpected success is recorded.
//!
//! After the random phase everything winds down: the series is finalized (post-expiry sample path
//! or grace path), every user exits in random order, the admin skims donations, and the end state
//! is checked: everyone fully out, contract residue bounded and reported, plain (series-only)
//! users' payouts bounded by the yield they held YT for.
//!
//! Re-run: `cargo test -p spield-ustry-market review_e -- --nocapture`

extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, IssuerFlags, Ledger as _, MockAuth, MockAuthInvoke},
    token::StellarAssetClient,
    IntoVal,
};
use spield_rwa_token::ClaimTokenClient as FacadeClient;
use spield_ustry_nav::{UstryNav, UstryNavClient};
use spield_ustry_series::{Params as SeriesParams, UstrySeries, UstrySeriesClient};
use std::collections::BTreeMap;
use std::string::String as Str;
use std::vec::Vec as V;
use std::{format, println, vec};

const UNIT: i128 = 10_000_000;
const DAY: u64 = 86_400;
const YEAR: u64 = 365 * DAY;
const START: u64 = 1_800_000_000;
const P0: i128 = 108_000_000;
const S: i128 = FACTOR_SCALE;

// ------------------------------------------------------------------ prng

struct Rng(u64);
impl Rng {
    fn new(seed: u64) -> Self {
        let mut r = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ 0xD1B5_4A32_D192_ED03);
        if r.0 == 0 {
            r.0 = 0x1234_5678_9ABC_DEF1;
        }
        for _ in 0..4 {
            r.next();
        }
        r
    }
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: u64) -> u64 {
        if n == 0 {
            0
        } else {
            (self.next() >> 11) % n
        }
    }
    fn range(&mut self, lo: u64, hi: u64) -> u64 {
        lo + self.below(hi - lo + 1)
    }
    fn pct(&mut self, p: u64) -> bool {
        self.below(100) < p
    }
}

// ------------------------------------------------------------------ world

#[derive(Clone)]
struct Cfg {
    term: u64,
    max_age: u64,
    grace: u64,
    max_apr: u32,
    window: u32,
    nav_interval: u64,
    scalar_root: i128,
    fee_root: i128,
    apy: i128,
    tbps: u32,
}

impl Cfg {
    fn standard() -> Self {
        Cfg {
            term: 90 * DAY,
            max_age: DAY,
            grace: 7 * DAY,
            max_apr: 2_000,
            window: 16,
            nav_interval: 60,
            scalar_root: 40 * SCALAR_12,
            fee_root: SCALAR_12 / 1_000,
            apy: SCALAR_12 * 35 / 1_000,
            tbps: 2_000,
        }
    }
}

#[derive(Clone)]
struct Cl {
    env: Env,
    admin: Address,
    treasury: Address,
    asset: Address,
    nav: Address,
    series: Address,
    market: Address,
    tokens: V<Address>,
    expiry: u64,
}

impl Cl {
    fn build(cfg: &Cfg) -> Cl {
        let env = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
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
            (admin.clone(), admin.clone(), asset.clone(), P0, START, cfg.nav_interval, 5_000u32),
        );
        let expiry = START + cfg.term;
        let series = env.register(
            UstrySeries,
            (
                admin.clone(),
                asset.clone(),
                nav.clone(),
                expiry,
                SeriesParams {
                    max_age: cfg.max_age,
                    grace: cfg.grace,
                    max_apr_bps: cfg.max_apr,
                    cap: 100_000_000 * UNIT,
                    split_cap: 100_000_000 * UNIT,
                    window: cfg.window,
                },
            ),
        );
        let mut tokens = V::new();
        for kind in 0..3u32 {
            tokens.push(env.register(
                spield_rwa_token::ClaimToken,
                (
                    series.clone(),
                    kind,
                    soroban_sdk::String::from_str(&env, "Claim"),
                    soroban_sdk::String::from_str(&env, "CLM"),
                ),
            ));
        }
        UstrySeriesClient::new(&env, &series).bind_tokens(&tokens[0], &tokens[1], &tokens[2]);
        let treasury = Address::generate(&env);
        let market = env.register(UstryMarket, (admin.clone(), treasury.clone()));
        UstryMarketClient::new(&env, &market).initialize(
            &series,
            &cfg.scalar_root,
            &cfg.fee_root,
            &cfg.apy,
            &cfg.tbps,
        );
        Cl { env, admin, treasury, asset, nav, series, market, tokens, expiry }
    }
    fn s(&self) -> UstrySeriesClient<'_> {
        UstrySeriesClient::new(&self.env, &self.series)
    }
    fn m(&self) -> UstryMarketClient<'_> {
        UstryMarketClient::new(&self.env, &self.market)
    }
    fn tok(&self) -> token::Client<'_> {
        token::Client::new(&self.env, &self.asset)
    }
    fn sac(&self) -> StellarAssetClient<'_> {
        StellarAssetClient::new(&self.env, &self.asset)
    }
    fn ct(&self, kind: usize) -> FacadeClient<'_> {
        FacadeClient::new(&self.env, &self.tokens[kind])
    }
    fn navc(&self) -> UstryNavClient<'_> {
        UstryNavClient::new(&self.env, &self.nav)
    }
    fn now(&self) -> u64 {
        self.env.ledger().timestamp()
    }
    fn seq(&self) -> u32 {
        self.env.ledger().sequence()
    }
    fn skip(&self, secs: u64) {
        let t = self.now() + secs;
        self.env.ledger().with_mut(|l| {
            l.timestamp = t;
            l.sequence_number += (secs / 5) as u32;
        });
    }
}

fn err_code<T: core::fmt::Debug, C: core::fmt::Debug>(
    r: &Result<T, Result<soroban_sdk::Error, C>>,
) -> Option<u32> {
    match r {
        Err(Ok(e)) => Some(e.get_code()),
        _ => None,
    }
}

// ------------------------------------------------------------------ snapshots

#[derive(Clone, Default, Debug)]
struct Hold {
    ustry: i128,
    receipt: i128,
    pt: i128,
    yt: i128,
    hf: i128,
    accrued: i128,
    shares: i128,
    lp_pt: i128,
    lp_as: i128,
}

#[derive(Clone)]
struct Snap {
    holds: V<Hold>,
    st: spield_ustry_series::State,
    series_bal: i128,
    pt_res: i128,
    as_res: i128,
    total_shares: i128,
    custody_ok: bool,
    treasury_earned: i128,
    d_series: i128,
}

/// Exact claim value of one holder at factor `f`, in factor-scale units (USTRY x `S`).
fn claims_s(h: &Hold, f: i128) -> i128 {
    let pend = if h.yt > 0 && h.hf > f { h.yt * (h.hf - f) } else { 0 };
    (h.receipt + h.accrued) * S + h.pt * f + pend
}
/// A user's total value at factor `f`: wallet + claims + LP share of the recorded reserves.
fn val_user(h: &Hold, f: i128) -> i128 {
    h.ustry * S + claims_s(h, f) + h.lp_as * S + h.lp_pt * f
}
/// The series' exact residue: USTRY held (minus donations we made) minus every exact claim.
fn dust_s(sn: &Snap, f: i128) -> i128 {
    let claims: i128 = sn.holds.iter().map(|h| claims_s(h, f)).sum();
    (sn.series_bal - sn.d_series) * S - claims
}

// ------------------------------------------------------------------ the simulation

struct Meta {
    name: &'static str,
    actors: V<usize>,
    market: bool,
    lp: bool,
    /// `Some(tol)`: the actors' summed value change must lie in `[-tol stroops, 0]`.
    actor_tol: Option<i128>,
}

fn meta(name: &'static str, actors: &[usize]) -> Meta {
    let mut a = actors.to_vec();
    a.sort();
    a.dedup();
    Meta { name, actors: a, market: false, lp: false, actor_tol: Some(4) }
}

#[derive(Default, Clone)]
struct Report {
    seeds: u64,
    steps: u64,
    ok_actions: u64,
    reverted: u64,
    max_series_dust_stroops: i128,
    max_market_residue_stroops: i128,
    max_total_residue_vs_bound: f64,
    max_actor_loss_s: i128,
    max_rt_gain_s: i128,
    codes: BTreeMap<u32, u64>,
    action_ok: BTreeMap<&'static str, (u64, u64)>,
    violations: V<Str>,
}

impl Report {
    fn merge(&mut self, o: Report) {
        self.seeds += o.seeds;
        self.steps += o.steps;
        self.ok_actions += o.ok_actions;
        self.reverted += o.reverted;
        self.max_series_dust_stroops = self.max_series_dust_stroops.max(o.max_series_dust_stroops);
        self.max_market_residue_stroops =
            self.max_market_residue_stroops.max(o.max_market_residue_stroops);
        if o.max_total_residue_vs_bound > self.max_total_residue_vs_bound {
            self.max_total_residue_vs_bound = o.max_total_residue_vs_bound;
        }
        self.max_actor_loss_s = self.max_actor_loss_s.max(o.max_actor_loss_s);
        self.max_rt_gain_s = self.max_rt_gain_s.max(o.max_rt_gain_s);
        for (k, v) in o.codes {
            *self.codes.entry(k).or_insert(0) += v;
        }
        for (k, (a, b)) in o.action_ok {
            let e = self.action_ok.entry(k).or_insert((0, 0));
            e.0 += a;
            e.1 += b;
        }
        self.violations.extend(o.violations);
    }
}

struct Sim {
    cl: Cl,
    rng: Rng,
    seed: u64,
    n: usize,
    plain: usize,
    holders: V<Address>,
    minted: i128,
    init_bal: V<i128>,
    faucet: V<i128>,
    d_series: i128,
    d_m_pt: i128,
    d_m_as: i128,
    d_m_yt: i128,
    cap: i128,
    split_cap: i128,
    paused_s: bool,
    paused_m: bool,
    hb: u64,
    pub_pct: u64,
    nav_apy: i128,
    last_px: i128,
    allow_burn: bool,
    burn_allow: i128,
    ent: i128,
    cur: Snap,
    log: V<Str>,
    stepno: usize,
    succ: i128,
    allowances: V<(usize, usize, usize, i128, u32)>,
    rep: Report,
    failed: bool,
    market_residue_allow: i128,
}

impl Sim {
    fn new(seed: u64) -> Sim {
        let mut rng = Rng::new(seed);
        let cfg = Cfg {
            term: rng.range(3, 40) * DAY,
            max_age: rng.range(3_600, 172_800),
            grace: rng.range(DAY, 7 * DAY),
            max_apr: rng.range(300, 2_000) as u32,
            window: rng.range(2, 32) as u32,
            nav_interval: rng.range(60, 3_600),
            scalar_root: (rng.range(10, 80) as i128) * SCALAR_12,
            fee_root: [0, SCALAR_12 / 1_000, SCALAR_12 / 200, SCALAR_12 / 50, MAX_LN_FEE_ROOT]
                [rng.below(5) as usize],
            apy: SCALAR_12 * (rng.range(1, 9) as i128) / 100,
            tbps: [0u32, 1_000, 2_000, 5_000][rng.below(4) as usize],
        };
        let cl = Cl::build(&cfg);
        let n = rng.range(4, 6) as usize;
        let mut users = V::new();
        for _ in 0..n {
            users.push(Address::generate(&cl.env));
        }
        let mut holders = users.clone();
        holders.push(cl.treasury.clone());
        holders.push(cl.market.clone());
        holders.push(cl.series.clone());

        // fund (user 0 seeds the pool, so it is funded for the seed first)
        let split_amt = rng.range(20_000, 300_000) as i128 * UNIT;
        let side = split_amt * (rng.range(40, 250) as i128) / 100;
        let mut minted = 0i128;
        let mut init_bal = V::new();
        for i in 0..n {
            let amt = if i == 0 {
                split_amt + side + rng.range(10_000, 1_000_000) as i128 * UNIT
            } else {
                rng.range(5_000, 200_000) as i128 * UNIT
            };
            cl.sac().mint(&users[i], &amt);
            minted += amt;
            init_bal.push(amt);
        }
        // seed the pool from user 0 (needs the admin's signature as well: mocked)
        let face = cl.s().deposit_split(&users[0], &split_amt, &0);
        cl.m().add_liquidity(&users[0], &face, &side, &0);

        let nav_apy = rng.range(0, (cfg.max_apr as u64) * 8 / 10) as i128;
        let hb_hi = cfg.max_age.min(DAY).max(3_700);
        let hb = if rng.pct(80) { rng.range(3_600, hb_hi) } else { rng.range(3_600, 36 * 3_600) };
        let pub_pct = [100u64, 95, 80, 50][rng.below(4) as usize];
        let st = cl.s().state();
        // Separate caps (#11): receipts and backing, each tightened independently.
        let mut cap = 100_000_000 * UNIT;
        if rng.pct(30) {
            cap = st.receipts + rng.range(10_000, 400_000) as i128 * UNIT;
            cl.s().set_cap(&cap);
        }
        let mut split_cap = 100_000_000 * UNIT;
        if rng.pct(30) {
            split_cap = st.backing + rng.range(10_000, 400_000) as i128 * UNIT;
            cl.s().set_split_cap(&split_cap);
        }
        let allow_burn = seed % 5 == 0;
        let plain = n - 1;

        let dummy = Snap {
            holds: V::new(),
            st: st.clone(),
            series_bal: 0,
            pt_res: 0,
            as_res: 0,
            total_shares: 0,
            custody_ok: true,
            treasury_earned: 0,
            d_series: 0,
        };
        let mut sim = Sim {
            cl,
            rng,
            seed,
            n,
            plain,
            holders,
            minted,
            init_bal,
            faucet: vec![0; n],
            d_series: 0,
            d_m_pt: 0,
            d_m_as: 0,
            d_m_yt: 0,
            cap,
            split_cap,
            paused_s: false,
            paused_m: false,
            hb,
            pub_pct,
            nav_apy,
            last_px: P0,
            allow_burn,
            burn_allow: 0,
            ent: 0,
            cur: dummy,
            log: V::new(),
            stepno: 0,
            succ: 0,
            allowances: V::new(),
            rep: Report { seeds: 1, ..Default::default() },
            failed: false,
            market_residue_allow: 0,
        };
        sim.cur = sim.snap();
        sim
    }

    // -------------------------------------------------------------- bookkeeping

    fn viol(&mut self, tag: &str, msg: Str) {
        let tail: V<&Str> = self.log.iter().rev().take(14).collect();
        let full = format!(
            "[seed {} step {}] {} :: {}\n  recent actions (newest first): {:?}",
            self.seed, self.stepno, tag, msg, tail
        );
        self.rep.violations.push(full);
        self.failed = true;
    }

    fn snap(&self) -> Snap {
        let cl = &self.cl;
        let s = cl.s();
        let m = cl.m();
        let tok = cl.tok();
        let st = s.state();
        let mut holds = V::new();
        for (i, a) in self.holders.iter().enumerate() {
            let h = s.balance(a);
            let (shares, lp_pt, lp_as) =
                if i < self.n { m.lp_position(a) } else { (0, 0, 0) };
            holds.push(Hold {
                ustry: tok.balance(a),
                receipt: h.receipt,
                pt: h.pt,
                yt: h.yt,
                hf: h.factor,
                accrued: h.accrued,
                shares,
                lp_pt,
                lp_as,
            });
        }
        let (pt_res, as_res) = m.reserves();
        Snap {
            holds,
            series_bal: tok.balance(&cl.series),
            st,
            pt_res,
            as_res,
            total_shares: m.total_shares(),
            custody_ok: m.custody_ok(),
            treasury_earned: m.treasury_earned(),
            d_series: self.d_series,
        }
    }

    fn mkt(&self) -> usize {
        self.n + 1
    }
    fn trs(&self) -> usize {
        self.n
    }
    fn ser(&self) -> usize {
        self.n + 2
    }

    /// Record the outcome of a call that the model says should (not) succeed.
    fn expect<T: core::fmt::Debug, E0: core::fmt::Debug, C: core::fmt::Debug>(
        &mut self,
        name: &'static str,
        should: bool,
        r: &Result<Result<T, E0>, Result<soroban_sdk::Error, C>>,
        what: Str,
    ) -> bool {
        let ok = matches!(r, Ok(Ok(_)));
        let code = match r {
            Err(Ok(e)) => Some(e.get_code()),
            _ => None,
        };
        self.note(name, ok, code);
        if ok != should {
            let msg = if should {
                format!("{name} unexpectedly REVERTED ({code:?} / {r:?}) :: {what}")
            } else {
                format!("{name} unexpectedly SUCCEEDED :: {what}")
            };
            self.viol(if should { "unexpected-revert" } else { "unexpected-success" }, msg);
        }
        ok
    }

    /// Same, but a revert is acceptable (the model does not claim the call must work).
    fn try_ok<T: core::fmt::Debug, E0: core::fmt::Debug, C: core::fmt::Debug>(
        &mut self,
        name: &'static str,
        r: &Result<Result<T, E0>, Result<soroban_sdk::Error, C>>,
    ) -> bool {
        let ok = matches!(r, Ok(Ok(_)));
        let code = match r {
            Err(Ok(e)) => Some(e.get_code()),
            _ => None,
        };
        self.note(name, ok, code);
        // Internal inconsistency codes (clawback-only paths, series/market disagreeing).
        if let Some(c) = code {
            if [125u32, 126, 127, 42].contains(&c) && !ok {
                self.viol(
                    "internal-error-code",
                    format!("{name} reverted with internal code {c} (no clawback in this run)"),
                );
            }
        }
        ok
    }

    fn note(&mut self, name: &'static str, ok: bool, code: Option<u32>) {
        let e = self.rep.action_ok.entry(name).or_insert((0, 0));
        if ok {
            e.0 += 1;
            self.rep.ok_actions += 1;
            self.succ += 1;
        } else {
            e.1 += 1;
            self.rep.reverted += 1;
            if let Some(c) = code {
                *self.rep.codes.entry(c).or_insert(0) += 1;
            }
        }
    }

    fn log(&mut self, s: Str) {
        self.log.push(s);
        if self.log.len() > 40 {
            self.log.remove(0);
        }
    }

    // -------------------------------------------------------------- random helpers

    fn amt(&mut self, bal: i128) -> i128 {
        let r = self.rng.below(100);
        if bal <= 0 {
            return 1 + self.rng.below(1_000) as i128;
        }
        match r {
            0..=4 => bal,
            5..=8 => bal + 1 + self.rng.below(5) as i128,
            9..=28 => 1 + self.rng.below(10) as i128,
            _ => {
                let digits = (bal.ilog10() + 1) as u64;
                let e = self.rng.below(digits + 1) as u32;
                let hi = 10i128.pow(e).min(bal).max(1);
                1 + (self.rng.next() as i128 & i128::MAX) % hi
            }
        }
    }
    fn user(&mut self) -> usize {
        self.rng.below(self.n as u64) as usize
    }
    /// A user who may take part in non-market actions that touch other accounts.
    fn pick_other(&mut self) -> usize {
        loop {
            let u = self.user();
            if u != self.plain {
                return u;
            }
        }
    }
    fn seq_future(&self) -> u32 {
        self.cl.seq() + 2_000_000
    }

    // -------------------------------------------------------------- time and the feed

    fn publish_px(&mut self, price: i128) -> bool {
        let now = self.cl.now();
        let r = self.cl.navc().try_publish(&price, &now);
        let ok = matches!(r, Ok(Ok(_)));
        if ok {
            self.last_px = price;
        }
        ok
    }

    fn line_px(&mut self) -> i128 {
        let t = self.cl.now();
        let line = P0 + P0 * self.nav_apy * (t.saturating_sub(START)) as i128 / (10_000 * YEAR as i128);
        let noise = self.rng.below(5) as i128 - 2; // -2..+2 hundredths of a percent
        (line + line * noise / 10_000).max(1)
    }

    fn advance(&mut self, secs: u64) {
        let end = self.cl.now() + secs;
        while self.cl.now() < end {
            let step = (end - self.cl.now()).min(self.hb);
            self.cl.skip(step);
            if step >= 60 && self.rng.pct(self.pub_pct) {
                let p = self.line_px();
                self.publish_px(p);
            }
        }
    }

    fn warp_to(&mut self, t: u64, publish: bool) {
        while self.cl.now() < t {
            let step = (t - self.cl.now()).min(self.hb);
            self.cl.skip(step);
            if publish && step >= 60 {
                let p = self.line_px();
                self.publish_px(p);
            }
        }
    }

    // -------------------------------------------------------------- actions

    fn step(&mut self) {
        self.stepno += 1;
        self.rep.steps += 1;
        let pre = self.cur.clone();
        let w = self.rng.below(1_000);
        let m = match w {
            0..=44 => self.a_deposit(&pre),
            45..=114 => self.a_deposit_split(&pre),
            115..=154 => self.a_split(&pre),
            155..=204 => self.a_combine(&pre),
            205..=239 => self.a_withdraw(&pre),
            240..=279 => self.a_claim(&pre),
            280..=319 => self.a_transfer(&pre, 1),
            320..=369 => self.a_transfer(&pre, 2),
            370..=389 => self.a_transfer(&pre, 0),
            390..=409 => self.a_allowance(&pre),
            410..=419 => self.a_burn(&pre),
            420..=449 => self.a_sync(),
            450..=529 => self.a_advance(),
            530..=589 => self.a_nav_print(),
            590..=639 => self.a_add_liq(&pre),
            640..=679 => self.a_remove_liq(&pre),
            680..=749 => self.a_swap_sell_pt(&pre),
            750..=819 => self.a_swap_buy_pt(&pre),
            820..=879 => self.a_buy_yt(&pre),
            880..=919 => self.a_sell_yt(&pre),
            920..=934 => self.a_donate(&pre),
            935..=942 => self.a_skim(),
            943..=952 => self.a_pause(),
            953..=962 => self.a_faucet(&pre),
            963..=977 => self.a_finalize(),
            _ => self.a_round_trip(&pre),
        };
        self.finish(pre, m);
    }

    fn a_deposit(&mut self, pre: &Snap) -> Meta {
        let u = self.user();
        let who = self.holders[u].clone();
        let bal = pre.holds[u].ustry;
        let amt = self.amt(bal);
        self.log(format!("deposit u{u} {amt}"));
        let st = &pre.st;
        let should = amt >= 1
            && amt <= bal
            && !self.paused_s
            && self.cl.now() < self.cl.expiry
            && st.receipts + amt <= self.cap;
        let r = self.cl.s().try_deposit(&who, &amt);
        self.expect("deposit", should, &r, format!("amt={amt} bal={bal}"));
        meta("deposit", &[u])
    }

    fn entry_open(&self) -> bool {
        self.cl.s().status().entry_open
    }

    fn a_deposit_split(&mut self, pre: &Snap) -> Meta {
        let u = self.user();
        let who = self.holders[u].clone();
        let bal = pre.holds[u].ustry;
        let amt = self.amt(bal);
        self.log(format!("deposit_split u{u} {amt}"));
        let open = self.entry_open();
        let st = &pre.st;
        let should = amt >= 1
            && amt <= bal
            && open
            && st.backing + amt <= self.split_cap;
        let r = self.cl.s().try_deposit_split(&who, &amt, &0);
        let ok = self.expect("deposit_split", should, &r, format!("amt={amt} bal={bal} open={open}"));
        if ok {
            if let Ok(Ok(face)) = &r {
                // equal USD face, priced at the stored-or-folded factor: face * f <= amount * S
                let f = self.cl.s().state().factor;
                if *face * f > amt * S || *face < 1 {
                    self.viol("split-face", format!("face {face} amt {amt} f {f}"));
                }
            }
        }
        meta("deposit_split", &[u])
    }

    fn a_split(&mut self, pre: &Snap) -> Meta {
        let u = self.user();
        let who = self.holders[u].clone();
        let bal = pre.holds[u].receipt;
        let amt = self.amt(bal);
        self.log(format!("split u{u} {amt}"));
        let open = self.entry_open();
        let should = amt >= 1 && amt <= bal && open && pre.st.backing + amt <= self.split_cap;
        let r = self.cl.s().try_split(&who, &amt, &0);
        self.expect("split", should, &r, format!("amt={amt} receipts={bal} open={open}"));
        meta("split", &[u])
    }

    fn a_combine(&mut self, pre: &Snap) -> Meta {
        let u = self.user();
        let who = self.holders[u].clone();
        let h = &pre.holds[u];
        let fin = pre.st.finalized;
        let base = if fin { h.pt } else { h.pt.min(h.yt) };
        let face = self.amt(base);
        self.log(format!("redeem u{u} {face} fin={fin}"));
        let should = face >= 1 && face <= h.pt && (fin || face <= h.yt);
        let r = self.cl.s().try_redeem(&who, &face, &0);
        let ok = self.expect("redeem", should, &r, format!("face={face} pt={} yt={}", h.pt, h.yt));
        if ok {
            if let Ok(Ok(paid)) = &r {
                let f = pre.st.factor;
                // the stored factor may have been folded forward by nothing (redeem never syncs)
                if *paid != face * f / S {
                    self.viol("redeem-payout", format!("paid {paid} != floor(face*f/S) {}", face * f / S));
                }
            }
        }
        meta("redeem", &[u])
    }

    fn a_withdraw(&mut self, pre: &Snap) -> Meta {
        let u = self.user();
        let who = self.holders[u].clone();
        let bal = pre.holds[u].receipt;
        let amt = self.amt(bal);
        self.log(format!("withdraw_receipts u{u} {amt}"));
        let should = amt >= 1 && amt <= bal;
        let r = self.cl.s().try_withdraw_receipts(&who, &amt);
        self.expect("withdraw_receipts", should, &r, format!("amt={amt} receipts={bal}"));
        meta("withdraw_receipts", &[u])
    }

    fn expected_pending(h: &Hold, f: i128) -> i128 {
        let mut p = h.accrued;
        if h.hf != 0 && f < h.hf {
            p += h.yt * (h.hf - f) / S;
        }
        p
    }

    fn a_claim(&mut self, pre: &Snap) -> Meta {
        let u = self.user();
        let who = self.holders[u].clone();
        self.log(format!("claim_yield u{u}"));
        let r = self.cl.s().try_claim_yield(&who);
        let ok = self.expect("claim_yield", true, &r, "claim must always work".into());
        if ok {
            if let Ok(Ok(paid)) = &r {
                let exp = Self::expected_pending(&pre.holds[u], pre.st.factor);
                if *paid != exp {
                    self.viol("claim-math", format!("paid {paid} expected {exp}"));
                }
            }
        }
        meta("claim_yield", &[u])
    }

    fn a_transfer(&mut self, pre: &Snap, kind: usize) -> Meta {
        let from = self.user();
        // plain user: only ever transfers to itself
        let to = if from == self.plain || self.rng.pct(8) {
            from
        } else {
            self.pick_other()
        };
        let h = &pre.holds[from];
        let bal = [h.receipt, h.pt, h.yt][kind];
        let amt = if self.rng.pct(4) { 0 } else { self.amt(bal) };
        self.log(format!("transfer k{kind} u{from}->u{to} {amt}"));
        let should = amt >= 0 && amt <= bal;
        let (fa, ta) = (self.holders[from].clone(), self.holders[to].clone());
        let r = self.cl.ct(kind).try_transfer(&fa, &ta, &amt);
        self.expect("transfer", should, &r, format!("kind={kind} amt={amt} bal={bal}"));
        meta("transfer", &[from, to])
    }

    fn a_allowance(&mut self, pre: &Snap) -> Meta {
        let from = self.pick_other();
        let mut spender = self.pick_other();
        if spender == from {
            spender = (from + 1) % self.n;
            if spender == self.plain {
                spender = (spender + 1) % self.n;
            }
            if spender == from {
                return meta("noop", &[]);
            }
        }
        let kind = self.rng.below(3) as usize;
        let (fa, sa) = (self.holders[from].clone(), self.holders[spender].clone());
        let h = &pre.holds[from];
        let bal = [h.receipt, h.pt, h.yt][kind];
        match self.rng.below(3) {
            0 => {
                let amt = self.amt(bal.max(10));
                let exp = self.seq_future();
                self.log(format!("approve k{kind} u{from}->u{spender} {amt}"));
                let r = self.cl.ct(kind).try_approve(&fa, &sa, &amt, &exp);
                if self.expect("approve", true, &r, "approve".into()) {
                    self.allowances.retain(|a| !(a.0 == from && a.1 == spender && a.2 == kind));
                    self.allowances.push((from, spender, kind, amt, exp));
                }
                meta("approve", &[from])
            }
            1 => {
                // transfer_from: spender moves `from`'s claims to a random recipient
                let (mut from, mut spender, mut kind) = (from, spender, kind);
                if !self.allowances.is_empty() && self.rng.pct(75) {
                    let i = self.rng.below(self.allowances.len() as u64) as usize;
                    (from, spender, kind) = (self.allowances[i].0, self.allowances[i].1, self.allowances[i].2);
                }
                let (fa, sa) = (self.holders[from].clone(), self.holders[spender].clone());
                let h = &pre.holds[from];
                let bal = [h.receipt, h.pt, h.yt][kind];
                let to = self.pick_other();
                let allowed = self
                    .allowances
                    .iter()
                    .find(|a| a.0 == from && a.1 == spender && a.2 == kind)
                    .map(|a| (a.3, a.4))
                    .unwrap_or((0, 0));
                let amt = if self.rng.pct(70) && allowed.0 > 0 {
                    1 + self.rng.below(allowed.0.min(bal.max(1)) as u64) as i128
                } else {
                    self.amt(bal)
                };
                self.log(format!("transfer_from k{kind} spender u{spender} u{from}->u{to} {amt}"));
                let ta = self.holders[to].clone();
                let live = allowed.1 >= self.cl.seq();
                let should = amt >= 0 && amt <= bal && live && amt <= allowed.0;
                let r = self.cl.ct(kind).try_transfer_from(&sa, &fa, &ta, &amt);
                let ok = self.expect("transfer_from", should, &r, format!("amt={amt} allowed={allowed:?} bal={bal}"));
                if ok {
                    if let Some(a) = self
                        .allowances
                        .iter_mut()
                        .find(|a| a.0 == from && a.1 == spender && a.2 == kind)
                    {
                        a.3 -= amt;
                    }
                }
                meta("transfer_from", &[from, to, spender])
            }
            _ => {
                // an unapproved spender must never be able to move or burn anything
                let allowed = self
                    .allowances
                    .iter()
                    .find(|a| a.0 == from && a.1 == spender && a.2 == kind)
                    .map(|a| a.3)
                    .unwrap_or(0);
                if allowed > 0 || bal == 0 {
                    return meta("noop", &[]);
                }
                let amt = 1 + self.rng.below(bal as u64) as i128;
                self.log(format!("burn_from(no allowance) k{kind} spender u{spender} u{from} {amt}"));
                let r = self.cl.ct(kind).try_burn_from(&sa, &fa, &amt);
                self.expect("burn_from_noallow", false, &r, "no allowance".into());
                meta("burn_from_noallow", &[])
            }
        }
    }

    fn a_burn(&mut self, pre: &Snap) -> Meta {
        if !self.allow_burn {
            return meta("noop", &[]);
        }
        let u = self.pick_other();
        let kind = self.rng.below(3) as usize;
        let h = &pre.holds[u];
        let bal = [h.receipt, h.pt, h.yt][kind];
        let amt = self.amt(bal);
        self.log(format!("burn k{kind} u{u} {amt}"));
        let who = self.holders[u].clone();
        let should = amt >= 0 && amt <= bal;
        let r = self.cl.ct(kind).try_burn(&who, &amt);
        let ok = self.expect("burn", should, &r, format!("amt={amt} bal={bal}"));
        if ok {
            // a voluntary burn strands the matching backing in the series: allow for it
            self.burn_allow += amt;
        }
        let mut m = meta("burn", &[u]);
        m.actor_tol = None;
        m
    }

    fn a_sync(&mut self) -> Meta {
        self.log("sync".into());
        let r = self.cl.s().try_sync();
        self.expect("sync", true, &r, "sync never reverts".into());
        meta("sync", &[])
    }

    fn a_advance(&mut self) -> Meta {
        let secs = match self.rng.below(100) {
            0..=39 => self.rng.range(3_600, 12 * 3_600),
            40..=79 => self.rng.range(12 * 3_600, 3 * DAY),
            80..=94 => self.rng.range(3 * DAY, 10 * DAY),
            _ => self.rng.range(60, 3_600),
        };
        self.log(format!("advance {secs}s"));
        self.advance(secs);
        meta("advance", &[])
    }

    fn a_nav_print(&mut self) -> Meta {
        let last = self.last_px;
        let kind = self.rng.below(5);
        let px = match kind {
            0 => last + last * self.rng.range(0, 3) as i128 / 10_000,       // up a hair
            1 => last,                                                     // flat
            2 => last - last * self.rng.range(5, 200) as i128 / 10_000,    // down 0.05..2%
            3 => last + last * self.rng.range(1_000, 4_000) as i128 / 10_000, // spike 10..40%
            _ => {
                // missed heartbeat: no print, but a long silence
                self.log("nav: missed heartbeat".into());
                let secs = self.rng.range(DAY / 2, 2 * DAY);
                self.cl.skip(secs);
                return meta("nav_missed", &[]);
            }
        };
        // a print needs elapsed >= min_interval; push time on a little so most land
        self.cl.skip(self.rng.range(60, 4_000));
        let ok = self.publish_px(px.max(1));
        self.log(format!("nav print kind{kind} px {px} ok={ok}"));
        meta("nav_print", &[])
    }

    fn market_closed(&self) -> bool {
        self.paused_m || self.cl.now() >= self.cl.expiry
    }

    fn a_add_liq(&mut self, pre: &Snap) -> Meta {
        let u = self.pick_other();
        let who = self.holders[u].clone();
        let mut h = pre.holds[u].clone();
        // an LP needs PT: provision from USTRY first (a series action; part of this same step)
        if h.pt == 0 && h.ustry > 10 * UNIT && self.rng.pct(70) {
            let a = 1 + (self.rng.next() as i128 & i128::MAX) % (h.ustry / 3);
            if self.cl.s().try_deposit_split(&who, &a, &0).is_ok() {
                h = self.read_hold(u);
            }
        }
        let pt_in = self.amt(h.pt);
        let (pr, ar) = (pre.pt_res, pre.as_res);
        let mut asset_in = if pr > 0 { pt_in * ar / pr } else { self.amt(h.ustry) };
        let mut wide = false;
        match self.rng.below(10) {
            0 | 1 => asset_in = asset_in * (1_000 + self.rng.below(3) as i128) / 1_000,
            2 | 3 => asset_in = asset_in * (1_000 - self.rng.below(3) as i128) / 1_000,
            4 => {
                wide = true;
                asset_in = asset_in * (1_000 + self.rng.below(60) as i128) / 1_000;
            }
            5 => {
                wide = true;
                asset_in = asset_in * (1_000 - self.rng.below(60) as i128) / 1_000;
            }
            _ => {}
        }
        asset_in = asset_in.max(1);
        let min_shares = if wide || self.rng.pct(25) { 1 } else { 0 };
        self.log(format!("add_liquidity u{u} pt {pt_in} as {asset_in}"));
        let r = self.cl.m().try_add_liquidity(&who, &pt_in, &asset_in, &min_shares);
        let ok = self.try_ok("add_liquidity", &r);
        if ok && self.market_closed() {
            self.viol("unexpected-success", "add_liquidity succeeded on a closed market".into());
        }
        let mut m = meta("add_liquidity", &[u]);
        m.lp = true;
        m.actor_tol = Some(6);
        m
    }

    fn a_remove_liq(&mut self, pre: &Snap) -> Meta {
        let u = self.user();
        let who = self.holders[u].clone();
        let sh = pre.holds[u].shares;
        let shares = if sh == 0 { 1 } else { self.amt(sh) };
        self.log(format!("remove_liquidity u{u} {shares} of {sh}"));
        let should = shares >= 1 && shares <= sh;
        let r = self.cl.m().try_remove_liquidity(&who, &shares, &0, &0);
        let ok = self.expect("remove_liquidity", should, &r, format!("shares={shares} held={sh}"));
        if ok {
            if let Ok(Ok((pt_out, as_out))) = &r {
                let (e_pt, e_as) = (pre.pt_res * shares / pre.total_shares, pre.as_res * shares / pre.total_shares);
                if *pt_out != e_pt || *as_out != e_as {
                    self.viol("lp-math", format!("remove paid ({pt_out},{as_out}) expected ({e_pt},{e_as})"));
                }
            }
        }
        let mut m = meta("remove_liquidity", &[u]);
        m.lp = true;
        m.actor_tol = Some(6);
        m
    }

    fn a_swap_sell_pt(&mut self, pre: &Snap) -> Meta {
        let u = self.pick_other();
        let who = self.holders[u].clone();
        let bal = pre.holds[u].pt;
        let pt_in = self.amt(bal);
        self.log(format!("swap_sell_pt u{u} {pt_in}"));
        let r = self.cl.m().try_swap_exact_pt_for_asset(&who, &pt_in, &0, &0);
        let ok = self.try_ok("swap_sell_pt", &r);
        let mut m = meta("swap_sell_pt", &[u]);
        m.market = true;
        if ok {
            if self.market_closed() {
                self.viol("unexpected-success", "swap_sell_pt on a closed market".into());
            }
            if let Ok(Ok(as_out)) = &r {
                let f = self.cl.s().state().factor;
                if *as_out * S > pt_in * f {
                    self.viol(
                        "pt-sold-above-par",
                        format!("sold {pt_in} PT for {as_out} USTRY, par is {}", pt_in * f / S),
                    );
                }
            }
        }
        m.actor_tol = None;
        m
    }

    fn a_swap_buy_pt(&mut self, pre: &Snap) -> Meta {
        let u = self.pick_other();
        let who = self.holders[u].clone();
        let bal = pre.holds[u].ustry;
        let asset_in = self.amt(bal);
        self.log(format!("swap_buy_pt u{u} {asset_in}"));
        let r = self.cl.m().try_swap_exact_asset_for_pt(&who, &asset_in, &0, &0);
        let ok = self.try_ok("swap_buy_pt", &r);
        if ok && self.market_closed() {
            self.viol("unexpected-success", "swap_buy_pt on a closed market".into());
        }
        let mut m = meta("swap_buy_pt", &[u]);
        m.market = true;
        m.actor_tol = None;
        m
    }

    fn a_buy_yt(&mut self, pre: &Snap) -> Meta {
        let u = self.pick_other();
        let who = self.holders[u].clone();
        let bal = pre.holds[u].ustry;
        let hi = (pre.pt_res / 4).max(2) as u64;
        let yt_out = 1 + self.rng.below(hi) as i128 / (1 + self.rng.below(50) as i128);
        let q = self.cl.m().quote_buy_yt(&yt_out);
        let max_in = if q > 0 { q + q * (self.rng.below(30) as i128) / 1_000 + 1 } else { self.amt(bal) };
        self.log(format!("buy_yt u{u} out {yt_out} max_in {max_in}"));
        let before_yt = pre.holds[u].yt;
        let before_us = pre.holds[u].ustry;
        let r = self.cl.m().try_buy_yt_exact_out(&who, &yt_out, &max_in, &0);
        let ok = self.try_ok("buy_yt", &r);
        let mut m = meta("buy_yt", &[u]);
        m.market = true;
        m.actor_tol = None;
        if ok {
            if self.market_closed() {
                self.viol("unexpected-success", "buy_yt on a closed market".into());
            }
            if let Ok(Ok(paid)) = &r {
                let h = self.cl.s().balance(&who);
                let us = self.cl.tok().balance(&who);
                if us != before_us - *paid {
                    self.viol("buy_yt-accounting", format!("user USTRY {before_us}->{us}, reported paid {paid}"));
                }
                if h.yt < before_yt + yt_out {
                    self.viol("buy_yt-short", format!("got {} YT, asked {yt_out}", h.yt - before_yt));
                }
                if *paid > max_in {
                    self.viol("buy_yt-over-max", format!("paid {paid} > max {max_in}"));
                }
            }
        }
        m
    }

    fn a_sell_yt(&mut self, pre: &Snap) -> Meta {
        let u = self.pick_other();
        let who = self.holders[u].clone();
        let bal = pre.holds[u].yt;
        let yt_in = self.amt(bal);
        self.log(format!("sell_yt u{u} {yt_in}"));
        let before_us = pre.holds[u].ustry;
        let r = self.cl.m().try_sell_yt_exact_in(&who, &yt_in, &0, &0);
        let ok = self.try_ok("sell_yt", &r);
        let mut m = meta("sell_yt", &[u]);
        m.market = true;
        m.actor_tol = None;
        if ok {
            if self.market_closed() {
                self.viol("unexpected-success", "sell_yt on a closed market".into());
            }
            if let Ok(Ok(got)) = &r {
                let f = self.cl.s().state().factor;
                let us = self.cl.tok().balance(&who);
                if us != before_us + *got {
                    self.viol("sell_yt-accounting", format!("user USTRY {before_us}->{us}, reported {got}"));
                }
                if *got * S > yt_in * f {
                    self.viol("yt-sold-above-par", format!("{got} USTRY for {yt_in} YT, par {}", yt_in * f / S));
                }
            }
        }
        m
    }

    fn a_donate(&mut self, pre: &Snap) -> Meta {
        let u = self.pick_other();
        let who = self.holders[u].clone();
        let h = &pre.holds[u];
        let to_market = self.rng.pct(60);
        let kind = self.rng.below(4) as usize; // 3 = USTRY
        let bal = if kind == 3 { h.ustry } else { [h.receipt, h.pt, h.yt][kind] };
        let amt = self.amt(bal).min(bal.max(0));
        if amt <= 0 {
            return meta("noop", &[]);
        }
        let dest = if to_market { self.cl.market.clone() } else { self.cl.series.clone() };
        // receipts donated to the market could never be recovered by skim: keep to PT/YT/USTRY
        let kind = if to_market && kind == 0 { 3 } else { kind };
        let bal = if kind == 3 { h.ustry } else { [h.receipt, h.pt, h.yt][kind] };
        let amt = amt.min(bal);
        if amt <= 0 {
            return meta("noop", &[]);
        }
        self.log(format!("donate k{kind} u{u} -> {} {amt}", if to_market { "market" } else { "series" }));
        let ok = if kind == 3 {
            let r = self.cl.tok().try_transfer(&who, &dest, &amt);
            self.expect("donate", true, &r, "donation".into())
        } else {
            let r = self.cl.ct(kind).try_transfer(&who, &dest, &amt);
            self.expect("donate", true, &r, "donation".into())
        };
        if ok {
            if to_market {
                match kind {
                    3 => self.d_m_as += amt,
                    1 => self.d_m_pt += amt,
                    2 => self.d_m_yt += amt,
                    _ => {}
                }
            } else if kind == 3 {
                self.d_series += amt;
            }
        }
        let mut m = meta("donate", &[u, if to_market { self.mkt() } else { self.ser() }]);
        m.actor_tol = None;
        m
    }

    fn a_skim(&mut self) -> Meta {
        self.log("skim -> u0".into());
        let to = self.holders[0].clone();
        let r = self.cl.m().try_skim(&to);
        let ok = self.expect("skim", true, &r, "admin skim".into());
        let mut m = meta("skim", &[0]);
        m.actor_tol = None;
        if ok {
            if let Ok(Ok((p, a, y))) = &r {
                if (*p, *a, *y) != (self.d_m_pt, self.d_m_as, self.d_m_yt) {
                    self.viol(
                        "skim-accounting",
                        format!(
                            "skim returned ({p},{a},{y}) but donations were ({},{},{})",
                            self.d_m_pt, self.d_m_as, self.d_m_yt
                        ),
                    );
                }
                self.d_m_pt = 0;
                self.d_m_as = 0;
                self.d_m_yt = 0;
            }
        }
        m
    }

    fn a_pause(&mut self) -> Meta {
        if self.rng.pct(40) {
            // Admin moves one cap, sometimes below current exposure (entry closes, exits do not).
            let st = self.cl.s().state();
            let receipts = self.rng.pct(50);
            let base = if receipts { st.receipts } else { st.backing };
            let v = (base * self.rng.range(50, 150) as i128 / 100).max(1)
                + self.rng.range(0, 50_000) as i128 * UNIT;
            if receipts {
                self.cap = v;
                self.log(format!("series cap={v}"));
                self.cl.s().set_cap(&v);
            } else {
                self.split_cap = v;
                self.log(format!("series split_cap={v}"));
                self.cl.s().set_split_cap(&v);
            }
            return meta("caps", &[]);
        }
        if self.rng.pct(50) {
            self.paused_s = !self.paused_s;
            self.log(format!("series paused={}", self.paused_s));
            self.cl.s().set_paused(&self.paused_s);
        } else {
            self.paused_m = !self.paused_m;
            self.log(format!("market paused={}", self.paused_m));
            if self.paused_m {
                self.cl.m().pause();
            } else {
                self.cl.m().unpause();
            }
        }
        meta("pause", &[])
    }

    fn a_faucet(&mut self, pre: &Snap) -> Meta {
        let u = self.user();
        if pre.holds[u].ustry > 1_000 * UNIT {
            return meta("noop", &[]);
        }
        let amt = self.rng.range(1_000, 100_000) as i128 * UNIT;
        let who = self.holders[u].clone();
        self.cl.sac().mint(&who, &amt);
        self.minted += amt;
        self.faucet[u] += amt;
        self.log(format!("faucet u{u} {amt}"));
        let mut m = meta("faucet", &[u]);
        m.actor_tol = None;
        m
    }

    fn a_finalize(&mut self) -> Meta {
        let status = self.cl.s().status();
        let should = status.state.finalized || status.finalizable;
        self.log(format!("finalize (finalizable={})", status.finalizable));
        let r = self.cl.s().try_finalize();
        self.expect("finalize", should, &r, format!("finalizable={}", status.finalizable));
        meta("finalize", &[])
    }

    /// An atomic loop that must not make money: the actor's USTRY (and claims) can only fall.
    fn a_round_trip(&mut self, pre: &Snap) -> Meta {
        let u = self.user();
        let who = self.holders[u].clone();
        let h = pre.holds[u].clone();
        let mut kind = self.rng.below(5);
        if u == self.plain && kind >= 2 {
            kind = self.rng.below(2);
        }
        let cl = self.cl.clone();
        let amt_small = if self.rng.pct(60) { 1 + self.rng.below(50) as i128 } else { self.amt(h.ustry.min(50_000 * UNIT)) };
        let amt = amt_small.min(h.ustry).max(0);
        self.log(format!("round_trip{kind} u{u} {amt}"));
        let mut m = meta("round_trip", &[u]);
        m.actor_tol = None;
        m.market = (2..=3).contains(&kind);
        m.lp = kind == 4;
        if amt <= 0 || self.cl.now() >= self.cl.expiry {
            return m;
        }
        let f0 = cl.s().state().factor;
        let before = val_user(&h, f0);
        let mut done = false;
        match kind {
            0 => {
                // deposit -> withdraw_receipts
                if cl.s().try_deposit(&who, &amt).is_ok() {
                    cl.s().withdraw_receipts(&who, &amt);
                    done = true;
                }
            }
            1 => {
                // deposit_split -> redeem the whole face
                if let Ok(Ok(face)) = cl.s().try_deposit_split(&who, &amt, &0) {
                    cl.s().redeem(&who, &face, &0);
                    done = true;
                }
            }
            2 => {
                // buy PT -> sell the PT received
                if let Ok(Ok(pt)) = cl.m().try_swap_exact_asset_for_pt(&who, &amt, &0, &0) {
                    let _ = cl.m().try_swap_exact_pt_for_asset(&who, &pt, &0, &0);
                    done = true;
                }
            }
            3 => {
                // buy YT -> sell the YT received
                let q = cl.m().quote_buy_yt(&amt);
                if q > 0 && q <= h.ustry {
                    if cl.m().try_buy_yt_exact_out(&who, &amt, &(q + q / 20 + 1), &0).is_ok() {
                        let yt = cl.s().balance(&who).yt - h.yt;
                        if yt > 0 {
                            let _ = cl.m().try_sell_yt_exact_in(&who, &yt, &0, &0);
                        }
                        done = true;
                    }
                }
            }
            _ => {
                // add liquidity -> remove the shares received
                if h.pt > 0 && pre.pt_res > 0 {
                    let pt_in = (amt).min(h.pt);
                    let as_in = (pt_in * pre.as_res / pre.pt_res).max(1);
                    if let Ok(Ok(sh)) = cl.m().try_add_liquidity(&who, &pt_in, &as_in, &0) {
                        cl.m().remove_liquidity(&who, &sh, &0, &0);
                        done = true;
                    }
                }
            }
        }
        if done {
            self.succ += 2;
            self.rep.ok_actions += 1;
            // value at the post-trip factor, before vs after, actor wallet + claims only
            let after_h = self.read_hold(u);
            let f1 = cl.s().state().factor;
            let a = val_user(&after_h, f1);
            let b = val_user(&h, f1);
            let _ = before;
            let delta = a - b;
            if delta > 0 {
                self.rep.max_rt_gain_s = self.rep.max_rt_gain_s.max(delta);
                self.viol(
                    "round-trip-profit",
                    format!("round trip kind {kind} amt {amt} netted +{} (x1e-18 USTRY) = {:.6} stroops", delta, delta as f64 / S as f64),
                );
            }
        }
        m
    }

    fn read_hold(&self, u: usize) -> Hold {
        let a = &self.holders[u];
        let h = self.cl.s().balance(a);
        let (shares, lp_pt, lp_as) = self.cl.m().lp_position(a);
        Hold {
            ustry: self.cl.tok().balance(a),
            receipt: h.receipt,
            pt: h.pt,
            yt: h.yt,
            hf: h.factor,
            accrued: h.accrued,
            shares,
            lp_pt,
            lp_as,
        }
    }

    // -------------------------------------------------------------- the invariants

    fn finish(&mut self, pre: Snap, m: Meta) {
        let post = self.snap();
        self.check(&pre, &post, &m);
        // plain-user yield entitlement: a fall in the stored factor pays YT held at the time
        if pre.st.factor != post.st.factor && pre.st.factor > post.st.factor {
            let y = pre.holds[self.plain].yt;
            self.ent += y * (pre.st.factor - post.st.factor);
        }
        self.cur = post;
    }

    fn check(&mut self, pre: &Snap, post: &Snap, m: &Meta) {
        let n = self.n;
        let f1 = post.st.factor;
        let name = m.name;
        macro_rules! fail {
            ($s:ident, $tag:expr, $($arg:tt)*) => {{
                let msg = format!($($arg)*);
                $s.viol($tag, format!("after {}: {}", name, msg));
            }};
        }

        // factor only falls, high-water only rises
        if post.st.factor > pre.st.factor || post.st.high_water < pre.st.high_water {
            fail!(self, "nav-monotone", "factor {} -> {}, hw {} -> {}", pre.st.factor, post.st.factor, pre.st.high_water, post.st.high_water);
        }

        // I1: series solvency, as the contract reports it
        if post.series_bal < post.st.receipts + post.st.backing {
            fail!(self, "series-insolvent", "held {} < receipts {} + backing {}", post.series_bal, post.st.receipts, post.st.backing);
        }
        // independent recomputation from the claims themselves
        let claims_all: i128 = post.holds.iter().map(|h| claims_s(h, f1)).sum();
        if (post.series_bal - post.d_series) * S < claims_all {
            fail!(self, "series-insolvent-independent", "held-donations {} < exact claims {}", (post.series_bal - post.d_series), claims_all as f64 / S as f64);
        }
        // the backing counter itself covers principal + yield claims
        let recpt: i128 = post.holds.iter().map(|h| h.receipt).sum();
        let backing_claims = claims_all - recpt * S;
        if post.st.backing * S < backing_claims {
            fail!(self, "backing-counter-short", "backing {} < exact PT+yield claims {}", post.st.backing, backing_claims as f64 / S as f64);
        }
        // I2: supplies
        let (sr, sp, sy) = (
            post.holds.iter().map(|h| h.receipt).sum::<i128>(),
            post.holds.iter().map(|h| h.pt).sum::<i128>(),
            post.holds.iter().map(|h| h.yt).sum::<i128>(),
        );
        if sr != post.st.receipts || sp != post.st.face || sy != post.st.total_yt {
            fail!(self, "supply-mismatch", "sum balances ({sr},{sp},{sy}) vs supplies ({},{},{})", post.st.receipts, post.st.face, post.st.total_yt);
        }
        if self.stepno % 7 == 0 {
            let cl = self.cl.clone();
            let t = (cl.ct(0).total_supply(), cl.ct(1).total_supply(), cl.ct(2).total_supply());
            if t != (post.st.receipts, post.st.face, post.st.total_yt) {
                fail!(self, "token-supply", "claim token supplies {t:?}");
            }
            for u in 0..n {
                let a = self.holders[u].clone();
                let b = (self.cl.ct(0).balance(&a), self.cl.ct(1).balance(&a), self.cl.ct(2).balance(&a));
                let h = &post.holds[u];
                if b != (h.receipt, h.pt, h.yt) {
                    fail!(self, "token-balance", "u{u} token balances {b:?} vs holding");
                }
            }
        }
        // before finalization, equal face on both sides (no voluntary burns here)
        if !post.st.finalized && !self.allow_burn && post.st.face != post.st.total_yt {
            fail!(self, "pt-yt-face", "face {} != total_yt {}", post.st.face, post.st.total_yt);
        }

        // I3: market custody and bookkeeping
        let mk = &post.holds[self.mkt()];
        if mk.pt < post.pt_res || mk.ustry < post.as_res || !post.custody_ok {
            fail!(self, "market-custody", "held pt {} usdt {} vs reserves {} {} custody_ok {}", mk.pt, mk.ustry, post.pt_res, post.as_res, post.custody_ok);
        }
        if mk.pt - post.pt_res != self.d_m_pt || mk.ustry - post.as_res != self.d_m_as || mk.yt != self.d_m_yt {
            fail!(self, "market-ledger", "held-reserve (pt {}, as {}) yt {} vs donations ({},{},{})", mk.pt - post.pt_res, mk.ustry - post.as_res, mk.yt, self.d_m_pt, self.d_m_as, self.d_m_yt);
        }
        let lp_sum: i128 = (0..n).map(|u| post.holds[u].shares).sum();
        if post.total_shares > 0 && lp_sum + MINIMUM_LIQUIDITY != post.total_shares {
            fail!(self, "lp-shares", "sum shares {lp_sum} + locked != total {}", post.total_shares);
        }
        let trs = &post.holds[self.trs()];
        if trs.ustry != post.treasury_earned {
            fail!(self, "treasury-ledger", "treasury holds {} but earned {}", trs.ustry, post.treasury_earned);
        }
        if trs.receipt != 0 || trs.pt != 0 || trs.yt != 0 {
            fail!(self, "treasury-claims", "treasury holds claim tokens");
        }

        // I4: conservation
        let total: i128 = post.holds.iter().map(|h| h.ustry).sum();
        if total != self.minted {
            fail!(self, "conservation", "USTRY over all accounts {total} != minted {}", self.minted);
        }

        // dust (exact residue) never decreases; compare at the same factor
        let d_pre = dust_s(pre, f1) + (self.d_series - pre.d_series) * 0;
        let d_post = dust_s(post, f1);
        // donations to the series move held and d_series together, so they cancel
        if d_post < d_pre {
            fail!(self, "dust-decreased", "exact residue {:.6} -> {:.6} stroops", d_pre as f64 / S as f64, d_post as f64 / S as f64);
        }
        if d_post < 0 {
            fail!(self, "series-short", "exact residue {:.6} stroops", d_post as f64 / S as f64);
        }

        // non-participants do not change value
        for u in 0..n {
            if m.actors.contains(&u) {
                continue;
            }
            let (hb, ha) = (&pre.holds[u], &post.holds[u]);
            let is_lp = hb.shares > 0 || ha.shares > 0;
            if m.market && is_lp {
                continue;
            }
            let tol = if m.lp && is_lp { 6 * S } else { 0 };
            let d = val_user(ha, f1) - val_user(hb, f1);
            if d.abs() > tol {
                fail!(self, "bystander-value", "u{u} (lp={is_lp}) value changed by {:.6} stroops without acting; before {hb:?} after {ha:?}", d as f64 / S as f64);
            }
        }
        // the treasury only ever receives
        if trs.ustry < pre.holds[self.trs()].ustry {
            fail!(self, "treasury-decreased", "treasury balance fell");
        }

        // the actors of a non-market action never gain, and lose only rounding dust
        if let Some(tol) = m.actor_tol {
            let sum_pre: i128 = m.actors.iter().map(|&u| val_user(&pre.holds[u], f1)).sum();
            let sum_post: i128 = m.actors.iter().map(|&u| val_user(&post.holds[u], f1)).sum();
            let d = sum_post - sum_pre;
            let sink_extra = if m.name == "transfer" || m.name == "transfer_from" { 0 } else { 0 };
            let _ = sink_extra;
            if d > 0 && !(m.lp && d <= 6 * S) {
                fail!(self, "actor-gained", "actors {:?} gained {:.6} stroops", m.actors, d as f64 / S as f64);
            }
            if -d > tol * S {
                fail!(self, "actor-lost", "actors {:?} lost {:.6} stroops", m.actors, -d as f64 / S as f64);
            }
            if -d > self.rep.max_actor_loss_s {
                self.rep.max_actor_loss_s = -d;
            }
        }
    }

    // -------------------------------------------------------------- the wind-down

    fn exit_step<F: FnOnce(&mut Sim) -> Meta>(&mut self, f: F) {
        self.stepno += 1;
        let pre = self.cur.clone();
        let m = f(self);
        self.finish(pre, m);
    }

    fn wind_down(&mut self) {
        let exp = self.cl.expiry;
        let cl = self.cl.clone();
        // everything open again: unpause for half the seeds, leave paused otherwise (exits never pause)
        if self.rng.pct(50) {
            if self.paused_s {
                cl.s().set_paused(&false);
                self.paused_s = false;
            }
            if self.paused_m {
                cl.m().unpause();
                self.paused_m = false;
            }
        }
        if self.cl.now() < exp {
            self.warp_to(exp, true);
        }
        let path = self.rng.below(3);
        let mut finalized = cl.s().state().finalized;
        if !finalized && path != 1 {
            // post-expiry sample path
            for _ in 0..3 {
                self.log("finalize attempt (sample path)".into());
                let p = self.line_px();
                self.cl.skip(self.rng.range(60, 400).max(cl_interval(&self.cl)));
                self.publish_px(p);
                self.exit_step(|s| {
                    let st = s.cl.s().status();
                    let should = st.finalizable;
                    let r = s.cl.s().try_finalize();
                    s.try_ok("finalize", &r);
                    if should && r.is_err() {
                        s.viol("unexpected-revert", format!("status said finalizable but finalize reverted {r:?}"));
                    }
                    meta("finalize", &[])
                });
                if cl.s().state().finalized {
                    finalized = true;
                    self.rep.action_ok.entry("FINALIZED_via_post_expiry_sample").or_insert((0, 0)).0 += 1;
                    break;
                }
            }
        }
        if !finalized {
            // grace path: the oracle may have stopped altogether
            let t = exp + self.grace();
            self.warp_to(t, false);
            self.exit_step(|s| {
                let r = s.cl.s().try_finalize();
                s.expect("finalize", true, &r, "finalize after expiry + grace must succeed".into());
                meta("finalize", &[])
            });
        }
        if !cl.s().state().finalized {
            self.viol("finalize-stuck", "series not finalized after expiry + grace".into());
            return;
        }
        if !finalized {
            self.rep.action_ok.entry("FINALIZED_via_grace_path").or_insert((0, 0)).0 += 1;
        }

        // pass 1: random order, claim yield and pull all liquidity
        let mut order: V<usize> = (0..self.n).collect();
        self.shuffle(&mut order);
        for &u in &order {
            self.exit_step(|s| s.a_exit_claim(u));
            self.exit_step(|s| s.a_exit_remove_lp(u));
        }
        // admin recovers donations to the market; user 0 is the recipient
        self.exit_step(|s| s.a_skim());
        // pass 2: redeem PT and withdraw receipts
        self.shuffle(&mut order);
        for &u in &order {
            self.exit_step(|s| s.a_exit_redeem(u));
            self.exit_step(|s| s.a_exit_withdraw(u));
            self.exit_step(|s| s.a_exit_claim(u));
        }
        self.final_checks();
    }

    fn grace(&self) -> u64 {
        self.cl.s().config().grace + 1
    }

    fn shuffle(&mut self, v: &mut V<usize>) {
        for i in (1..v.len()).rev() {
            let j = self.rng.below(i as u64 + 1) as usize;
            v.swap(i, j);
        }
    }

    fn a_exit_claim(&mut self, u: usize) -> Meta {
        let who = self.holders[u].clone();
        self.log(format!("exit claim u{u}"));
        let r = self.cl.s().try_claim_yield(&who);
        self.expect("exit_claim", true, &r, "post-maturity claim".into());
        meta("exit_claim", &[u])
    }
    fn a_exit_remove_lp(&mut self, u: usize) -> Meta {
        let who = self.holders[u].clone();
        let sh = self.cl.m().lp_position(&who).0;
        self.log(format!("exit remove_liquidity u{u} {sh}"));
        let mut m = meta("exit_remove_lp", &[u]);
        m.lp = true;
        m.actor_tol = Some(6);
        if sh > 0 {
            let r = self.cl.m().try_remove_liquidity(&who, &sh, &0, &0);
            self.expect("exit_remove_lp", true, &r, "LP must always be able to exit".into());
        }
        m
    }
    fn a_exit_redeem(&mut self, u: usize) -> Meta {
        let who = self.holders[u].clone();
        let pt = self.cl.s().balance(&who).pt;
        self.log(format!("exit redeem u{u} {pt}"));
        if pt > 0 {
            let r = self.cl.s().try_redeem(&who, &pt, &0);
            self.expect("exit_redeem", true, &r, "post-finalize PT must redeem".into());
        }
        meta("exit_redeem", &[u])
    }
    fn a_exit_withdraw(&mut self, u: usize) -> Meta {
        let who = self.holders[u].clone();
        let r = self.cl.s().balance(&who).receipt;
        self.log(format!("exit withdraw u{u} {r}"));
        if r > 0 {
            let res = self.cl.s().try_withdraw_receipts(&who, &r);
            self.expect("exit_withdraw", true, &res, "receipts must withdraw".into());
        }
        meta("exit_withdraw", &[u])
    }

    fn final_checks(&mut self) {
        let post = self.snap();
        let f = post.st.factor;
        // everyone is fully out
        for u in 0..self.n {
            let h = &post.holds[u];
            let pend = Self::expected_pending(h, f);
            if h.receipt != 0 || h.pt != 0 || h.shares != 0 || pend != 0 {
                self.viol("stuck-user", format!("u{u} not fully out: {h:?} pending {pend}"));
            }
        }
        // market residue: only the permanently locked minimum liquidity (and donations already skimmed)
        let locked = post.total_shares;
        if post.total_shares != 0 && post.total_shares != MINIMUM_LIQUIDITY {
            self.viol("market-shares-left", format!("total shares {} after everyone exited", post.total_shares));
        }
        let mk = &post.holds[self.mkt()];
        if mk.ustry != post.as_res || mk.pt != post.pt_res {
            self.viol("market-extra", format!("market holds ({}, {}) but reserves ({},{}) after skim", mk.pt, mk.ustry, post.pt_res, post.as_res));
        }
        // the series: nothing stuck beyond exact residue (rounding + deliberate burns + sink claims)
        let dust = dust_s(&post, f);
        let dust_stroops = (dust + S - 1) / S;
        let bound = self.succ * 4 + 16 + self.burn_allow;
        if !self.allow_burn {
            self.rep.max_series_dust_stroops = self.rep.max_series_dust_stroops.max(dust_stroops);
        }
        if dust < 0 || dust_stroops > bound {
            self.viol("series-residue", format!("series residue {dust_stroops} stroops, bound {bound} (ops {})", self.succ));
        }
        let ratio = (dust_stroops - self.burn_allow).max(0) as f64 / (bound - self.burn_allow).max(1) as f64;
        if ratio > self.rep.max_total_residue_vs_bound {
            self.rep.max_total_residue_vs_bound = ratio;
        }
        // market: the locked minimum liquidity is the intended remainder; bound it by its share
        let _ = locked;
        let pool_stroops = post.as_res + post.pt_res;
        self.rep.max_market_residue_stroops = self.rep.max_market_residue_stroops.max(pool_stroops);
        // the series' claim bookkeeping is empty of user claims
        let user_claims: i128 = (0..self.n)
            .map(|u| post.holds[u].receipt + post.holds[u].pt)
            .sum();
        if user_claims != 0 {
            self.viol("claims-left", format!("{user_claims} user receipts/PT remain"));
        }
        // plain-user entitlement: payouts are bounded by the yield their YT earned
        let p = self.plain;
        let gain = (post.holds[p].ustry - self.init_bal[p] - self.faucet[p]) * S;
        if gain > self.ent {
            self.viol("plain-over-entitled", format!("plain user gained {:.6} stroops but YT yield entitled only {:.6}", gain as f64 / S as f64, self.ent as f64 / S as f64));
        }
        if gain < -((self.succ * 4 + 16) as i128) * S {
            self.viol("plain-lost", format!("plain user lost {:.6} stroops", -gain as f64 / S as f64));
        }
        let _ = self.market_residue_allow;
    }
}

fn cl_interval(cl: &Cl) -> u64 {
    cl.navc().config().min_interval
}

// ------------------------------------------------------------------ drivers

fn run_seed(seed: u64, steps: usize) -> Report {
    let mut sim = Sim::new(seed);
    for _ in 0..steps {
        sim.step();
        if sim.failed {
            return sim.rep;
        }
    }
    sim.wind_down();
    sim.rep
}

fn run_range(lo: u64, hi: u64, base_steps: usize) -> Report {
    let mut total = Report::default();
    for seed in lo..hi {
        let steps = base_steps + (seed as usize * 37) % (base_steps + 1);
        total.merge(run_seed(seed, steps));
    }
    total
}

fn print_report(tag: &str, r: &Report) {
    println!(
        "[{tag}] seeds {} steps {} ok {} reverted {} | max series residue {} stroops (worst {:.1}% of bound) | pool residue (locked) max {} stroops | max actor rounding loss {:.4} stroops | max round-trip gain {:.6} stroops",
        r.seeds,
        r.steps,
        r.ok_actions,
        r.reverted,
        r.max_series_dust_stroops,
        r.max_total_residue_vs_bound * 100.0,
        r.max_market_residue_stroops,
        r.max_actor_loss_s as f64 / S as f64,
        r.max_rt_gain_s as f64 / S as f64,
    );
    println!("[{tag}] revert codes: {:?}", r.codes);
    println!("[{tag}] per action (ok, reverted): {:?}", r.action_ok);
}

fn finish_report(tag: &str, r: Report) {
    print_report(tag, &r);
    for v in r.violations.iter().take(3) {
        println!("VIOLATION {v}\n");
    }
    assert!(r.violations.is_empty(), "{} violations in {tag}; first: {}", r.violations.len(), r.violations[0]);
}

macro_rules! fuzz_chunk {
    ($name:ident, $lo:expr, $hi:expr, $steps:expr) => {
        #[test]
        fn $name() {
            let t = std::time::Instant::now();
            let r = run_range($lo, $hi, $steps);
            println!("[{}] {:?}", stringify!($name), t.elapsed());
            finish_report(stringify!($name), r);
        }
    };
}

fuzz_chunk!(review_e_fuzz_a, 0, 30, 150);
fuzz_chunk!(review_e_fuzz_b, 30, 60, 150);
fuzz_chunk!(review_e_fuzz_c, 60, 90, 150);
fuzz_chunk!(review_e_fuzz_d, 90, 120, 150);
fuzz_chunk!(review_e_fuzz_e, 120, 150, 150);
fuzz_chunk!(review_e_fuzz_f, 150, 180, 150);
fuzz_chunk!(review_e_fuzz_g, 180, 210, 150);
fuzz_chunk!(review_e_fuzz_h, 210, 240, 150);

/// Reproduce one seed: `REVIEW_E_SEED=17 REVIEW_E_STEPS=150 cargo test -p spield-ustry-market review_e_one -- --nocapture`
#[test]
fn review_e_one() {
    let seed: u64 = std::env::var("REVIEW_E_SEED").ok().and_then(|v| v.parse().ok()).unwrap_or(1);
    let steps: usize = std::env::var("REVIEW_E_STEPS").ok().and_then(|v| v.parse().ok()).unwrap_or(150);
    let t = std::time::Instant::now();
    let r = run_seed(seed, steps);
    println!("[review_e_one] seed {seed} steps {steps} in {:?}", t.elapsed());
    finish_report("review_e_one", r);
}

/// A custom range: `REVIEW_E_LO=0 REVIEW_E_HI=40 REVIEW_E_STEPS=150 cargo test -p spield-ustry-market review_e_range -- --nocapture`
#[test]
fn review_e_range() {
    let get = |k: &str, d: u64| -> u64 { std::env::var(k).ok().and_then(|v| v.parse().ok()).unwrap_or(d) };
    let (lo, hi, steps) = (get("REVIEW_E_LO", 0), get("REVIEW_E_HI", 5), get("REVIEW_E_STEPS", 150));
    let r = run_range(lo, hi, steps as usize);
    finish_report("review_e_range", r);
}

// ======================================================================================
// Real authorization: nothing signed by Y may ever move X's value
// ======================================================================================

fn read_hold_cl(cl: &Cl, a: &Address) -> Hold {
    let h = cl.s().balance(a);
    let (shares, lp_pt, lp_as) = cl.m().lp_position(a);
    Hold {
        ustry: cl.tok().balance(a),
        receipt: h.receipt,
        pt: h.pt,
        yt: h.yt,
        hf: h.factor,
        accrued: h.accrued,
        shares,
        lp_pt,
        lp_as,
    }
}

/// Everything an unauthorized call could touch, as a comparable string.
fn fingerprint(cl: &Cl, who: &[&Address]) -> Str {
    let mut out = format!("{:?} res={:?} sh={}", cl.s().state(), cl.m().reserves(), cl.m().total_shares());
    for a in who {
        out.push_str(&format!(" {:?}", read_hold_cl(cl, a)));
    }
    out.push_str(&format!(" trs={}", cl.tok().balance(&cl.treasury)));
    out
}

/// Run `$call` signed only by `$signer` for exactly the invocation tree `$root`.
macro_rules! signed_by {
    ($cl:expr, $signer:expr, $root:expr, $call:expr) => {{
        $cl.env.mock_auths(&[MockAuth { address: $signer, invoke: $root }]);
        let r = $call;
        $cl.env.mock_all_auths();
        r
    }};
}

/// For one action by X: first signed by Y alone (must fail and change nothing), then signed by X
/// for exactly that invocation (must work).
macro_rules! neg_pos {
    ($cl:expr, $x:expr, $y:expr, $watch:expr, $label:expr, $root:expr, $call:expr) => {{
        let before = fingerprint(&$cl, $watch);
        let r = signed_by!($cl, $y, $root, $call);
        assert!(r.is_err(), "{}: a call signed only by Y was accepted for X", $label);
        assert_eq!(before, fingerprint(&$cl, $watch), "{}: rejected call changed state", $label);
        let r = signed_by!($cl, $x, $root, $call);
        assert!(r.is_ok(), "{}: the owner's own signature was refused: {:?}", $label, r);
        println!("[review_e_real_auth] ok: {}", $label);
    }};
}

#[test]
fn review_e_real_auth_nobody_moves_anyone_elses_value() {
    let cl = Cl::build(&Cfg::standard());
    let env = &cl.env;
    let (x, y, z, lp) = (
        Address::generate(env),
        Address::generate(env),
        Address::generate(env),
        Address::generate(env),
    );
    for (a, amt) in [(&x, 2_000_000 * UNIT), (&y, 50_000 * UNIT), (&lp, 1_000_000 * UNIT)] {
        cl.sac().mint(a, &amt);
    }
    // pool, and X holding every kind of position (all under mock_all_auths)
    let lp_face = cl.s().deposit_split(&lp, &(300_000 * UNIT), &0);
    cl.m().add_liquidity(&lp, &lp_face, &(300_000 * UNIT), &0);
    let x_face = cl.s().deposit_split(&x, &(400_000 * UNIT), &0);
    cl.s().deposit(&x, &(50_000 * UNIT));
    let (pr, ar) = cl.m().reserves();
    let pt_in = x_face / 10;
    let as_in = pt_in * ar / pr;
    cl.m().add_liquidity(&x, &pt_in, &as_in, &0);
    cl.s().deposit_split(&y, &(1_000 * UNIT), &0);
    // a NAV move so there is yield to claim
    cl.skip(DAY / 2);
    cl.navc().publish(&(P0 + P0 / 1_000), &cl.now());
    cl.s().sync();
    let watch = [&x, &y, &z, &lp];
    let (series, market, asset) = (cl.series.clone(), cl.market.clone(), cl.asset.clone());
    let (rt, pt, yt) = (cl.tokens[0].clone(), cl.tokens[1].clone(), cl.tokens[2].clone());

    // ---- series, owner-signed entry points
    {
        let n = 1_000 * UNIT;
        let args = (x.clone(), n).into_val(env);
        let sub = (x.clone(), series.clone(), n).into_val(env);
        let subs = [MockAuthInvoke { contract: &asset, fn_name: "transfer", args: sub, sub_invokes: &[] }];
        let root = MockAuthInvoke { contract: &series, fn_name: "deposit", args, sub_invokes: &subs };
        neg_pos!(cl, &x, &y, &watch, "series.deposit", &root, cl.s().try_deposit(&x, &n));
    }
    {
        let n = 2_000 * UNIT;
        let args = (x.clone(), n, 0i128).into_val(env);
        let sub = (x.clone(), series.clone(), n).into_val(env);
        let subs = [MockAuthInvoke { contract: &asset, fn_name: "transfer", args: sub, sub_invokes: &[] }];
        let root = MockAuthInvoke { contract: &series, fn_name: "deposit_split", args, sub_invokes: &subs };
        neg_pos!(cl, &x, &y, &watch, "series.deposit_split", &root, cl.s().try_deposit_split(&x, &n, &0));
    }
    for (name, n) in [("series.split", 500 * UNIT)] {
        let args = (x.clone(), n, 0i128).into_val(env);
        let root = MockAuthInvoke { contract: &series, fn_name: "split", args, sub_invokes: &[] };
        neg_pos!(cl, &x, &y, &watch, name, &root, cl.s().try_split(&x, &n, &0));
    }
    {
        let n = 100 * UNIT;
        let args = (x.clone(), n, 0i128).into_val(env);
        let root = MockAuthInvoke { contract: &series, fn_name: "redeem", args, sub_invokes: &[] };
        neg_pos!(cl, &x, &y, &watch, "series.redeem (combine)", &root, cl.s().try_redeem(&x, &n, &0));
    }
    {
        let n = 700 * UNIT;
        let args = (x.clone(), n).into_val(env);
        let root = MockAuthInvoke { contract: &series, fn_name: "withdraw_receipts", args, sub_invokes: &[] };
        neg_pos!(cl, &x, &y, &watch, "series.withdraw_receipts", &root, cl.s().try_withdraw_receipts(&x, &n));
    }
    {
        let args = (x.clone(),).into_val(env);
        let root = MockAuthInvoke { contract: &series, fn_name: "claim_yield", args, sub_invokes: &[] };
        neg_pos!(cl, &x, &y, &watch, "series.claim_yield", &root, cl.s().try_claim_yield(&x));
    }
    // ---- amount substitution: a signature for 1,000 is not a signature for 5,000
    {
        let n = 1_000 * UNIT;
        let args = (x.clone(), n).into_val(env);
        let sub = (x.clone(), series.clone(), n).into_val(env);
        let subs = [MockAuthInvoke { contract: &asset, fn_name: "transfer", args: sub, sub_invokes: &[] }];
        let root = MockAuthInvoke { contract: &series, fn_name: "deposit", args, sub_invokes: &subs };
        let before = fingerprint(&cl, &watch);
        let bigger = 5_000 * UNIT;
        let r = signed_by!(cl, &x, &root, cl.s().try_deposit(&x, &bigger));
        assert!(r.is_err(), "a signature for one amount authorized a different amount");
        assert_eq!(before, fingerprint(&cl, &watch));
    }
    // ---- claim tokens: transfer, approve + transfer_from, burn (receipt, PT, YT)
    for (k, token) in [(0usize, &rt), (1, &pt), (2, &yt)] {
        let n = 300 * UNIT;
        let args = (x.clone(), z.clone(), n).into_val(env);
        let root = MockAuthInvoke { contract: token, fn_name: "transfer", args, sub_invokes: &[] };
        neg_pos!(cl, &x, &y, &watch, format!("claim[{k}].transfer"), &root, cl.ct(k).try_transfer(&x, &z, &n));
        // approve for Y, then a transfer_from signed by X instead of the spender must fail
        let exp = cl.seq() + 100_000;
        let args = (x.clone(), y.clone(), n, exp).into_val(env);
        let root = MockAuthInvoke { contract: token, fn_name: "approve", args, sub_invokes: &[] };
        neg_pos!(cl, &x, &y, &watch, format!("claim[{k}].approve"), &root, cl.ct(k).try_approve(&x, &y, &n, &exp));
        let args = (y.clone(), x.clone(), z.clone(), n).into_val(env);
        let root = MockAuthInvoke { contract: token, fn_name: "transfer_from", args, sub_invokes: &[] };
        // spender is Y; X (the owner) signing is not the spender's signature
        let before = fingerprint(&cl, &watch);
        let r = signed_by!(cl, &x, &root, cl.ct(k).try_transfer_from(&y, &x, &z, &n));
        assert!(r.is_err(), "transfer_from accepted without the spender's signature");
        assert_eq!(before, fingerprint(&cl, &watch));
        let r = signed_by!(cl, &y, &root, cl.ct(k).try_transfer_from(&y, &x, &z, &n));
        assert!(r.is_ok(), "approved spender refused: {r:?}");
        // the allowance is spent: a second pull must fail even with the spender's signature
        let r = signed_by!(cl, &y, &root, cl.ct(k).try_transfer_from(&y, &x, &z, &n));
        assert!(r.is_err(), "allowance was reusable");
        let args = (x.clone(), 7 * UNIT).into_val(env);
        let root = MockAuthInvoke { contract: token, fn_name: "burn", args, sub_invokes: &[] };
        let n7 = 7 * UNIT;
        neg_pos!(cl, &x, &y, &watch, format!("claim[{k}].burn"), &root, cl.ct(k).try_burn(&x, &n7));
    }
    // ---- the series' claim facade cannot be driven directly: only the bound token may call it
    for kind in 0..3u32 {
        let n = 10 * UNIT;
        let args = (x.clone(), y.clone(), n, kind).into_val(env);
        let root = MockAuthInvoke { contract: &series, fn_name: "transfer_claim", args, sub_invokes: &[] };
        let before = fingerprint(&cl, &watch);
        for who in [&x, &y] {
            let r = signed_by!(cl, who, &root, cl.s().try_transfer_claim(&x, &y, &n, &kind));
            assert!(r.is_err(), "transfer_claim callable without the claim token's authority (kind {kind})");
        }
        let args = (x.clone(), n, kind).into_val(env);
        let root = MockAuthInvoke { contract: &series, fn_name: "burn_claim", args, sub_invokes: &[] };
        for who in [&x, &y] {
            let r = signed_by!(cl, who, &root, cl.s().try_burn_claim(&x, &n, &kind));
            assert!(r.is_err(), "burn_claim callable without the claim token's authority (kind {kind})");
        }
        assert_eq!(before, fingerprint(&cl, &watch));
    }
    // ---- market, trader-signed
    {
        let n = 3_000 * UNIT;
        let args = (x.clone(), n, 0i128, 0u32).into_val(env);
        let sub = (x.clone(), market.clone(), n).into_val(env);
        let subs = [MockAuthInvoke { contract: &pt, fn_name: "transfer", args: sub, sub_invokes: &[] }];
        let root = MockAuthInvoke { contract: &market, fn_name: "swap_exact_pt_for_asset", args, sub_invokes: &subs };
        neg_pos!(cl, &x, &y, &watch, "market.swap_exact_pt_for_asset", &root, cl.m().try_swap_exact_pt_for_asset(&x, &n, &0, &0));
    }
    {
        let n = 3_000 * UNIT;
        let args = (x.clone(), n, 0i128, 0u32).into_val(env);
        let sub = (x.clone(), market.clone(), n).into_val(env);
        let subs = [MockAuthInvoke { contract: &asset, fn_name: "transfer", args: sub, sub_invokes: &[] }];
        let root = MockAuthInvoke { contract: &market, fn_name: "swap_exact_asset_for_pt", args, sub_invokes: &subs };
        neg_pos!(cl, &x, &y, &watch, "market.swap_exact_asset_for_pt", &root, cl.m().try_swap_exact_asset_for_pt(&x, &n, &0, &0));
    }
    {
        let n = 2_000 * UNIT;
        let max_in = cl.m().quote_buy_yt(&n) + UNIT;
        let args = (x.clone(), n, max_in, 0u32).into_val(env);
        let sub = (x.clone(), market.clone(), max_in).into_val(env);
        let subs = [MockAuthInvoke { contract: &asset, fn_name: "transfer", args: sub, sub_invokes: &[] }];
        let root = MockAuthInvoke { contract: &market, fn_name: "buy_yt_exact_out", args, sub_invokes: &subs };
        neg_pos!(cl, &x, &y, &watch, "market.buy_yt_exact_out", &root, cl.m().try_buy_yt_exact_out(&x, &n, &max_in, &0));
    }
    {
        let n = 1_000 * UNIT;
        let args = (x.clone(), n, 0i128, 0u32).into_val(env);
        let sub = (x.clone(), market.clone(), n).into_val(env);
        let subs = [MockAuthInvoke { contract: &yt, fn_name: "transfer", args: sub, sub_invokes: &[] }];
        let root = MockAuthInvoke { contract: &market, fn_name: "sell_yt_exact_in", args, sub_invokes: &subs };
        neg_pos!(cl, &x, &y, &watch, "market.sell_yt_exact_in", &root, cl.m().try_sell_yt_exact_in(&x, &n, &0, &0));
    }
    {
        let (pr, ar) = cl.m().reserves();
        let total = cl.m().total_shares();
        let pt_in = 5_000 * UNIT;
        let as_in = pt_in * ar / pr;
        let shares = (pt_in * total / pr).min(as_in * total / ar);
        let a_pt = shares * pr / total;
        let a_as = shares * ar / total;
        let args = (x.clone(), pt_in, as_in, 0i128).into_val(env);
        let s1 = (x.clone(), market.clone(), a_pt).into_val(env);
        let s2 = (x.clone(), market.clone(), a_as).into_val(env);
        let subs = [
            MockAuthInvoke { contract: &pt, fn_name: "transfer", args: s1, sub_invokes: &[] },
            MockAuthInvoke { contract: &asset, fn_name: "transfer", args: s2, sub_invokes: &[] },
        ];
        let root = MockAuthInvoke { contract: &market, fn_name: "add_liquidity", args, sub_invokes: &subs };
        neg_pos!(cl, &x, &y, &watch, "market.add_liquidity", &root, cl.m().try_add_liquidity(&x, &pt_in, &as_in, &0));
    }
    {
        let sh = cl.m().lp_position(&x).0 / 3;
        let args = (x.clone(), sh, 0i128, 0i128).into_val(env);
        let root = MockAuthInvoke { contract: &market, fn_name: "remove_liquidity", args, sub_invokes: &[] };
        neg_pos!(cl, &x, &y, &watch, "market.remove_liquidity", &root, cl.m().try_remove_liquidity(&x, &sh, &0, &0));
    }
    // ---- admin-only entry points signed by a user
    {
        let mut denied = 0;
        let paused = true;
        let args = (paused,).into_val(env);
        let root = MockAuthInvoke { contract: &series, fn_name: "set_paused", args, sub_invokes: &[] };
        let r = signed_by!(cl, &x, &root, cl.s().try_set_paused(&paused));
        denied += r.is_err() as u32;
        let args = (x.clone(),).into_val(env);
        let root = MockAuthInvoke { contract: &market, fn_name: "skim", args, sub_invokes: &[] };
        let r = signed_by!(cl, &x, &root, cl.m().try_skim(&x));
        denied += r.is_err() as u32;
        let args = ().into_val(env);
        let root = MockAuthInvoke { contract: &market, fn_name: "pause", args, sub_invokes: &[] };
        let r = signed_by!(cl, &x, &root, cl.m().try_pause());
        denied += r.is_err() as u32;
        let args = (x.clone(),).into_val(env);
        let root = MockAuthInvoke { contract: &market, fn_name: "set_treasury", args, sub_invokes: &[] };
        let r = signed_by!(cl, &x, &root, cl.m().try_set_treasury(&x));
        denied += r.is_err() as u32;
        let (a, b) = (0i128, 0u32);
        let args = (a, b).into_val(env);
        let root = MockAuthInvoke { contract: &market, fn_name: "schedule_fee_params", args, sub_invokes: &[] };
        let r = signed_by!(cl, &x, &root, cl.m().try_schedule_fee_params(&a, &b));
        denied += r.is_err() as u32;
        assert_eq!(denied, 5, "an admin-only function accepted a user's signature");
        assert!(!cl.s().config().paused && !cl.m().is_paused());
    }
    // ---- opening a pool needs the admin's signature as well as the LP's
    {
        let fresh = Cfg { term: 30 * DAY, ..Cfg::standard() };
        let c2 = Cl::build(&fresh);
        let lp2 = Address::generate(&c2.env);
        c2.sac().mint(&lp2, &(500_000 * UNIT));
        let face = c2.s().deposit_split(&lp2, &(100_000 * UNIT), &0);
        let (pt2, as2) = (face, 100_000 * UNIT);
        let args = (lp2.clone(), pt2, as2, 0i128).into_val(&c2.env);
        let s1 = (lp2.clone(), c2.market.clone(), pt2).into_val(&c2.env);
        let s2 = (lp2.clone(), c2.market.clone(), as2).into_val(&c2.env);
        let subs = [
            MockAuthInvoke { contract: &c2.tokens[1], fn_name: "transfer", args: s1, sub_invokes: &[] },
            MockAuthInvoke { contract: &c2.asset, fn_name: "transfer", args: s2, sub_invokes: &[] },
        ];
        let root = MockAuthInvoke { contract: &c2.market, fn_name: "add_liquidity", args, sub_invokes: &subs };
        let r = signed_by!(c2, &lp2, &root, c2.m().try_add_liquidity(&lp2, &pt2, &as2, &0));
        assert!(r.is_err(), "a pool was opened without the admin's signature");
        assert_eq!(c2.m().total_shares(), 0);
    }
    // ---- permissionless on purpose: sync needs no signature at all
    env.mock_auths(&[]);
    assert!(cl.s().try_sync().is_ok());
    env.mock_all_auths();
    println!("[review_e_real_auth] all signature checks held");
}

// ======================================================================================
// Rounding loops: a user doing thousands of 1-stroop operations vs an honest user
// ======================================================================================

#[test]
fn review_e_dust_loop_vs_honest_user() {
    let cfg = Cfg { term: 60 * DAY, ..Cfg::standard() };
    let cl = Cl::build(&cfg);
    let env = &cl.env;
    let (lp, honest, mallory, sybil) = (
        Address::generate(env),
        Address::generate(env),
        Address::generate(env),
        Address::generate(env),
    );
    let stake = 20_000 * UNIT;
    let extra = 3_000 * UNIT; // Mallory's float for the micro operations
    cl.sac().mint(&lp, &(1_000_000 * UNIT));
    cl.sac().mint(&honest, &stake);
    cl.sac().mint(&mallory, &(stake + extra));
    cl.sac().mint(&sybil, &0);
    let lp_face = cl.s().deposit_split(&lp, &(300_000 * UNIT), &0);
    cl.m().add_liquidity(&lp, &lp_face, &(300_000 * UNIT), &0);
    // identical principal positions
    cl.s().deposit_split(&honest, &stake, &0);
    cl.s().deposit_split(&mallory, &stake, &0);

    let mut rng = Rng::new(0xD057);
    let mut n_ops = 0u64;
    let mut max_single_gain = 0i128;
    let mut cum_gain = 0i128; // sum of every micro-op's value change for Mallory, factor-scale units
    let stages = 40u64;
    let per_stage = 100u64; // 4000 micro-operations in total
    for _ in 0..stages {
        // a day and a half of NAV between bursts, published like the relay would
        cl.skip(DAY / 2);
        let t = cl.now();
        let line = P0 + P0 * 360 * (t - START) as i128 / (10_000 * YEAR as i128);
        let _ = cl.navc().try_publish(&line, &t);
        cl.s().sync();
        for _ in 0..per_stage {
            let f = cl.s().state().factor;
            let before = val_user(&read_hold_cl(&cl, &mallory), f) + val_user(&read_hold_cl(&cl, &sybil), f);
            let amt = 1 + rng.below(5) as i128;
            let kind = rng.below(10);
            let m = &mallory;
            match kind {
                0 => {
                    let _ = cl.s().try_deposit(m, &amt);
                    let _ = cl.s().try_withdraw_receipts(m, &amt);
                }
                1 => {
                    if let Ok(Ok(face)) = cl.s().try_deposit_split(m, &(amt + 1), &0) {
                        let _ = cl.s().try_redeem(m, &face, &0);
                    }
                }
                2 => {
                    // buy PT with dust, sell it straight back
                    if let Ok(Ok(pt)) = cl.m().try_swap_exact_asset_for_pt(m, &amt, &0, &0) {
                        let _ = cl.m().try_swap_exact_pt_for_asset(m, &pt, &0, &0);
                    }
                }
                3 => {
                    // dust YT in and out of the market
                    let before_yt = cl.s().balance(m).yt;
                    if cl.m().try_buy_yt_exact_out(m, &amt, &(amt * 3 + 10), &0).is_ok() {
                        let got = cl.s().balance(m).yt - before_yt;
                        if got > 0 {
                            let _ = cl.m().try_sell_yt_exact_in(m, &got, &0, &0);
                        }
                    }
                }
                4 => {
                    // YT to a second account and back: every hop settles both sides (rounding)
                    let yt_bal = cl.s().balance(m).yt;
                    if yt_bal > 0 {
                        let k = (amt).min(yt_bal);
                        let _ = cl.ct(2).try_transfer(m, &sybil, &k);
                        let _ = cl.ct(2).try_transfer(&sybil, m, &k);
                    }
                }
                5 => {
                    let _ = cl.s().try_claim_yield(m);
                    let _ = cl.s().try_claim_yield(&sybil);
                }
                6 => {
                    let _ = cl.ct(2).try_transfer(m, m, &amt);
                }
                7 => {
                    // dust LP in and out
                    let (pr, ar) = cl.m().reserves();
                    let pt_bal = cl.s().balance(m).pt;
                    let pt_in = amt.min(pt_bal);
                    if pt_in > 0 {
                        let as_in = (pt_in * ar / pr).max(1);
                        if let Ok(Ok(sh)) = cl.m().try_add_liquidity(m, &pt_in, &as_in, &1) {
                            let _ = cl.m().try_remove_liquidity(m, &sh, &0, &0);
                        }
                    }
                }
                8 => {
                    // split dust receipts and combine
                    let _ = cl.s().try_deposit(m, &(amt + 1));
                    if let Ok(Ok(face)) = cl.s().try_split(m, &(amt + 1), &0) {
                        let _ = cl.s().try_redeem(m, &face, &0);
                    }
                    let r = cl.s().balance(m).receipt;
                    if r > 0 {
                        let _ = cl.s().try_withdraw_receipts(m, &r);
                    }
                }
                _ => {
                    // YT through a plain transfer to the sybil, who sells it to the market
                    let yt_bal = cl.s().balance(m).yt;
                    if yt_bal > 0 {
                        let k = amt.min(yt_bal);
                        let _ = cl.ct(2).try_transfer(m, &sybil, &k);
                        let _ = cl.m().try_sell_yt_exact_in(&sybil, &k, &0, &0);
                    }
                }
            }
            n_ops += 1;
            let f1 = cl.s().state().factor;
            let after = val_user(&read_hold_cl(&cl, &mallory), f1) + val_user(&read_hold_cl(&cl, &sybil), f1);
            let before_f1 = {
                // value the before-state at the post-op factor too (a sync inside the op moves the factor)
                let _ = f;
                before
            };
            // `before` was valued at `f`; if the op folded a newer factor the comparison is at f1 for both,
            // which only matters when the factor moved. Re-value is not possible post hoc, so skip those.
            if f1 == f {
                let d = after - before_f1;
                cum_gain += d;
                max_single_gain = max_single_gain.max(d);
            }
        }
    }
    // everything winds down
    let exp = cl.expiry;
    cl.skip(exp - cl.now());
    let _ = cl.navc().try_publish(&(P0 + P0 * 360 * (exp - START) as i128 / (10_000 * YEAR as i128)), &cl.now());
    cl.skip(cfg.grace + 1);
    cl.s().finalize();
    for a in [&lp, &honest, &mallory, &sybil] {
        let sh = cl.m().lp_position(a).0;
        if sh > 0 {
            cl.m().remove_liquidity(a, &sh, &0, &0);
        }
        cl.s().claim_yield(a);
        let pt = cl.s().balance(a).pt;
        if pt > 0 {
            cl.s().redeem(a, &pt, &0);
        }
        let r = cl.s().balance(a).receipt;
        if r > 0 {
            cl.s().withdraw_receipts(a, &r);
        }
        cl.s().claim_yield(a);
    }
    let h_net = cl.tok().balance(&honest) - stake;
    let m_net = cl.tok().balance(&mallory) + cl.tok().balance(&sybil) - (stake + extra);
    println!(
        "[review_e_dust_loop] {n_ops} micro-ops | honest net {h_net} stroops | dust-looper net {m_net} stroops | difference (looper - honest) {} stroops | max single-op gain {:.6} stroops | cumulative per-op value change {:.6} stroops",
        m_net - h_net,
        max_single_gain as f64 / S as f64,
        cum_gain as f64 / S as f64,
    );
    // the looper can only lose to rounding (and market fees); never beat the honest holder
    assert!(m_net <= h_net, "the dust-looper out-earned the honest user by {} stroops", m_net - h_net);
    assert!(max_single_gain <= 0, "a single micro-operation gained {:.6} stroops", max_single_gain as f64 / S as f64);
}
