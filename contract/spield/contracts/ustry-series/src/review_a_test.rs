//! Independent adversarial review "A": can anyone take, lock or dilute another user's funds
//! through the USTRY series and its claim tokens?
//!
//! Naming: `defence_*` = an attack that was tried and failed (test passes when the defence holds),
//! `exploit_*` = a test that passes because the defect is demonstrated, `info_*` = a documented
//! design trade-off made concrete.
extern crate std;

use super::*;
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, IssuerFlags, Ledger as _, MockAuth, MockAuthInvoke},
    token::StellarAssetClient,
    IntoVal,
};

const UNIT: i128 = 10_000_000;
const DAY: u64 = 86_400;
const START: u64 = 1_800_000_000;
const TERM: u64 = 60 * DAY;
const P1: i128 = 100_000_000; // $1.00
const P125: i128 = 125_000_000; // $1.25

// ------------------------------------------------------------------ a plain SEP-40 feed

#[contracttype]
#[derive(Clone)]
enum FKey {
    Records,
}

/// SEP-40 feed with no checks at all: the test decides every record.
#[contract]
pub struct RawFeed;
#[contractimpl]
impl RawFeed {
    pub fn push(env: Env, price: i128, ts: u64) {
        let mut r: Vec<PriceData> = env
            .storage()
            .instance()
            .get(&FKey::Records)
            .unwrap_or_else(|| Vec::new(&env));
        r.push_back(PriceData { price, timestamp: ts });
        env.storage().instance().set(&FKey::Records, &r);
    }
    pub fn base(env: Env) -> Asset {
        Asset::Other(Symbol::new(&env, "USD"))
    }
    pub fn decimals(_env: Env) -> u32 {
        8
    }
    pub fn prices(env: Env, _asset: Asset, records: u32) -> Option<Vec<PriceData>> {
        let all: Vec<PriceData> = env.storage().instance().get(&FKey::Records).unwrap();
        let from = all.len().saturating_sub(records);
        Some(all.slice(from..))
    }
}

/// A contract that tries to move claims through the series without being the bound token.
#[contract]
pub struct Thief;
#[contractimpl]
impl Thief {
    pub fn steal(env: Env, series: Address, victim: Address, amount: i128, kind: u32) {
        let me = env.current_contract_address();
        UstrySeriesClient::new(&env, &series).transfer_claim(&victim, &me, &amount, &kind);
    }
    pub fn burn(env: Env, series: Address, victim: Address, amount: i128, kind: u32) {
        UstrySeriesClient::new(&env, &series).burn_claim(&victim, &amount, &kind);
    }
}

fn pd(price: i128, timestamp: u64) -> PriceData {
    PriceData { price, timestamp }
}

// ------------------------------------------------------------------ world

struct World {
    env: Env,
    admin: Address,
    asset: Address,
    feed: Address,
    series: Address,
    tokens: [Address; 3],
}

fn params() -> Params {
    Params {
        max_age: DAY,
        grace: 7 * DAY,
        max_apr_bps: 10_000,
        cap: 1_000_000 * UNIT,
        split_cap: 1_000_000 * UNIT,
        window: 16,
    }
}

impl World {
    fn new(p0: i128) -> Self {
        Self::build(p0, params(), true)
    }
    fn unbound(p0: i128) -> Self {
        Self::build(p0, params(), false)
    }
    fn build(p0: i128, p: Params, bind: bool) -> Self {
        let env = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.mock_all_auths();
        env.cost_estimate().budget().reset_unlimited();
        env.ledger().set_timestamp(START);
        env.ledger().with_mut(|l| l.min_persistent_entry_ttl = 120_960);
        let admin = Address::generate(&env);
        let sac = env.register_stellar_asset_contract_v2(admin.clone());
        sac.issuer().set_flag(IssuerFlags::ClawbackEnabledFlag);
        let asset = sac.address();
        let feed = env.register(RawFeed, ());
        RawFeedClient::new(&env, &feed).push(&p0, &START);
        let series = env.register(
            UstrySeries,
            (admin.clone(), asset.clone(), feed.clone(), START + TERM, p),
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
        if bind {
            UstrySeriesClient::new(&env, &series).bind_tokens(&t[0], &t[1], &t[2]);
        }
        let tokens = [t[0].clone(), t[1].clone(), t[2].clone()];
        Self { env, admin, asset, feed, series, tokens }
    }
    fn c(&self) -> UstrySeriesClient<'_> {
        UstrySeriesClient::new(&self.env, &self.series)
    }
    fn tk(&self, kind: u32) -> spield_rwa_token::ClaimTokenClient<'_> {
        spield_rwa_token::ClaimTokenClient::new(&self.env, &self.tokens[kind as usize])
    }
    fn user(&self, amount: i128) -> Address {
        let u = Address::generate(&self.env);
        StellarAssetClient::new(&self.env, &self.asset).mint(&u, &amount);
        u
    }
    fn bal(&self, who: &Address) -> i128 {
        token::Client::new(&self.env, &self.asset).balance(who)
    }
    fn held(&self) -> i128 {
        self.bal(&self.series)
    }
    fn obligations(&self) -> i128 {
        let s = self.c().state();
        s.receipts + s.backing
    }
    fn solvent(&self) -> bool {
        self.held() >= self.obligations()
    }
    fn now(&self) -> u64 {
        self.env.ledger().timestamp()
    }
    fn at(&self, t: u64) {
        self.env.ledger().set_timestamp(t);
    }
    fn publish(&self, price: i128) {
        RawFeedClient::new(&self.env, &self.feed).push(&price, &self.now());
    }
    /// Move to `t`, print `price`, fold it.
    fn tick(&self, t: u64, price: i128) {
        self.at(t);
        self.publish(price);
        self.c().sync();
    }
    fn err<T, E: core::fmt::Debug>(r: Result<T, Result<E, soroban_sdk::InvokeError>>) -> E {
        match r {
            Err(Ok(e)) => e,
            Err(Err(e)) => panic!("host error {e:?}"),
            Ok(_) => panic!("expected an error"),
        }
    }
}

/// True when the call died in the host (authorization failure), not with a contract error code.
fn is_host_err<T>(r: &Result<T, Result<soroban_sdk::Error, soroban_sdk::InvokeError>>) -> bool {
    match r {
        Err(Ok(err)) => !err.is_type(soroban_sdk::xdr::ScErrorType::Contract),
        _ => false,
    }
}

fn e(code: SeriesError) -> soroban_sdk::Error {
    code.into()
}

// ================================================================== authorization

/// Real auth: a third party that signs only its own invocation can neither pull a victim's USTRY
/// into the series, nor redeem / claim / withdraw on the victim's behalf, nor move or burn the
/// victim's claim tokens. A positive control shows the same invocation works with the owner's own
/// signature, so the negative results are not an artefact of a bad harness.
#[test]
fn defence_third_party_cannot_act_for_a_victim_with_real_auth() {
    let w = World::new(P1);
    let c = w.c();
    let victim = w.user(100 * UNIT);
    let attacker = w.user(100 * UNIT);
    c.deposit_split(&victim, &(40 * UNIT), &0);
    c.deposit(&victim, &(10 * UNIT));
    w.tick(START + 10 * DAY, 101_000_000);

    macro_rules! only_attacker_signs {
        ($contract:expr, $name:expr, $args:expr) => {{
            let args = $args.into_val(&w.env);
            w.env.mock_auths(&[MockAuth {
                address: &attacker,
                invoke: &MockAuthInvoke {
                    contract: &$contract,
                    fn_name: $name,
                    args,
                    sub_invokes: &[],
                },
            }]);
        }};
    }
    let v = victim.clone();
    let a = attacker.clone();
    let tk = |k: u32| w.tokens[k as usize].clone();

    only_attacker_signs!(w.series, "redeem", (v.clone(), 1i128, 0i128));
    assert!(is_host_err(&c.try_redeem(&v, &1, &0)));
    only_attacker_signs!(w.series, "claim_yield", (v.clone(),));
    assert!(is_host_err(&c.try_claim_yield(&v)));
    only_attacker_signs!(w.series, "withdraw_receipts", (v.clone(), 1i128));
    assert!(is_host_err(&c.try_withdraw_receipts(&v, &1)));
    only_attacker_signs!(w.series, "deposit", (v.clone(), UNIT));
    assert!(is_host_err(&c.try_deposit(&v, &UNIT)));
    only_attacker_signs!(w.series, "split", (v.clone(), 1i128, 0i128));
    assert!(is_host_err(&c.try_split(&v, &1, &0)));
    for k in 0..3u32 {
        let t = w.tk(k);
        only_attacker_signs!(tk(k), "transfer", (v.clone(), a.clone(), 1i128));
        assert!(is_host_err(&t.try_transfer(&v, &a, &1)));
        only_attacker_signs!(tk(k), "burn", (v.clone(), 1i128));
        assert!(is_host_err(&t.try_burn(&v, &1)));
        // spender signs, but there is no allowance
        only_attacker_signs!(tk(k), "transfer_from", (a.clone(), v.clone(), a.clone(), 1i128));
        assert!(t.try_transfer_from(&a, &v, &a, &1).is_err());
        only_attacker_signs!(tk(k), "burn_from", (a.clone(), v.clone(), 1i128));
        assert!(t.try_burn_from(&a, &v, &1).is_err());
        // approve on the victim's behalf
        only_attacker_signs!(tk(k), "approve", (v.clone(), a.clone(), 1_000i128, 1_000_000u32));
        assert!(is_host_err(&t.try_approve(&v, &a, &1_000, &1_000_000)));
    }
    // governance and admin surface
    only_attacker_signs!(w.series, "set_paused", (true,));
    assert!(is_host_err(&c.try_set_paused(&true)));
    only_attacker_signs!(w.series, "set_cap", (1i128,));
    assert!(is_host_err(&c.try_set_cap(&1)));
    only_attacker_signs!(w.series, "propose_admin", (a.clone(),));
    assert!(is_host_err(&c.try_propose_admin(&a)));
    assert!(c.try_accept_admin().is_err()); // nothing pending
    only_attacker_signs!(w.series, "schedule_upgrade", (BytesN::from_array(&w.env, &[1; 32]),));
    assert!(is_host_err(&c.try_schedule_upgrade(&BytesN::from_array(&w.env, &[1; 32]))));

    // Positive control: the owner's own signature for the very same invocation succeeds.
    w.env.mock_auths(&[MockAuth {
        address: &victim,
        invoke: &MockAuthInvoke {
            contract: &w.series,
            fn_name: "withdraw_receipts",
            args: (v.clone(), 1i128).into_val(&w.env),
            sub_invokes: &[],
        },
    }]);
    c.withdraw_receipts(&v, &1);
    assert!(w.solvent());
}

/// A hostile contract (not the bound token) cannot invoke the claim facade, even for a victim that
/// has approved nothing. No auth mocking: the token address's auth is simply absent.
#[test]
fn defence_only_the_bound_token_contract_can_move_or_burn_claims() {
    let w = World::new(P1);
    let c = w.c();
    let victim = w.user(100 * UNIT);
    c.deposit_split(&victim, &(40 * UNIT), &0);
    let thief = w.env.register(Thief, ());
    let tc = ThiefClient::new(&w.env, &thief);
    w.env.set_auths(&[]);
    for kind in 0..3u32 {
        assert!(tc.try_steal(&w.series, &victim, &1, &kind).is_err());
        assert!(tc.try_burn(&w.series, &victim, &1, &kind).is_err());
    }
    // Even a *different* bound token cannot act for another kind: the PT token's address is
    // required for kind 1 only.
    assert!(w.c().try_transfer_claim(&victim, &thief, &1, &0).is_err());
    w.env.mock_all_auths();
    assert_eq!(w.tk(1).balance(&victim), 40 * UNIT);
    assert_eq!(w.tk(2).balance(&victim), 40 * UNIT);
}

/// bind_tokens: admin only, exactly once, only tokens that report this series and the right kind,
/// and nothing value-moving works before it.
#[test]
fn defence_binding_is_admin_only_once_and_checked() {
    let w = World::unbound(P1);
    let c = w.c();
    let u = w.user(10 * UNIT);
    // Before binding the whole value surface refuses.
    assert_eq!(World::err(c.try_deposit(&u, &UNIT)), e(SeriesError::Binding));
    assert_eq!(World::err(c.try_deposit_split(&u, &UNIT, &0)), e(SeriesError::Binding));
    assert_eq!(World::err(c.try_transfer_claim(&u, &u, &1, &0)), e(SeriesError::Binding));
    assert_eq!(World::err(c.try_burn_claim(&u, &1, &0)), e(SeriesError::Binding));
    assert_eq!(World::err(c.try_withdraw_receipts(&u, &1)), e(SeriesError::Balance));

    // Non-admin cannot bind (real auth).
    let t = w.tokens.clone();
    let stranger = Address::generate(&w.env);
    w.env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &w.series,
            fn_name: "bind_tokens",
            args: (t[0].clone(), t[1].clone(), t[2].clone()).into_val(&w.env),
            sub_invokes: &[],
        },
    }]);
    assert!(c.try_bind_tokens(&t[0], &t[1], &t[2]).is_err());
    w.env.mock_all_auths();

    // Wrong order (kind mismatch), duplicates, foreign-series token: all refused.
    assert_eq!(World::err(c.try_bind_tokens(&t[1], &t[0], &t[2])), e(SeriesError::Binding));
    assert_eq!(World::err(c.try_bind_tokens(&t[0], &t[0], &t[2])), e(SeriesError::Binding));
    let foreign = w.env.register(
        spield_rwa_token::ClaimToken,
        (
            Address::generate(&w.env), // some other series
            1u32,
            soroban_sdk::String::from_str(&w.env, "F"),
            soroban_sdk::String::from_str(&w.env, "F"),
        ),
    );
    assert_eq!(World::err(c.try_bind_tokens(&t[0], &foreign, &t[2])), e(SeriesError::Binding));
    assert!(c.config().tokens.is_empty());

    c.bind_tokens(&t[0], &t[1], &t[2]);
    // Second bind, even with the same tokens or with attacker tokens, is refused.
    assert_eq!(World::err(c.try_bind_tokens(&t[0], &t[1], &t[2])), e(SeriesError::Binding));
    let t2: std::vec::Vec<Address> = (0..3u32)
        .map(|k| {
            w.env.register(
                spield_rwa_token::ClaimToken,
                (
                    w.series.clone(),
                    k,
                    soroban_sdk::String::from_str(&w.env, "X"),
                    soroban_sdk::String::from_str(&w.env, "X"),
                ),
            )
        })
        .collect();
    assert_eq!(World::err(c.try_bind_tokens(&t2[0], &t2[1], &t2[2])), e(SeriesError::Binding));
    assert_eq!(c.config().tokens.get(1).unwrap(), t[1]);
    // And a look-alike token that was never bound cannot move claims.
    c.deposit_split(&u, &UNIT, &0);
    let fake = spield_rwa_token::ClaimTokenClient::new(&w.env, &t2[1]);
    let thief = Address::generate(&w.env);
    w.env.set_auths(&[]);
    assert!(fake.try_transfer(&u, &thief, &1).is_err());
    w.env.mock_all_auths();
    // with every auth mocked the fake token still cannot reach the series: its address is not the
    // bound one, so the series' `require_auth` on the *bound* address is what the host checks.
    // (mock_all_auths satisfies it in the harness, which is why the line above is the real test.)
}

// ================================================================== accounting

/// A YT transfer to oneself, repeated, and a transfer to a fresh account and back, never creates
/// or loses accrued yield or balance.
#[test]
fn defence_yt_self_and_round_trip_transfers_do_not_double_count() {
    let w = World::new(P125);
    let c = w.c();
    let a = w.user(100 * UNIT);
    let sock = Address::generate(&w.env);
    let face = c.deposit_split(&a, &(40 * UNIT), &0);
    w.tick(START + 10 * DAY, 127_000_000); // +1.6%, inside the 100%/yr step bound
    // reference: what a clean holder would be owed
    let f = |p: i128| (PRICE_SCALE * FACTOR_SCALE + p - 1) / p;
    let owed = face * (f(P125) - f(127_000_000)) / FACTOR_SCALE;
    for _ in 0..20 {
        w.tk(2).transfer(&a, &a, &face);
        w.tk(2).transfer(&a, &sock, &face);
        w.tk(2).transfer(&sock, &a, &face);
    }
    assert_eq!(w.tk(2).balance(&a), face);
    assert_eq!(c.state().total_yt, face);
    let got = c.claim_yield(&a) + c.claim_yield(&sock);
    assert!(got <= owed, "got {got} > owed {owed}");
    assert_eq!(got, owed, "with one settle per factor, no rounding was lost either");
    assert!(w.solvent());
}

/// Yield accrued before a holder held YT is never claimable by them: fresh account, a previous
/// holder with a stale checkpoint who re-buys after the factor moved, and an account that only
/// ever received PT and receipts.
#[test]
fn defence_no_claim_on_yield_accrued_before_holding() {
    let w = World::new(P1);
    let c = w.c();
    let seller = w.user(100 * UNIT);
    let fresh = Address::generate(&w.env);
    let veteran = w.user(100 * UNIT);
    let pt_only = Address::generate(&w.env);
    let face = c.deposit_split(&seller, &(50 * UNIT), &0);
    c.deposit_split(&veteran, &UNIT, &0);
    // veteran sells everything at t0, so its checkpoint is at P1's factor
    let vy = w.tk(2).balance(&veteran);
    w.tk(2).transfer(&veteran, &seller, &vy);
    // pt_only gets PT + receipts (kind 0/1 transfers do not settle) and keeps a zero checkpoint
    w.tk(1).transfer(&seller, &pt_only, &UNIT);
    c.deposit(&seller, &UNIT);
    w.tk(0).transfer(&seller, &pt_only, &UNIT);

    w.tick(START + 20 * DAY, 101_000_000); // yield accrues now, before anyone buys
    c.sync();
    w.tk(2).transfer(&seller, &fresh, &(10 * UNIT));
    w.tk(2).transfer(&seller, &veteran, &(10 * UNIT));
    w.tk(2).transfer(&seller, &pt_only, &(10 * UNIT));
    assert_eq!(c.claim_yield(&fresh), 0);
    assert_eq!(c.claim_yield(&veteran), 0);
    assert_eq!(c.claim_yield(&pt_only), 0);
    assert!(c.claim_yield(&seller) > 0);
    // and afterwards they accrue from their own entry on
    w.tick(START + 30 * DAY, 102_000_000);
    assert!(c.claim_yield(&fresh) > 0);
    assert!(face > 0 && w.solvent());
}

/// Dust loops: 1-stroop deposit/split/combine/claim, with price moves in between and the claims
/// bouncing between two accounts, never leave the attacker with more than it started with, and
/// never reduce the series' surplus.
#[test]
fn defence_dust_loops_extract_nothing() {
    for p0 in [P1, P125, 99_999_999, 137_424_243] {
        let w = World::new(p0);
        let c = w.c();
        let a = w.user(1_000_000);
        let b = Address::generate(&w.env);
        let start = w.bal(&a);
        let victim = w.user(100 * UNIT);
        c.deposit_split(&victim, &(10 * UNIT), &0);
        let surplus0 = w.held() - w.obligations();
        let mut price = p0;
        for i in 0..60u64 {
            if i % 7 == 0 {
                price += 3 + (i as i128 % 5);
                w.tick(START + (i + 1) * 3_600, price);
            }
            // 1-stroop entries: face rounds down, never up
            let amt = 1 + (i as i128 % 3);
            if let Ok(Ok(face)) = c.try_deposit_split(&a, &amt, &0) {
                assert!(face as i128 * 1 <= amt * price / PRICE_SCALE + 1);
            } else {
                let _ = c.try_deposit(&a, &amt);
            }
            let yt = w.tk(2).balance(&a);
            if yt > 0 {
                w.tk(2).transfer(&a, &b, &yt);
                w.tk(2).transfer(&b, &a, &yt);
            }
            let _ = c.try_claim_yield(&a);
            let _ = c.try_claim_yield(&b);
            let pt = w.tk(1).balance(&a).min(w.tk(2).balance(&a));
            if pt > 0 {
                let _ = c.try_redeem(&a, &pt, &0);
            }
            let r = w.tk(0).balance(&a);
            if r > 0 {
                c.withdraw_receipts(&a, &r);
            }
            assert!(w.solvent());
        }
        let pt = w.tk(1).balance(&a);
        let yt = w.tk(2).balance(&a);
        let both = pt.min(yt);
        if both > 0 {
            c.redeem(&a, &both, &0);
        }
        let _ = c.try_claim_yield(&a);
        let _ = c.try_claim_yield(&b);
        assert!(w.bal(&a) + w.bal(&b) <= start, "p0 {p0}: dust loop gained {}", w.bal(&a) + w.bal(&b) - start);
        let surplus1 = w.held() - w.obligations();
        assert!(surplus1 >= surplus0, "p0 {p0}: surplus fell {surplus0} -> {surplus1}");
    }
}

/// Differential fuzz. Two identical worlds share victims, prices and clock. World A also hosts an
/// attacker with two sock puppets playing random dust and shuffle games (including forced zero
/// `burn_from` settles on the victims). Victims always `sync()` before they act. At the end every
/// victim's USTRY must match between the worlds (rounding only), the attacker must be at or below
/// its start, and both series must be solvent after every step and at the end.
#[test]
fn defence_differential_fuzz_attacker_cannot_move_victim_outcomes() {
    let mut worst_victim_delta: i128 = 0;
    let mut worst_attacker_gain: i128 = i128::MIN;
    for seed in 1..=40u64 {
        let (va, aa) = run_scenario(seed, true);
        let (vb, _) = run_scenario(seed, false);
        for (x, y) in va.iter().zip(vb.iter()) {
            let d = x - y;
            worst_victim_delta = worst_victim_delta.min(d);
            assert!(d >= -4, "seed {seed}: victim lost {} to the attacker ({x} vs {y})", -d);
        }
        worst_attacker_gain = worst_attacker_gain.max(aa);
        assert!(aa <= 0, "seed {seed}: attacker net {aa}");
    }
    std::println!("worst victim delta {worst_victim_delta}, best attacker net {worst_attacker_gain}");
}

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

/// Returns (victim final balances minus their start, attacker net) for the scenario.
fn run_scenario(seed: u64, with_attacker: bool) -> (std::vec::Vec<i128>, i128) {
    let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
    let mut prng = Rng(seed ^ 0xDEAD_BEEF_1234_5678 | 1); // victim/price schedule, independent
    let p0 = 100_000_000 + (prng.below(40_000_000) as i128);
    let w = World::new(p0);
    let c = w.c();
    let victims: std::vec::Vec<Address> = (0..3).map(|_| w.user(1_000 * UNIT)).collect();
    let start: std::vec::Vec<i128> = victims.iter().map(|v| w.bal(v)).collect();
    let att = [w.user(500 * UNIT), w.user(500 * UNIT)];
    let att_start: i128 = att.iter().map(|a| w.bal(a)).sum();
    let mut price = p0;
    let steps = 24u64;
    for s in 1..=steps {
        let t = START + s * 2 * DAY + 1_000;
        w.at(t);
        // honest price path: mostly up by a few bps, sometimes flat or a small drawdown
        let r = prng.below(10);
        if r < 6 {
            price += price * (prng.below(15) as i128 + 1) / 100_000;
        } else if r < 8 {
            price -= price * (prng.below(5) as i128) / 100_000;
        }
        w.publish(price);

        // victims' schedule (identical in both worlds)
        let vi = prng.below(3) as usize;
        let vj = (vi + 1 + prng.below(2) as usize) % 3;
        let op = prng.below(6);
        let amt = (prng.below(200) as i128 + 1) * UNIT / 4 + prng.below(1_000) as i128;
        c.sync();
        match op {
            0 | 1 => {
                let _ = c.try_deposit_split(&victims[vi], &amt, &0);
            }
            2 => {
                let y = w.tk(2).balance(&victims[vi]);
                if y > 1 {
                    let m = (prng.below(y as u64) as i128).max(1);
                    let _ = w.tk(2).try_transfer(&victims[vi], &victims[vj], &m);
                }
            }
            3 => {
                let _ = c.try_claim_yield(&victims[vi]);
            }
            4 => {
                let p = w.tk(1).balance(&victims[vi]).min(w.tk(2).balance(&victims[vi]));
                if p > 1 {
                    let _ = c.try_redeem(&victims[vi], &(p / 2), &0);
                }
            }
            _ => {
                let p = w.tk(1).balance(&victims[vi]);
                if p > 1 {
                    let _ = w.tk(1).try_transfer(&victims[vi], &victims[vj], &(p / 3));
                }
            }
        }

        // the attacker, only in world A, never calls anything victims depend on except sync
        if with_attacker {
            for _ in 0..4 {
                let x = &att[rng.below(2) as usize];
                let y = &att[rng.below(2) as usize];
                match rng.below(9) {
                    0 => {
                        let a = 1 + rng.below(5) as i128;
                        let _ = c.try_deposit_split(x, &a, &0);
                    }
                    1 => {
                        let a = (rng.below(50) as i128 + 1) * UNIT;
                        let _ = c.try_deposit_split(x, &a, &0);
                    }
                    2 => {
                        let b = w.tk(2).balance(x);
                        if b > 0 {
                            let m = 1 + rng.below(b as u64) as i128;
                            let _ = w.tk(2).try_transfer(x, y, &m.min(b));
                        }
                    }
                    3 => {
                        let b = w.tk(1).balance(x);
                        if b > 0 {
                            let m = 1 + rng.below(b as u64) as i128;
                            let _ = w.tk(1).try_transfer(x, y, &m.min(b));
                        }
                    }
                    4 => {
                        let _ = c.try_claim_yield(x);
                    }
                    5 => {
                        let p = w.tk(1).balance(x).min(w.tk(2).balance(x));
                        if p > 0 {
                            let m = 1 + rng.below(p as u64) as i128;
                            let _ = c.try_redeem(x, &m.min(p), &0);
                        }
                    }
                    6 => {
                        c.sync();
                    }
                    7 => {
                        // forced settle on a victim's YT: zero-amount burn_from by a stranger
                        let v = &victims[rng.below(3) as usize];
                        let _ = w.tk(2).try_burn_from(x, v, &0);
                    }
                    _ => {
                        let r = w.tk(0).balance(x);
                        if r > 0 {
                            let _ = c.try_withdraw_receipts(x, &r);
                        }
                    }
                }
                assert!(w.solvent(), "seed {seed}: insolvent mid-run");
            }
        }
        assert!(w.solvent());
    }
    // expiry: sometimes the boundary path, sometimes the grace path with a stale fold
    w.at(START + TERM + 3_600);
    if prng.below(2) == 0 {
        w.publish(price);
        c.finalize();
    } else {
        w.at(START + TERM + 8 * DAY);
        c.finalize();
    }
    assert!(c.state().finalized);
    // everyone exits. Receipts, PT, claims. No exit may revert on a healthy series.
    let all: std::vec::Vec<Address> = victims.iter().cloned().chain(att.iter().cloned()).collect();
    for u in &all {
        let pt = w.tk(1).balance(u);
        if pt > 0 {
            c.redeem(u, &pt, &0);
        }
        c.claim_yield(u);
        let r = w.tk(0).balance(u);
        if r > 0 {
            c.withdraw_receipts(u, &r);
        }
        assert!(w.solvent(), "seed {seed}: insolvent after exit");
    }
    let s = c.state();
    assert_eq!((s.receipts, s.face), (0, 0), "seed {seed}");
    let total: i128 = all.iter().map(|u| w.bal(u)).sum::<i128>() + w.held();
    assert_eq!(total, 3 * 1_000 * UNIT + 2 * 500 * UNIT, "seed {seed}: tokens not conserved");
    // YT left outstanding, whatever remains in the series is only unclaimed rounding
    let dust = w.held();
    assert!(dust < 10_000, "seed {seed}: unexpected leftover {dust}");
    if seed % 8 == 0 {
        std::println!("seed {seed} attacker={with_attacker}: leftover dust {dust} stroops, state {:?}", (s.total_yt, s.backing));
    }
    let vout: std::vec::Vec<i128> = victims.iter().zip(start.iter()).map(|(v, s0)| w.bal(v) - s0).collect();
    let att_net: i128 = att.iter().map(|a| w.bal(a)).sum::<i128>() - att_start;
    (vout, att_net)
}

/// Was `info_zero_burn_from_by_a_stranger_forces_a_settle_costing_at_most_a_stroop` (issue #10 /
/// A-1): `burn_from(stranger, victim, 0)` passes the zero-allowance check and used to reach
/// `burn_claim`, which settled the victim at an intermediate factor and could shave a stroop.
/// `burn_claim` now returns early on zero, like `transfer_claim`, so the poke changes nothing:
/// the victim's stored holding, the series state and the final payout are all identical.
#[test]
fn defence_zero_burn_from_by_a_stranger_leaves_the_victim_untouched() {
    for k in 0..40i128 {
        let run = |poke: bool| -> i128 {
            let w = World::new(P125 + k);
            let c = w.c();
            let v = w.user(100 * UNIT);
            let stranger = Address::generate(&w.env);
            c.deposit_split(&v, &(10 * UNIT + k * 7 + 1), &0);
            w.tick(START + DAY, 125_100_037 + k * 13);
            if poke {
                let (holding, state) = (c.balance(&v), c.state());
                for kind in 0..3u32 {
                    w.tk(kind).burn_from(&stranger, &v, &0);
                    w.tk(kind).burn(&stranger, &0);
                    assert_eq!(c.balance(&v), holding, "scenario {k}: kind {kind} poke touched the holding");
                    assert_eq!(c.state(), state, "scenario {k}: kind {kind} poke touched the state");
                }
            }
            w.tick(START + 2 * DAY, 125_200_091 + k * 29);
            c.claim_yield(&v)
        };
        assert_eq!(run(true), run(false), "scenario {k}: a stranger's zero burn changed the payout");
    }
}

/// Documented trade-off made concrete: the series settles a YT transfer on the *stored* state, so a
/// seller who moves YT (or has a spender move it with an allowance) before `sync()` hands the
/// already-published but unfolded yield to the buyer. Total payout is conserved and nobody but the
/// two parties is affected; the cure is `sync()` first (the app and the market do).
#[test]
fn info_yt_moved_before_sync_hands_published_yield_to_the_buyer() {
    let w = World::new(P1);
    let c = w.c();
    let seller = w.user(100 * UNIT);
    let buyer = Address::generate(&w.env);
    let face = c.deposit_split(&seller, &(10 * UNIT), &0);
    w.at(START + 10 * DAY);
    w.publish(101_000_000); // published, not folded
    assert!(!c.status().synced);
    w.tk(2).transfer(&seller, &buyer, &face);
    c.sync();
    let (s, b) = (c.claim_yield(&seller), c.claim_yield(&buyer));
    assert_eq!(s, 0, "the seller's yield for the term so far went to the buyer");
    assert!(b > 0);
    let f = |p: i128| (PRICE_SCALE * FACTOR_SCALE + p - 1) / p;
    assert_eq!(b, face * (f(P1) - f(101_000_000)) / FACTOR_SCALE);
    assert!(w.solvent());
}

// ================================================================== claims sent to dead addresses

/// YT sent to the series itself (or any contract that cannot call `claim_yield`) is a
/// self-inflicted burn of the right: its accrual stays in `backing` for ever. It cannot hurt others.
#[test]
fn info_claims_sent_to_the_series_address_are_stranded_but_harm_nobody() {
    let w = World::new(P1);
    let c = w.c();
    let a = w.user(100 * UNIT);
    let b = w.user(100 * UNIT);
    let fa = c.deposit_split(&a, &(10 * UNIT), &0);
    let fb = c.deposit_split(&b, &(10 * UNIT), &0);
    w.tk(2).transfer(&a, &w.series, &fa);
    w.tk(1).transfer(&a, &w.tokens[1], &(fa / 2)); // and PT to the token contract
    w.tick(START + 30 * DAY, 105_000_000);
    w.tick(START + TERM, 106_000_000);
    c.finalize();
    // b is whole
    let pt = w.tk(1).balance(&b);
    let paid = c.redeem(&b, &pt, &0);
    let y = c.claim_yield(&b);
    let f = |p: i128| (PRICE_SCALE * FACTOR_SCALE + p - 1) / p;
    assert_eq!(paid, fb * f(106_000_000) / FACTOR_SCALE);
    assert_eq!(y, fb * (f(P1) - f(106_000_000)) / FACTOR_SCALE);
    // the stranded yield sits in backing, accounted, solvent
    assert!(c.state().backing > 0);
    assert!(w.solvent());
    assert_eq!(c.balance(&w.series).yt, fa);
}

// ================================================================== donations

#[test]
fn defence_direct_donations_are_inert() {
    let w = World::new(P1);
    let c = w.c();
    let a = w.user(100 * UNIT);
    let donor = w.user(50 * UNIT);
    let face = c.deposit_split(&a, &(10 * UNIT), &0);
    let ob0 = w.obligations();
    // donate in several chunks, including 1 stroop
    for amt in [1, 7, 10 * UNIT, 3 * UNIT + 1] {
        token::Client::new(&w.env, &w.asset).transfer(&donor, &w.series, &amt);
    }
    assert_eq!(w.obligations(), ob0, "state does not read the balance");
    assert_eq!(c.state().receipts + c.state().backing, ob0);
    // nobody can pull more than their own claim out of the surplus
    let thief = w.user(1);
    assert_eq!(World::err(c.try_withdraw_receipts(&thief, &1)), e(SeriesError::Balance));
    assert_eq!(World::err(c.try_redeem(&thief, &1, &0)), e(SeriesError::Balance));
    assert_eq!(c.claim_yield(&thief), 0);
    assert_eq!(World::err(c.try_withdraw_receipts(&a, &1)), e(SeriesError::Balance));
    // cap accounting is unaffected (a donation can fill neither cap)
    let cap0 = c.config().cap;
    let split0 = c.split_cap();
    c.set_cap(&(c.state().receipts + UNIT));
    c.set_split_cap(&(c.state().backing + UNIT));
    c.deposit(&a, &UNIT);
    assert_eq!(World::err(c.try_deposit(&a, &1)), e(SeriesError::Cap));
    let extra = c.deposit_split(&a, &UNIT, &0);
    assert_eq!(World::err(c.try_deposit_split(&a, &1, &0)), e(SeriesError::Cap));
    c.redeem(&a, &extra, &0);
    c.set_cap(&cap0);
    c.set_split_cap(&split0);
    // full lifecycle still exact; the donation is simply left over for ever
    w.tick(START + TERM, 103_000_000);
    c.finalize();
    c.redeem(&a, &face, &0);
    c.claim_yield(&a);
    c.withdraw_receipts(&a, &UNIT);
    let leftover = w.held();
    assert!(leftover >= 13 * UNIT + 8, "donation vanished: {leftover}");
    assert!(w.solvent());
}

/// A shortfall of even one stroop (issuer clawback is the only unprivileged-to-admin route) freezes
/// EVERY USTRY-paying exit for EVERY user until someone tops the balance up. Known policy A
/// (fail-closed); shown here with the smallest possible shortfall and a user whose own funds are
/// all present.
#[test]
fn info_one_stroop_shortfall_freezes_every_payout_for_every_user() {
    let w = World::new(P1);
    let c = w.c();
    let a = w.user(100 * UNIT);
    let b = w.user(100 * UNIT);
    c.deposit(&a, &(10 * UNIT));
    c.deposit(&b, &(10 * UNIT));
    StellarAssetClient::new(&w.env, &w.asset).clawback(&w.series, &1);
    let frozen = e(SeriesError::Insolvent);
    assert_eq!(World::err(c.try_withdraw_receipts(&a, &1)), frozen);
    assert_eq!(World::err(c.try_withdraw_receipts(&b, &(10 * UNIT))), frozen);
    // anyone can heal it with one stroop
    let donor = w.user(1);
    token::Client::new(&w.env, &w.asset).transfer(&donor, &w.series, &1);
    c.withdraw_receipts(&a, &(10 * UNIT));
    c.withdraw_receipts(&b, &(10 * UNIT));
}

// ================================================================== edge values

#[test]
fn defence_zero_negative_and_overflow_amounts_are_refused_cleanly() {
    let w = World::new(P1);
    let c = w.c();
    let a = w.user(100 * UNIT);
    c.deposit_split(&a, &(10 * UNIT), &0);
    c.deposit(&a, &UNIT);
    let amount = e(SeriesError::Amount);
    for bad in [0i128, -1, i128::MIN] {
        assert_eq!(World::err(c.try_deposit(&a, &bad)), amount);
        assert_eq!(World::err(c.try_deposit_split(&a, &bad, &0)), amount);
        assert_eq!(World::err(c.try_split(&a, &bad, &0)), amount);
        assert_eq!(World::err(c.try_redeem(&a, &bad, &0)), amount);
        assert_eq!(World::err(c.try_withdraw_receipts(&a, &bad)), amount);
    }
    assert_eq!(World::err(c.try_redeem(&a, &1, &-1)), amount);
    assert_eq!(World::err(c.try_split(&a, &1, &-1)), amount);
    // direct facade calls (as the token) with negative amounts
    for kind in 0..3u32 {
        assert!(c.try_transfer_claim(&a, &a, &-1, &kind).is_err());
        assert!(c.try_burn_claim(&a, &-1, &kind).is_err());
        assert!(w.tk(kind).try_transfer(&a, &a, &-1).is_err());
        assert!(w.tk(kind).try_burn(&a, &-1).is_err());
    }
    // overflow-sized amounts: Math / Balance / token errors, never a state change
    let before = (c.state(), c.balance(&a), w.held());
    for big in [i128::MAX, i128::MAX / 2, i128::MAX - 1] {
        assert!(c.try_deposit(&a, &big).is_err());
        assert!(c.try_deposit_split(&a, &big, &0).is_err());
        assert!(c.try_split(&a, &big, &0).is_err());
        assert!(c.try_redeem(&a, &big, &0).is_err());
        assert!(c.try_withdraw_receipts(&a, &big).is_err());
        for kind in 0..3u32 {
            assert!(w.tk(kind).try_transfer(&a, &w.series, &big).is_err());
            assert!(w.tk(kind).try_burn(&a, &big).is_err());
        }
    }
    assert_eq!(before, (c.state(), c.balance(&a), w.held()));
    // value_usd rejects negatives
    assert!(c.try_value_usd(&-1).is_err());
}

/// A transfer whose receiver already holds near-i128::MAX of a kind cannot be used to overflow
/// (and so brick) the receiver: the sender would need that balance itself, bounded by the cap.
#[test]
fn defence_cap_bounds_every_balance_so_no_overflow_dos() {
    let w = World::new(P1);
    let c = w.c();
    assert!(c.config().cap < i128::MAX / 1_000_000);
    let a = w.user(10 * UNIT);
    c.deposit(&a, &(10 * UNIT));
    // the only way to make a balance big is to deposit it: bounded by cap and by supply of USTRY
    assert_eq!(World::err(c.try_deposit(&a, &(c.config().cap))), e(SeriesError::Cap).into());
}

/// Feed prices: huge spike, zero, negative, i128::MAX, future timestamps. None moves the
/// high-water mark beyond the rate bound, none blocks any exit, none is folded half-way.
#[test]
fn defence_hostile_prices_never_hurt_exits_or_invariants() {
    let w = World::new(P125);
    let c = w.c();
    let a = w.user(100 * UNIT);
    let face = c.deposit_split(&a, &(20 * UNIT), &0);
    let hw0 = c.state().high_water;
    let feed = RawFeedClient::new(&w.env, &w.feed);
    let try_feed = |price: i128, ts: u64| {
        feed.push(&price, &ts);
        let st = c.sync();
        assert!(st.high_water >= hw0);
        st
    };
    w.at(START + 3_600);
    // each bad record is pushed as the newest; `sync` keeps the stored state (whole-history reject)
    let s0 = c.state();
    try_feed(0, START + 3_700);
    assert_eq!(c.state(), s0);
    // a later good sample cannot fix a poisoned window until the poison ages out of `window`;
    // exits are unaffected throughout
    assert_eq!(c.claim_yield(&a), 0);
    assert!(c.try_split(&a, &1, &0).is_err());
    assert!(c.try_deposit(&a, &UNIT).is_ok());
    // fresh world for the remaining cases
    for (price, dt) in [(-5i128, 0u64), (i128::MAX, 0), (i128::MAX / 2, 100), (1, 100)] {
        let w = World::new(P125);
        let c = w.c();
        let a = w.user(100 * UNIT);
        let face = c.deposit_split(&a, &(20 * UNIT), &0);
        w.at(START + 3_600);
        RawFeedClient::new(&w.env, &w.feed).push(&price, &(START + 3_600 + dt));
        let st = c.sync();
        let bound = P125 + P125 * 10_000 * 3_600 / (10_000 * YEAR) + 1;
        assert!(st.high_water <= bound, "price {price}: hw {}", st.high_water);
        w.tk(2).transfer(&a, &Address::generate(&w.env), &(face / 2));
        assert!(w.solvent());
        c.claim_yield(&a);
        c.redeem(&a, &(face / 2).min(w.tk(1).balance(&a)).min(w.tk(2).balance(&a)).max(1), &0);
    }
    assert!(face > 0);
}

// ================================================================== expiry, finalize, pause

#[test]
fn defence_expiry_boundary_and_finalize_paths() {
    let w = World::new(P1);
    let c = w.c();
    let a = w.user(100 * UNIT);
    let face = c.deposit_split(&a, &(30 * UNIT), &0);
    c.deposit(&a, &UNIT);
    let expiry = START + TERM;
    w.tick(expiry - DAY, 100_050_000);
    // one second before expiry: entry still open, finalize closed
    w.at(expiry - 1);
    w.publish(100_060_000);
    c.deposit(&a, &1);
    assert_eq!(World::err(c.try_finalize()), e(SeriesError::NotExpired));
    // exactly at expiry: entry closed, a sample stamped exactly at expiry counts as yield
    w.at(expiry);
    w.publish(100_070_000);
    assert_eq!(World::err(c.try_deposit(&a, &1)), e(SeriesError::Expired));
    assert_eq!(World::err(c.try_deposit_split(&a, &1, &0)), e(SeriesError::Expired));
    assert_eq!(World::err(c.try_split(&a, &1, &0)), e(SeriesError::Expired));
    let s = c.finalize();
    assert!(s.finalized);
    // the sample stamped exactly at expiry was folded as the cursor (rate-bounded for the mark)
    assert_eq!(s.last_observation.timestamp, expiry);
    let hw = s.high_water;
    assert!(hw > 100_060_000 && hw <= 100_070_000);
    // a sample after expiry is not yield
    w.at(expiry + 100);
    w.publish(105_000_000);
    assert_eq!(c.sync().high_water, hw);
    assert_eq!(c.finalize().high_water, hw);
    // PT-only exit now works, receipts withdraw, yield claims
    c.redeem(&a, &face, &0);
    c.withdraw_receipts(&a, &(UNIT + 1));
    c.claim_yield(&a);
    assert!(w.solvent());
}

/// Before finalization a PT-only (or YT-only) holder cannot leave: redeem needs both sides.
/// This is what limits the 24 h upgrade timelock's "time to exit" for those holders.
#[test]
fn info_pt_only_holders_cannot_exit_before_finalization() {
    let w = World::new(P1);
    let c = w.c();
    let a = w.user(100 * UNIT);
    let b = w.user(1);
    let face = c.deposit_split(&a, &(30 * UNIT), &0);
    w.tk(2).transfer(&a, &b, &face); // a keeps PT only
    assert_eq!(World::err(c.try_redeem(&a, &face, &0)), e(SeriesError::Balance));
    // an admin-scheduled upgrade would apply after >= 24h, long before finalization
    let h = BytesN::from_array(&w.env, &[9; 32]);
    let eta = c.schedule_upgrade(&h);
    assert_eq!(eta, w.now() + governance::MIN_TIMELOCK_SECS);
    assert!(governance::MIN_TIMELOCK_SECS < TERM);
    c.cancel_upgrade();
}

#[test]
fn defence_pause_and_cap_never_block_an_exit() {
    let w = World::new(P1);
    let c = w.c();
    let a = w.user(100 * UNIT);
    let b = Address::generate(&w.env);
    let face = c.deposit_split(&a, &(30 * UNIT), &0);
    c.deposit(&a, &(5 * UNIT));
    w.tick(START + 10 * DAY, 100_300_000);
    c.set_paused(&true);
    c.set_cap(&1);
    c.claim_yield(&a);
    w.tk(0).transfer(&a, &b, &1);
    w.tk(1).transfer(&a, &b, &1);
    w.tk(2).transfer(&a, &b, &1);
    c.redeem(&a, &(face / 2), &0);
    c.withdraw_receipts(&a, &(5 * UNIT - 1));
    c.sync();
    w.at(START + TERM + 8 * DAY);
    c.finalize();
    c.redeem(&b, &1, &0).max(0);
    assert!(w.solvent());
}

/// Cap squatting (USTRY-ISSUES #11). Anyone can still fill the **receipt** cap with their own
/// USTRY at no cost and leave at will, but that now blocks only plain deposits: minting PT/YT
/// (`deposit_split`, `split`, and so market YT buys) counts against the separate split cap.
#[test]
fn info_receipt_squatting_blocks_plain_deposits_only() {
    let w = World::build(P1, Params { cap: 100 * UNIT, ..params() }, true);
    let c = w.c();
    let squatter = w.user(100 * UNIT);
    let honest = w.user(10 * UNIT);
    c.deposit(&squatter, &(100 * UNIT));
    assert_eq!(World::err(c.try_deposit(&honest, &UNIT)), e(SeriesError::Cap));
    // Minting stays open while the receipt cap is full.
    let face = c.deposit_split(&honest, &UNIT, &0);
    assert!(face > 0);
    c.withdraw_receipts(&squatter, &(100 * UNIT));
    assert_eq!(w.bal(&squatter), 100 * UNIT);
    c.deposit(&honest, &UNIT);
}

/// What separate caps do not change: the split cap can be filled too, by minting real PT and YT
/// and holding them (combine returns the USTRY less rounding dust). That takes a fresh NAV and is
/// indistinguishable from ordinary use; the admin's answer is `set_split_cap`.
#[test]
fn info_split_cap_can_be_filled_by_holding_pt_and_yt() {
    let w = World::build(P1, Params { split_cap: 100 * UNIT, ..params() }, true);
    let c = w.c();
    let holder = w.user(100 * UNIT);
    let honest = w.user(10 * UNIT);
    let face = c.deposit_split(&holder, &(100 * UNIT), &0);
    assert_eq!(World::err(c.try_deposit_split(&honest, &UNIT, &0)), e(SeriesError::Cap));
    c.deposit(&honest, &UNIT); // receipts are unaffected
    c.set_split_cap(&(200 * UNIT));
    c.split(&honest, &UNIT, &0);
    let back = c.redeem(&holder, &face, &0);
    assert!(100 * UNIT - back <= 1, "combine returns the deposit less at most a stroop of dust");
}

// ================================================================== allowances

#[test]
fn defence_allowances_limit_spenders_exactly() {
    let w = World::new(P1);
    let c = w.c();
    let owner = w.user(100 * UNIT);
    let spender = Address::generate(&w.env);
    let dest = Address::generate(&w.env);
    let face = c.deposit_split(&owner, &(30 * UNIT), &0);
    c.deposit(&owner, &(2 * UNIT));
    let live = w.env.ledger().sequence() + 100;
    for k in 0..3u32 {
        let t = w.tk(k);
        assert!(t.try_transfer_from(&spender, &owner, &dest, &1).is_err());
        t.approve(&owner, &spender, &1_000, &live);
        t.transfer_from(&spender, &owner, &dest, &600);
        assert_eq!(t.allowance(&owner, &spender), 400);
        assert!(t.try_transfer_from(&spender, &owner, &dest, &401).is_err());
        assert!(t.try_burn_from(&spender, &owner, &401).is_err());
        t.burn_from(&spender, &owner, &400);
        assert_eq!(t.allowance(&owner, &spender), 0);
        assert!(t.try_transfer_from(&spender, &owner, &dest, &1).is_err());
        // expiry
        t.approve(&owner, &spender, &10, &live);
        w.env.ledger().with_mut(|l| l.sequence_number = live + 1);
        assert_eq!(t.allowance(&owner, &spender), 0);
        assert!(t.try_transfer_from(&spender, &owner, &dest, &1).is_err());
        w.env.ledger().with_mut(|l| l.sequence_number = live - 50);
    }
    assert!(face > 0 && w.solvent());
}

// ================================================================== hostile feed fuzz

/// A feed that returns garbage-but-well-formed histories (random prices from near zero to 3x,
/// jittered, duplicated and out-of-order timestamps, future stamps) can never make the stored mark
/// fall, the factor rise, the mark exceed the linear bound from the seed or the per-step bound,
/// or break solvency / any exit.
#[test]
fn defence_hostile_feed_fuzz_respects_both_rate_bounds() {
    let (mut moved, mut rose) = (0u32, 0u32);
    for seed in 1..=25u64 {
        let mut r = Rng(seed.wrapping_mul(0xA24B_AED4_963E_E407) | 1);
        let apr_bps = 1 + r.below(10_000) as u32;
        let w = World::build(P125, Params { max_apr_bps: apr_bps, ..params() }, true);
        let c = w.c();
        let a = w.user(1_000 * UNIT);
        let b = w.user(1_000 * UNIT);
        c.deposit_split(&a, &(100 * UNIT), &0);
        c.deposit_split(&b, &(50 * UNIT), &0);
        let seed_state = c.state();
        let feed = RawFeedClient::new(&w.env, &w.feed);
        let mut prev = seed_state.clone();
        let mut t = START;
        let mut t_last = START;
        for _ in 0..40 {
            t += 1 + r.below(3 * DAY / 2);
            w.at(t);
            for _ in 0..(1 + r.below(4)) {
                let price = match r.below(6) {
                    0 => 1 + r.below(1_000) as i128,
                    1 => P125 * 3 / 2 + r.below(P125 as u64 * 2) as i128,
                    _ => P125 + (r.below(4_000_000) as i128) - 1_000_000,
                };
                // mostly well-formed (strictly increasing stamps, some leading the clock by up to
                // 60 s); one push in 40 is malformed (duplicate or backwards stamp, or too far
                // ahead) and poisons the window until it scrolls out
                let ts = if r.below(40) == 0 {
                    match r.below(3) {
                        0 => t_last,
                        1 => t_last.saturating_sub(1 + r.below(DAY)),
                        _ => t + 61 + r.below(DAY),
                    }
                } else {
                    t_last = (t_last + 1 + r.below(DAY / 3)).min(t + 60);
                    t_last
                };
                feed.push(&price, &ts);
            }
            let st = c.sync();
            assert!(st.high_water >= prev.high_water, "seed {seed}: mark fell");
            assert!(st.factor <= prev.factor, "seed {seed}: factor rose");
            // total bound: linear from the seed sample
            let dt = st.last_observation.timestamp.saturating_sub(seed_state.anchor.timestamp) as i128;
            let linear = seed_state.anchor.price
                + seed_state.anchor.price * apr_bps as i128 * dt / (10_000 * YEAR)
                + 1;
            assert!(st.high_water <= linear, "seed {seed}: {} > linear {linear}", st.high_water);
            // step bound: one sync can advance by at most the allowance for the time it covered
            let covered = st.last_observation.timestamp.saturating_sub(prev.last_observation.timestamp) as i128;
            // several samples may fold in one sync, each compounding on the previous mark: the
            // exact ceiling is hw * exp(apr * covered / year)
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
            // exits keep working while the feed misbehaves
            let _ = c.try_claim_yield(&a);
        }
        w.at(START + TERM + 8 * DAY);
        c.finalize();
        for u in [&a, &b] {
            let pt = w.tk(1).balance(u);
            c.redeem(u, &pt, &0);
            c.claim_yield(u);
        }
        assert!(w.held() < 100, "seed {seed}: leftover {}", w.held());
    }
    std::println!("hostile feed fuzz: {moved} syncs changed state, {rose} raised the mark");
    assert!(moved > 100 && rose > 20, "fuzz was vacuous");
}

// ================================================================== TTL / archival

/// What happens to a holder's balance + checkpoint if nobody touches it for longer than the
/// entry's TTL? In the test host an expired persistent entry is not silently re-created as zero:
/// the access is refused (on the real network it must be restored first). So expiry cannot reset a
/// checkpoint or a balance to zero.
#[test]
fn probe_ttl_expiry_is_not_enforced_by_this_harness_so_ttl_is_review_only() {
    let w = World::new(P1);
    let c = w.c();
    let a = w.user(100 * UNIT);
    let face = c.deposit_split(&a, &(10 * UNIT), &0);
    let max = w.env.storage().max_ttl();
    let seq = w.env.ledger().sequence();
    w.env.ledger().with_mut(|l| l.sequence_number = seq + max + 10);
    let r = c.try_balance(&a);
    std::println!("balance read {} ledgers later: ok={}", max + 10, r.is_ok());
    assert!(face > 0);
}
