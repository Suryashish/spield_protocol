#![no_std]
//! # spield-ustry-market — the PT/USTRY AMM
//!
//! `srmarket`'s Pendle-style curve, bound to a [`spield-ustry-series`] instead of the Blend
//! yield engine. PT trades against **genuine USTRY**, never against raw USDC.
//!
//! ## Why the Blend curve carries over unchanged
//! The two engines are the same model with different names:
//!
//! | Blend stack (`yield`) | USTRY series |
//! |---|---|
//! | SR share | the USTRY token itself (NAV-accreting, so the pool's non-PT half earns) |
//! | PY index = SR exchange rate | high-water NAV, `FACTOR_SCALE / factor` |
//! | `mint_py`: face = SR × index | `split`: face = ⌊amount × FACTOR_SCALE / factor⌋ |
//! | PT redeems face ÷ index | `redeem` pays ⌊face × factor / FACTOR_SCALE⌋ |
//! | YT transfer hook settles both sides | the YT claim token settles both sides |
//!
//! So [`curve`] is the **same source file** as `srmarket` (included by path, not copied), and
//! every value-moving conversion below uses the series' own `factor` and rounding, so a split or
//! redeem the market performs always reconciles with what it priced to the stroop.
//!
//! ## What is different, and how it is handled
//! * **The index needs the oracle.** Every trade calls `series.sync()` first (a best-effort NAV
//!   fold) and prices on the factor it returns — the same rule as `srmarket`'s mutating
//!   `py_index_current` (`FINAL_CHECK.md` V2-01: pricing on a stale index moves value). LP exits
//!   never touch the oracle.
//! * **YT buys need fresh, non-drawdown NAV**, because `split` is the series' only strict-NAV
//!   path. When the feed is stale or NAV is below its high-water mark, `buy_yt_exact_out` refuses
//!   with a specific [`MarketError`]. PT swaps, YT sales and LP exits keep working.
//! * **Issuer clawback.** USTRY has `auth_clawback_enabled`. If USTRY is clawed back from this
//!   pool, trading fails closed ([`MarketError::PoolCustodyShortfall`]) — but LP exits stay open
//!   and pay every LP the *same* pro-rata share of what is actually held, so there is no race to
//!   exit. If the shortfall is later restored, the remaining LPs recover it. A clawback from the
//!   *series* freezes its USTRY payouts (its policy A), which blocks YT trades only.
//! * **No USDC router.** USDC ↔ USTRY is a classic Stellar DEX path payment, which a contract
//!   cannot invoke and a transaction cannot combine with a contract call. The app converts first,
//!   then trades — two signatures, stated up front.
//!
//! ## Call graph is one-directional
//! ```text
//! User -> Market -> Series -> (SEP-40 feed, USTRY SAC, claim tokens)
//! ```
//! Nothing calls back into the market.

#[path = "../../srmarket/src/curve.rs"]
mod curve;
mod events;
mod storage;

#[cfg(test)]
mod test;
#[cfg(test)]
mod review_b_test;
#[cfg(test)]
mod review_c_test;
#[cfg(test)]
mod review_e_test;

#[cfg(all(test, feature = "wasm-budget"))]
mod wasm_budget_test;
#[cfg(all(test, feature = "wasm-budget"))]
mod wasm_rent_test;

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, token, Address,
    BytesN, Env, String, Vec,
};
use spield_shared::{governance, math, Error, SCALAR_12};

/// Minimum liquidity permanently locked in the pool on first deposit (share-inflation guard).
pub const MINIMUM_LIQUIDITY: i128 = 1_000;

/// Hard ceiling on the treasury's share of swap fees.
pub const MAX_TREASURY_FEE_SHARE_BPS: u32 = 5_000;

/// Hard ceiling on the annualized fee root (SCALAR_12) — 5%/yr.
pub const MAX_LN_FEE_ROOT: i128 = SCALAR_12 / 20;

/// The PT share of pool value (SCALAR_12) a trade or the first deposit may leave the pool at.
/// The curve refuses to price at all outside 0.5%–99.5%, and NAV growth keeps lowering the PT
/// share between trades, so a pool left just inside that band could later fall out of it and
/// never trade again. Keeping trades inside 1%–99% leaves a 2× margin for that drift; a trade
/// that moves an already-outside pool back towards balance is always allowed.
pub const SAFE_MIN_PROPORTION: i128 = SCALAR_12 / 100;
pub const SAFE_MAX_PROPORTION: i128 = SCALAR_12 - SCALAR_12 / 100;

/// The series' factor scale (`spield_ustry_series::FACTOR_SCALE`).
pub const FACTOR_SCALE: i128 = 1_000_000_000_000_000_000;

/// Errors specific to the USTRY series binding. Numbered above every `spield_shared::Error`
/// code so the two ranges never collide on the wire.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum MarketError {
    /// The series' NAV feed could not be read or failed validation. YT buys wait for it.
    NavUnavailable = 120,
    /// The newest NAV sample is older than the series' `max_age`. YT buys wait for a fresh one.
    NavStale = 121,
    /// NAV is below its high-water mark, so the series refuses new splits. YT buys wait.
    NavDrawdown = 122,
    /// The series is paused for new exposure. YT buys wait; everything else is open.
    SeriesPaused = 123,
    /// The series' deposit cap is reached. YT buys mint new exposure, so they wait.
    SeriesCapReached = 124,
    /// The series' USTRY custody is short (issuer clawback); it pays no USTRY until restored.
    SeriesCustodyFrozen = 125,
    /// This pool holds less USTRY or PT than its recorded reserves (issuer clawback). Trading is
    /// refused until restored; LP exits stay open, paid pro-rata from what is held.
    PoolCustodyShortfall = 126,
    /// The series has no bound receipt/PT/YT tokens, or they do not point back at it.
    SeriesNotBound = 127,
    /// The series refused the operation for a reason not listed above.
    SeriesRejected = 128,
    /// No fee-parameter change is scheduled.
    NoPendingChange = 129,
}

// ------------------------------------------------------------------ series interface
//
// Mirrors of `spield-ustry-series` types. Soroban structs travel as symbol-keyed maps, so these
// decode iff field names and types match exactly — pinned by the tests, which run the real series.

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SeriesConfig {
    pub admin: Address,
    pub tokens: Vec<Address>,
    pub paused: bool,
    pub asset: Address,
    pub oracle: Address,
    pub expiry: u64,
    pub max_age: u64,
    pub grace: u64,
    pub max_apr_bps: u32,
    pub cap: i128,
    pub window: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SeriesState {
    pub total_yt: i128,
    pub high_water: i128,
    pub factor: i128,
    pub last_observation: PriceData,
    pub anchor: PriceData,
    pub finalized: bool,
    pub receipts: i128,
    pub face: i128,
    pub backing: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SeriesStatus {
    pub state: SeriesState,
    pub oracle_ok: bool,
    pub fresh: bool,
    pub entry_open: bool,
    pub boundary_seen: bool,
    pub finalizable: bool,
    pub synced: bool,
}

#[soroban_sdk::contractclient(name = "SeriesClient")]
pub trait Series {
    fn config(env: Env) -> SeriesConfig;
    fn state(env: Env) -> SeriesState;
    fn status(env: Env) -> SeriesStatus;
    fn sync(env: Env) -> SeriesState;
    fn deposit_split(env: Env, owner: Address, amount: i128, min_face: i128) -> i128;
    fn redeem(env: Env, owner: Address, face: i128, min_tokens: i128) -> i128;
}

#[soroban_sdk::contractclient(name = "ClaimTokenClient")]
pub trait ClaimToken {
    fn series(env: Env) -> Address;
    fn kind(env: Env) -> u32;
}

/// `spield_ustry_series::SeriesError` codes the market translates.
mod series_code {
    pub const ORACLE_UNAVAILABLE: u32 = 6;
    pub const ORACLE_STALE: u32 = 7;
    pub const DRAWDOWN: u32 = 9;
    pub const INSOLVENT: u32 = 12;
    pub const PAUSED: u32 = 14;
    pub const CAP: u32 = 15;
}

fn isqrt(n: i128) -> i128 {
    if n <= 0 {
        return 0;
    }
    let mut x = n;
    let mut y = (x + 1) / 2;
    while y < x {
        x = y;
        y = (x + n / x) / 2;
    }
    x
}

#[contract]
pub struct UstryMarket;

#[contractimpl]
impl UstryMarket {
    pub fn __constructor(env: Env, admin: Address, treasury: Address) {
        storage::set_admin(&env, &admin);
        storage::set_treasury(&env, &treasury);
        storage::set_paused(&env, false);
        governance::init(&env);
        storage::bump_instance(&env);
    }

    /// One-shot, admin-gated init. The market **discovers** PT, YT, the asset and expiry from the
    /// series, and checks that the claim tokens point back at it, so it cannot be wired to a
    /// foreign settlement asset (`tofix.md` #19's class).
    ///
    /// * `scalar_root` — curve steepness (price impact only; the anchor is dynamic). YT price
    ///   impact is large because a small PT price move is a big share of YT's small price, so a
    ///   flatter curve matters more here than on Blend.
    /// * `ln_fee_root` — **annualized** fee root, SCALAR_12. A YT trader pays roughly
    ///   `ln_fee_root ÷ yield` of the YT's value per side, which bites harder at USTRY's ~3.5% NAV
    ///   growth than on a higher-yield source. Both dials are swept in
    ///   `calibrate_the_fee_root_and_scalar_for_ustry`.
    /// * `initial_apy` — the rate the pool opens at, SCALAR_12 fraction (any seed ratio works).
    /// * `treasury_fee_share_bps` — protocol share of each swap fee, ≤ [`MAX_TREASURY_FEE_SHARE_BPS`].
    pub fn initialize(
        env: Env,
        series: Address,
        scalar_root: i128,
        ln_fee_root: i128,
        initial_apy: i128,
        treasury_fee_share_bps: u32,
    ) {
        if storage::is_initialized(&env) {
            panic_with_error!(&env, Error::AlreadyInitialized);
        }
        storage::get_admin(&env).require_auth();
        if scalar_root <= 0 || initial_apy < 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        if !(0..=MAX_LN_FEE_ROOT).contains(&ln_fee_root) {
            panic_with_error!(&env, Error::FeeNotAllowed);
        }
        if treasury_fee_share_bps > MAX_TREASURY_FEE_SHARE_BPS {
            panic_with_error!(&env, Error::FeeShareTooHigh);
        }

        let cfg = SeriesClient::new(&env, &series).config();
        if cfg.tokens.len() != 3 {
            panic_with_error!(&env, MarketError::SeriesNotBound);
        }
        let pt = cfg.tokens.get(1).unwrap();
        let yt = cfg.tokens.get(2).unwrap();
        for (kind, t) in [(1u32, &pt), (2u32, &yt)] {
            let c = ClaimTokenClient::new(&env, t);
            if c.series() != series || c.kind() != kind {
                panic_with_error!(&env, MarketError::SeriesNotBound);
            }
        }
        if token::Client::new(&env, &cfg.asset).decimals() != 7 {
            panic_with_error!(&env, Error::UnexpectedDecimals);
        }
        if cfg.expiry <= env.ledger().timestamp() {
            panic_with_error!(&env, Error::SeriesExpired);
        }
        let ln_rate = curve::try_ln_rate_from_apy(&env, initial_apy)
            .unwrap_or_else(|e| panic_with_error!(&env, e));
        let factor = SeriesClient::new(&env, &series).state().factor;
        if factor <= 0 {
            panic_with_error!(&env, MarketError::SeriesRejected);
        }

        storage::set_initialized(&env);
        storage::set_last_factor(&env, factor);
        storage::set_series(&env, &series);
        storage::set_pt(&env, &pt);
        storage::set_yt(&env, &yt);
        storage::set_asset(&env, &cfg.asset);
        storage::set_expiry(&env, cfg.expiry);
        storage::set_scalar_root(&env, scalar_root);
        storage::set_ln_fee_root(&env, ln_fee_root);
        storage::set_last_ln_implied_rate(&env, ln_rate);
        storage::set_treasury_fee_share_bps(&env, treasury_fee_share_bps);
        storage::bump_instance(&env);

        events::initialized(
            &env,
            &series,
            &pt,
            &yt,
            &cfg.asset,
            cfg.expiry,
            scalar_root,
            ln_fee_root,
            ln_rate,
        );
    }

    // ================= liquidity =================

    /// Add `pt_in` PT and `asset_in` USTRY. The first LP sets the reserve ratio; because the
    /// anchor is dynamic, **any** ratio opens the pool at the configured rate. Later LPs mint
    /// `min(by_pt, by_asset)` and pass `min_shares` as their slippage bound (0 = the pool's own
    /// 0.1% ratio band).
    ///
    /// **Opening the pool needs the admin's signature as well as the LP's, and a ratio inside the
    /// safe band.** `MINIMUM_LIQUIDITY` locks a sliver of the first deposit's ratio in the pool for
    /// ever, so a hostile first deposit at an extreme ratio would leave the market permanently
    /// untradeable (proper-test-of-ustry.md M-1; ustry-fixes-2026-11-17.md #2). The two checks are
    /// independent: the band also protects an admin seed from a fat-fingered ratio. The same goes
    /// for reopening a pool every LP has left (only the locked `MINIMUM_LIQUIDITY` shares remain,
    /// so the dust ratio would otherwise let anyone re-seed it). A reopen is priced at the share
    /// price the locked shares imply, so the dust stays locked. Every deposit into a live pool is
    /// permissionless.
    pub fn add_liquidity(
        env: Env,
        lp: Address,
        pt_in: i128,
        asset_in: i128,
        min_shares: i128,
    ) -> i128 {
        Self::ensure_can_trade(&env);
        lp.require_auth();
        if pt_in <= 0 || asset_in <= 0 || min_shares < 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        let pt_res = storage::pt_reserve(&env);
        let as_res = storage::asset_reserve(&env);
        let total = storage::total_shares(&env);

        // A pool whose every LP has exited still holds the locked `MINIMUM_LIQUIDITY` shares and the
        // dust reserves behind them. It is empty for every purpose that matters here, so it is
        // reopened like a fresh pool: admin signature, safe band (issue #12).
        let reopen = total > 0 && total <= MINIMUM_LIQUIDITY;

        let (user_shares, total_shares_to_add, actual_pt, actual_as) =
            if total == 0 || reopen || pt_res == 0 || as_res == 0 {
                let admin = storage::get_admin(&env);
                if admin != lp {
                    admin.require_auth();
                }
                let s = isqrt(
                    math::mul_div_floor(&env, pt_in, asset_in, 1)
                        .unwrap_or_else(|e| panic_with_error!(&env, e)),
                );
                if s <= MINIMUM_LIQUIDITY {
                    panic_with_error!(&env, Error::InvalidAmount);
                }
                // Any ratio *inside* the safe band opens at the configured rate, but a seed
                // outside it would leave a pool the curve never prices. (Only the admin can
                // seed now; this still guards that seed against a bad ratio.)
                // Valued at the factor `initialize` cached: no oracle read, and the series factor
                // only falls, so this is the conservative side.
                let index = Self::index_of(&env, storage::last_factor(&env));
                // On a reopen the dust stays in the pool, so the band is checked on the reserves
                // the pool will actually hold.
                let (new_pt, new_as) = if reopen {
                    (
                        pt_res
                            .checked_add(pt_in)
                            .unwrap_or_else(|| panic_with_error!(&env, Error::MathOverflow)),
                        as_res
                            .checked_add(asset_in)
                            .unwrap_or_else(|| panic_with_error!(&env, Error::MathOverflow)),
                    )
                } else {
                    (pt_in, asset_in)
                };
                let prop = Self::pt_proportion(&env, new_pt, new_as, index);
                if !(SAFE_MIN_PROPORTION..=SAFE_MAX_PROPORTION).contains(&prop) {
                    panic_with_error!(&env, Error::ImbalancedLiquidity);
                }
                if reopen {
                    // The locked shares already exist and keep the dust: mint at the share price
                    // they imply (pool value per share, USTRY valued at `index`), so the reopening
                    // LP's claim equals its deposit and the dust is not handed to anyone. The ratio
                    // is the admin's to choose, which a proportional add would not allow. A later
                    // full exit leaves exactly `MINIMUM_LIQUIDITY` again.
                    let value = |pt: i128, asset: i128| -> i128 {
                        let usd = math::mul_div_floor(&env, asset, index, SCALAR_12)
                            .unwrap_or_else(|e| panic_with_error!(&env, e));
                        pt.checked_add(usd)
                            .unwrap_or_else(|| panic_with_error!(&env, Error::MathOverflow))
                    };
                    let v_dust = value(pt_res, as_res);
                    let minted = if v_dust > 0 {
                        let u = math::mul_div_floor(&env, value(pt_in, asset_in), total, v_dust)
                            .unwrap_or_else(|e| panic_with_error!(&env, e));
                        // As on a first deposit: too few shares would make the exit round coarsely.
                        if u <= MINIMUM_LIQUIDITY {
                            panic_with_error!(&env, Error::InvalidAmount);
                        }
                        u
                    } else {
                        s - total
                    };
                    (minted, minted, pt_in, asset_in)
                } else {
                    (s - MINIMUM_LIQUIDITY, s, pt_in, asset_in)
                }
            } else {
                let by_pt = math::mul_div_floor(&env, pt_in, total, pt_res)
                    .unwrap_or_else(|e| panic_with_error!(&env, e));
                let by_as = math::mul_div_floor(&env, asset_in, total, as_res)
                    .unwrap_or_else(|e| panic_with_error!(&env, e));
                let (lo, hi) = if by_pt < by_as { (by_pt, by_as) } else { (by_as, by_pt) };
                if min_shares == 0 && hi - lo > (hi / 1000) + 1 {
                    panic_with_error!(&env, Error::ImbalancedLiquidity);
                }
                let shares = lo;
                let actual_pt = math::mul_div_floor(&env, shares, pt_res, total)
                    .unwrap_or_else(|e| panic_with_error!(&env, e));
                let actual_as = math::mul_div_floor(&env, shares, as_res, total)
                    .unwrap_or_else(|e| panic_with_error!(&env, e));
                (shares, shares, actual_pt, actual_as)
            };

        if user_shares <= 0 || actual_pt <= 0 || actual_as <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        if user_shares < min_shares {
            panic_with_error!(&env, Error::SlippageExceeded);
        }

        let me = env.current_contract_address();
        token::Client::new(&env, &storage::get_pt(&env)).transfer(&lp, &me, &actual_pt);
        token::Client::new(&env, &storage::get_asset(&env)).transfer(&lp, &me, &actual_as);

        storage::set_pt_reserve(&env, pt_res + actual_pt);
        storage::set_asset_reserve(&env, as_res + actual_as);
        storage::set_total_shares(&env, total + total_shares_to_add);
        storage::save_shares(&env, &lp, storage::shares_of(&env, &lp) + user_shares);
        // Proportional adds are rate-neutral; the stored state is current enough for that. A reopen
        // keeps the last rate as well: anchoring on the dust ratio would let an inherited, arbitrary
        // ratio decide the new rate, where a first deposit opens at the configured one.
        if !reopen {
            Self::sync_implied_rate(&env, pt_res, as_res, Self::index_view(&env));
        }
        storage::bump_instance(&env);

        events::added(&env, &lp, actual_pt, actual_as, user_shares);
        Self::assert_sane(&env);
        user_shares
    }

    /// Burn `shares` and return the proportional PT + USTRY. **Open while paused, after expiry,
    /// during an oracle outage and after a clawback** — it never calls the oracle.
    ///
    /// If the pool holds less than its recorded reserves (issuer clawback), each leg is paid
    /// pro-rata from `min(reserve, held)` while the *full* pro-rata claim is retired from the
    /// reserve. That keeps the held/reserve ratio identical for every remaining LP: everyone takes
    /// the same haircut whatever order they leave in, and a later restoration benefits whoever is
    /// still in the pool.
    pub fn remove_liquidity(
        env: Env,
        lp: Address,
        shares: i128,
        min_pt_out: i128,
        min_asset_out: i128,
    ) -> (i128, i128) {
        Self::ensure_initialized(&env);
        lp.require_auth();
        if shares <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        let held = storage::shares_of(&env, &lp);
        let total = storage::total_shares(&env);
        if shares > held || shares > total {
            panic_with_error!(&env, Error::InsufficientShares);
        }
        let me = env.current_contract_address();
        let pt = token::Client::new(&env, &storage::get_pt(&env));
        let asset = token::Client::new(&env, &storage::get_asset(&env));
        let pt_res = storage::pt_reserve(&env);
        let as_res = storage::asset_reserve(&env);
        let pt_held = pt.balance(&me);
        let as_held = asset.balance(&me);
        let haircut = pt_held < pt_res || as_held < as_res;

        let pro_rata = |amount: i128| {
            math::mul_div_floor(&env, amount, shares, total)
                .unwrap_or_else(|e| panic_with_error!(&env, e))
        };
        let pt_claim = pro_rata(pt_res);
        let as_claim = pro_rata(as_res);
        let pt_out = pro_rata(pt_res.min(pt_held));
        let as_out = pro_rata(as_res.min(as_held));
        if pt_out < min_pt_out || as_out < min_asset_out {
            panic_with_error!(&env, Error::SlippageExceeded);
        }

        storage::set_pt_reserve(&env, pt_res - pt_claim);
        storage::set_asset_reserve(&env, as_res - as_claim);
        storage::set_total_shares(&env, total - shares);
        storage::save_shares(&env, &lp, held - shares);

        if pt_out > 0 {
            pt.transfer(&me, &lp, &pt_out);
        }
        if as_out > 0 {
            asset.transfer(&me, &lp, &as_out);
        }
        storage::bump_instance(&env);

        events::removed(&env, &lp, shares, pt_out, as_out, haircut);
        (pt_out, as_out)
    }

    // ================= PT trading =================

    /// Sell exactly `pt_in` PT for USTRY.
    pub fn swap_exact_pt_for_asset(
        env: Env,
        trader: Address,
        pt_in: i128,
        min_asset_out: i128,
        deadline_ledger: u32,
    ) -> i128 {
        Self::ensure_can_trade(&env);
        Self::ensure_deadline(&env, deadline_ledger);
        trader.require_auth();

        let factor = Self::factor_current(&env);
        let index = Self::index_of(&env, factor);
        let p = Self::params(&env, index);
        let pt_res = storage::pt_reserve(&env);
        let t = curve::try_sell_pt(&env, pt_in, pt_res, &p)
            .unwrap_or_else(|e| panic_with_error!(&env, e));

        let as_out = Self::asset_from_usd(&env, t.asset_amount, factor);
        if as_out <= 0 {
            panic_with_error!(&env, Error::DustAmount);
        }
        if as_out < min_asset_out {
            panic_with_error!(&env, Error::SlippageExceeded);
        }
        let fee_as = Self::asset_from_usd(&env, t.fee_asset, factor);
        let treasury_as = Self::treasury_cut(&env, fee_as);
        let pre_as_res = storage::asset_reserve(&env);
        if pre_as_res < as_out + treasury_as {
            panic_with_error!(&env, Error::InsufficientLiquidity);
        }

        let me = env.current_contract_address();
        token::Client::new(&env, &storage::get_pt(&env)).transfer(&trader, &me, &pt_in);
        let asset = token::Client::new(&env, &storage::get_asset(&env));
        asset.transfer(&me, &trader, &as_out);
        if treasury_as > 0 {
            asset.transfer(&me, storage::get_treasury(&env), &treasury_as);
        }

        storage::set_pt_reserve(&env, pt_res + pt_in);
        storage::set_asset_reserve(&env, pre_as_res - as_out - treasury_as);
        Self::assert_band(&env, pt_res, pre_as_res, index);
        Self::record_treasury(&env, treasury_as);
        Self::sync_implied_rate(&env, pt_res, pre_as_res, index);
        storage::bump_instance(&env);

        events::swapped(&env, &trader, true, pt_in, as_out, fee_as, treasury_as);
        Self::assert_sane(&env);
        as_out
    }

    /// Buy PT with exactly `asset_in` USTRY.
    pub fn swap_exact_asset_for_pt(
        env: Env,
        trader: Address,
        asset_in: i128,
        min_pt_out: i128,
        deadline_ledger: u32,
    ) -> i128 {
        Self::ensure_can_trade(&env);
        Self::ensure_deadline(&env, deadline_ledger);
        trader.require_auth();
        if asset_in <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }

        let factor = Self::factor_current(&env);
        let index = Self::index_of(&env, factor);
        let p = Self::params(&env, index);
        let pt_res = storage::pt_reserve(&env);
        let usd_in = Self::usd_from_asset(&env, asset_in, factor);
        let t = curve::try_buy_pt_exact_in(&env, usd_in, pt_res, &p)
            .unwrap_or_else(|e| panic_with_error!(&env, e));
        if t.pt_amount < min_pt_out {
            panic_with_error!(&env, Error::SlippageExceeded);
        }
        let fee_as = Self::asset_from_usd(&env, t.fee_asset, factor);
        let treasury_as = Self::treasury_cut(&env, fee_as);

        let me = env.current_contract_address();
        let asset = token::Client::new(&env, &storage::get_asset(&env));
        asset.transfer(&trader, &me, &asset_in);
        token::Client::new(&env, &storage::get_pt(&env)).transfer(&me, &trader, &t.pt_amount);
        if treasury_as > 0 {
            asset.transfer(&me, storage::get_treasury(&env), &treasury_as);
        }

        let pre_as_res = storage::asset_reserve(&env);
        storage::set_pt_reserve(&env, pt_res - t.pt_amount);
        storage::set_asset_reserve(&env, pre_as_res + asset_in - treasury_as);
        Self::assert_band(&env, pt_res, pre_as_res, index);
        Self::record_treasury(&env, treasury_as);
        Self::sync_implied_rate(&env, pt_res, pre_as_res, index);
        storage::bump_instance(&env);

        events::swapped(&env, &trader, false, asset_in, t.pt_amount, fee_as, treasury_as);
        Self::assert_sane(&env);
        t.pt_amount
    }

    // ================= YT trading =================

    /// **Buy at least `yt_out` YT** (face, USD units). The user funds only the YT's price; the
    /// pool funds the rest of the notional and keeps the freshly split PT.
    ///
    /// 1. size the split from the factor this market **last observed**. The factor only ever
    ///    falls (high-water NAV only rises), so any observed factor is an upper bound and the
    ///    split yields ≥ `yt_out` face
    /// 2. pull the user's `max_asset_in` (not the computed cost — see below)
    /// 3. `deposit_split` the notional to the market. This is the series' strict NAV fold: it
    ///    refuses stale or drawdown NAV and leaves the series' state freshly folded
    /// 4. price on that **post-split** factor, as "the pool buys every PT just minted": the pool
    ///    pays the curve price for `face` PT, the user pays the rest of the notional for `face` YT
    /// 5. transfer all `face` YT to the user (the claim token settles both sides), refund the rest
    ///
    /// The NAV is folded once per trade (inside the split) instead of twice, and the split is sized
    /// without a separate read — the two largest avoidable memory costs on this path, measured in
    /// `wasm_budget_test` against RedStone's mainnet feed. Pricing is still on the fresh fold
    /// (`FINAL_CHECK.md` V2-01). If NAV rose since the market last traded, the buyer receives
    /// slightly more than `yt_out` YT and pays the fair price for exactly what they receive.
    /// Delivering every unit of `face` leaves no YT with the market, so no yield is stranded here.
    ///
    /// **Pull-max is forced, not chosen** (`srmarket`, testnet 2026-08-24): the cost derives from
    /// the live NAV fold, and wallets sign authorization entries against simulation amounts.
    /// Signing `max_asset_in`, the user's own argument, always matches.
    ///
    /// Requires fresh, non-drawdown NAV and an unpaused, uncapped series — see [`MarketError`].
    /// Returns the USTRY the user paid.
    pub fn buy_yt_exact_out(
        env: Env,
        user: Address,
        yt_out: i128,
        max_asset_in: i128,
        deadline_ledger: u32,
    ) -> i128 {
        Self::ensure_can_trade(&env);
        Self::ensure_deadline(&env, deadline_ledger);
        user.require_auth();
        if yt_out <= 0 || max_asset_in <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }

        let me = env.current_contract_address();
        let series = storage::get_series(&env);
        let sc = SeriesClient::new(&env, &series);
        let asset_addr = storage::get_asset(&env);
        let asset = token::Client::new(&env, &asset_addr);

        // 1–3. Size from the last observed factor (an upper bound), pull, split.
        let sizing = storage::last_factor(&env);
        if sizing <= 0 {
            panic_with_error!(&env, MarketError::SeriesRejected);
        }
        let total_as = Self::asset_from_usd_ceil(&env, yt_out, sizing);
        asset.transfer(&user, &me, &max_asset_in);
        Self::authorize_asset_pull(&env, &asset_addr, &series, total_as);
        let face = match sc.try_deposit_split(&me, &total_as, &yt_out) {
            Ok(Ok(face)) => face,
            Ok(Err(_)) => panic_with_error!(&env, MarketError::SeriesRejected),
            Err(e) => Self::series_failure(&env, e),
        };
        if face < yt_out {
            panic_with_error!(&env, Error::DustAmount);
        }

        // 4. Price every minted PT on the factor the split just folded.
        let factor = sc.state().factor;
        if factor <= 0 || factor > sizing {
            // A factor above one already observed would mean the series broke its own invariant.
            panic_with_error!(&env, MarketError::SeriesRejected);
        }
        storage::set_last_factor(&env, factor);
        let index = Self::index_of(&env, factor);
        let p = Self::params(&env, index);
        let pt_res = storage::pt_reserve(&env);
        let t = curve::try_sell_pt(&env, face, pt_res, &p)
            .unwrap_or_else(|e| panic_with_error!(&env, e));
        if t.asset_amount >= face {
            // PT at/above par: the user would be paid to take YT. Refuse.
            panic_with_error!(&env, Error::InsufficientLiquidity);
        }
        // The pool's share is floored and the user's is the remainder, so the two always sum to
        // exactly what the series took.
        let pool_as = Self::asset_from_usd(&env, t.asset_amount, factor);
        if pool_as >= total_as {
            panic_with_error!(&env, Error::InsufficientLiquidity);
        }
        let user_as = total_as - pool_as;
        if user_as > max_asset_in {
            panic_with_error!(&env, Error::SlippageExceeded);
        }
        let fee_as = Self::asset_from_usd(&env, t.fee_asset, factor);
        let treasury_as = Self::treasury_cut(&env, fee_as);
        let pre_as_res = storage::asset_reserve(&env);
        if pre_as_res < pool_as + treasury_as {
            panic_with_error!(&env, Error::InsufficientLiquidity);
        }

        // 5. Deliver every unit of YT minted, pay the treasury, refund the over-authorization.
        token::Client::new(&env, &storage::get_yt(&env)).transfer(&me, &user, &face);
        if treasury_as > 0 {
            asset.transfer(&me, storage::get_treasury(&env), &treasury_as);
        }
        let refund = max_asset_in - user_as;
        if refund > 0 {
            asset.transfer(&me, &user, &refund);
        }

        storage::set_pt_reserve(&env, pt_res + face);
        storage::set_asset_reserve(&env, pre_as_res - pool_as - treasury_as);
        Self::assert_band(&env, pt_res, pre_as_res, index);
        Self::record_treasury(&env, treasury_as);
        Self::sync_implied_rate(&env, pt_res, pre_as_res, index);
        storage::bump_instance(&env);

        events::yt_traded(&env, &user, true, face, user_as, fee_as, treasury_as);
        Self::assert_sane(&env);
        user_as
    }

    /// **Sell exactly `yt_in` YT.** The pool contributes matching PT, the pair is recombined
    /// through the series (`redeem` before finalization burns PT + YT), and the released USTRY is
    /// split: the pool keeps the PT's market value, the seller takes the rest.
    ///
    /// The seller's accrued yield is settled by the YT transfer in step 1 — **credited, not paid**.
    /// Collect it with `series.claim_yield`. Needs no fresh NAV (the series' redeem never reads
    /// the oracle); refused only if the series' custody is frozen by a clawback.
    ///
    /// Returns the USTRY paid to the seller.
    pub fn sell_yt_exact_in(
        env: Env,
        user: Address,
        yt_in: i128,
        min_asset_out: i128,
        deadline_ledger: u32,
    ) -> i128 {
        Self::ensure_can_trade(&env);
        Self::ensure_deadline(&env, deadline_ledger);
        user.require_auth();
        if yt_in <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }

        let factor = Self::factor_current(&env);
        let index = Self::index_of(&env, factor);
        let p = Self::params(&env, index);
        let pt_res = storage::pt_reserve(&env);
        if yt_in >= pt_res {
            panic_with_error!(&env, Error::InsufficientLiquidity);
        }
        let t = curve::try_buy_pt_exact_out(&env, yt_in, pt_res, &p)
            .unwrap_or_else(|e| panic_with_error!(&env, e));
        if t.asset_amount >= yt_in {
            panic_with_error!(&env, Error::InsufficientLiquidity);
        }
        let retained_as = Self::asset_from_usd_ceil(&env, t.asset_amount, factor);
        let released_as = Self::asset_from_usd(&env, yt_in, factor);
        if retained_as >= released_as {
            panic_with_error!(&env, Error::InsufficientLiquidity);
        }
        let user_as = released_as - retained_as;
        if user_as < min_asset_out {
            panic_with_error!(&env, Error::SlippageExceeded);
        }
        let fee_as = Self::asset_from_usd(&env, t.fee_asset, factor);
        let treasury_as = Self::treasury_cut(&env, fee_as);

        let me = env.current_contract_address();
        let series = storage::get_series(&env);
        // 1. Take the YT. The claim token settles the seller on the way in.
        token::Client::new(&env, &storage::get_yt(&env)).transfer(&user, &me, &yt_in);
        // 2. Recombine pool PT with that YT. The payout is exactly ⌊yt_in·factor/SCALE⌋.
        let got = match SeriesClient::new(&env, &series).try_redeem(&me, &yt_in, &released_as) {
            Ok(Ok(got)) => got,
            Ok(Err(_)) => panic_with_error!(&env, MarketError::SeriesRejected),
            Err(e) => Self::series_failure(&env, e),
        };
        if got < released_as {
            panic_with_error!(&env, Error::WithdrawShortfall);
        }
        // 3. Pay the seller; keep the PT's value in the pool.
        let asset = token::Client::new(&env, &storage::get_asset(&env));
        asset.transfer(&me, &user, &user_as);
        if treasury_as > 0 {
            asset.transfer(&me, storage::get_treasury(&env), &treasury_as);
        }

        let pre_as_res = storage::asset_reserve(&env);
        storage::set_pt_reserve(&env, pt_res - yt_in);
        storage::set_asset_reserve(&env, pre_as_res + (got - user_as) - treasury_as);
        Self::assert_band(&env, pt_res, pre_as_res, index);
        Self::record_treasury(&env, treasury_as);
        Self::sync_implied_rate(&env, pt_res, pre_as_res, index);
        storage::bump_instance(&env);

        events::yt_traded(&env, &user, false, yt_in, user_as, fee_as, treasury_as);
        Self::assert_sane(&env);
        user_as
    }

    // ================= quotes (panic-free, stored NAV) =================
    //
    // Quotes price on the series' *stored* state (a pure read). A trade first folds any newer NAV
    // sample, so its result can differ slightly — the slippage arguments cover that.

    /// USTRY out for selling `pt_in` PT. `0` = no quote.
    pub fn quote_sell_pt(env: Env, pt_in: i128) -> i128 {
        Self::try_quote(&env, |env, factor, p| {
            curve::try_sell_pt(env, pt_in, storage::pt_reserve(env), p)
                .map(|t| Self::asset_from_usd(env, t.asset_amount, factor))
        })
    }

    /// PT out for spending `asset_in` USTRY. `0` = no quote.
    pub fn quote_buy_pt(env: Env, asset_in: i128) -> i128 {
        Self::try_quote(&env, |env, factor, p| {
            let usd_in = Self::usd_from_asset(env, asset_in, factor);
            curve::try_buy_pt_exact_in(env, usd_in, storage::pt_reserve(env), p)
                .map(|t| t.pt_amount)
        })
    }

    /// USTRY the user pays for at least `yt_out` YT, mirroring `buy_yt_exact_out` step for step
    /// (split size, minted face, pool price). Exact when no newer NAV sample is waiting to be
    /// folded. `0` = no quote. Does not check that YT entry is open — see [`Self::yt_entry_open`].
    pub fn quote_buy_yt(env: Env, yt_out: i128) -> i128 {
        Self::try_quote(&env, |env, factor, p| {
            if yt_out <= 0 {
                return Err(Error::InvalidAmount);
            }
            // Sized exactly as the trade sizes it: from the last factor this market observed.
            let sizing = storage::last_factor(env);
            if sizing < factor {
                return Err(Error::InvalidAmount);
            }
            let total = math::mul_div_ceil(env, yt_out, sizing, FACTOR_SCALE)?;
            let face = Self::usd_from_asset(env, total, factor);
            if face < yt_out {
                return Err(Error::DustAmount);
            }
            let t = curve::try_sell_pt(env, face, storage::pt_reserve(env), p)?;
            if t.asset_amount >= face {
                return Err(Error::InsufficientLiquidity);
            }
            let pool = Self::asset_from_usd(env, t.asset_amount, factor);
            if pool >= total {
                return Err(Error::InsufficientLiquidity);
            }
            Ok(total - pool)
        })
    }

    /// The YT face `buy_yt_exact_out(yt_out)` will deliver: at least `yt_out`, more by the NAV rise
    /// since this market last traded (see `buy_yt_exact_out`). Same basis as [`Self::quote_buy_yt`].
    /// `0` = no quote.
    pub fn quote_buy_yt_face(env: Env, yt_out: i128) -> i128 {
        Self::try_quote(&env, |env, factor, _p| {
            let sizing = storage::last_factor(env);
            if yt_out <= 0 || sizing < factor {
                return Err(Error::InvalidAmount);
            }
            let total = math::mul_div_ceil(env, yt_out, sizing, FACTOR_SCALE)?;
            Ok(Self::usd_from_asset(env, total, factor))
        })
    }

    /// USTRY the seller receives for `yt_in` YT. `0` = no quote.
    pub fn quote_sell_yt(env: Env, yt_in: i128) -> i128 {
        Self::try_quote(&env, |env, factor, p| {
            let pt_res = storage::pt_reserve(env);
            if yt_in >= pt_res {
                return Err(Error::InsufficientLiquidity);
            }
            let t = curve::try_buy_pt_exact_out(env, yt_in, pt_res, p)?;
            let retained = Self::asset_from_usd_ceil(env, t.asset_amount, factor);
            let released = Self::asset_from_usd(env, yt_in, factor);
            if retained >= released {
                return Err(Error::InsufficientLiquidity);
            }
            Ok(released - retained)
        })
    }

    /// PT price in USD-face units (SCALAR_12): what one PT face is worth in high-water dollars.
    /// `0` = no price.
    pub fn pt_price(env: Env) -> i128 {
        Self::try_quote(&env, |env, _f, p| {
            curve::try_spot_price(env, storage::pt_reserve(env), p)
        })
    }

    /// Implied APY as a SCALAR_12 fraction. **This is the implied growth of the series' high-water
    /// NAV, not a USD return** — during a drawdown the two differ. `0` = none.
    pub fn implied_apy(env: Env) -> i128 {
        if !storage::is_initialized(&env) {
            return 0;
        }
        curve::try_implied_apy(&env, storage::last_ln_implied_rate(&env)).unwrap_or(0)
    }

    /// Whether `buy_yt_exact_out` can mint right now: exactly the series' `entry_open` (fresh,
    /// non-drawdown NAV; series unpaused and before expiry), plus this market being tradeable.
    pub fn yt_entry_open(env: Env) -> bool {
        if !storage::is_initialized(&env)
            || storage::is_paused(&env)
            || env.ledger().timestamp() >= storage::get_expiry(&env)
        {
            return false;
        }
        SeriesClient::new(&env, &storage::get_series(&env))
            .try_status()
            .map(|r| r.map(|s| s.entry_open).unwrap_or(false))
            .unwrap_or(false)
    }

    /// Whether the pool holds at least its recorded reserves. `false` means a clawback hit the
    /// pool: trading is refused and LP exits are paid pro-rata from what is held.
    pub fn custody_ok(env: Env) -> bool {
        if !storage::is_initialized(&env) {
            return true;
        }
        let me = env.current_contract_address();
        token::Client::new(&env, &storage::get_pt(&env)).balance(&me) >= storage::pt_reserve(&env)
            && token::Client::new(&env, &storage::get_asset(&env)).balance(&me)
                >= storage::asset_reserve(&env)
    }

    // ================= views =================

    /// `(pt_reserve, asset_reserve)` — PT face and USTRY units.
    pub fn reserves(env: Env) -> (i128, i128) {
        (storage::pt_reserve(&env), storage::asset_reserve(&env))
    }

    /// The USTRY reserve valued in USD-face units at the stored high-water factor — what the curve
    /// compares against PT.
    pub fn asset_reserve_usd(env: Env) -> i128 {
        if !storage::is_initialized(&env) {
            return 0;
        }
        let factor = Self::factor_view(&env);
        Self::usd_from_asset(&env, storage::asset_reserve(&env), factor)
    }

    /// `(shares, pt, asset)` for an LP, at recorded reserves.
    pub fn lp_position(env: Env, lp: Address) -> (i128, i128, i128) {
        let shares = storage::shares_of(&env, &lp);
        let total = storage::total_shares(&env);
        if total == 0 || shares == 0 {
            return (shares, 0, 0);
        }
        let pt = math::mul_div_floor(&env, storage::pt_reserve(&env), shares, total).unwrap_or(0);
        let a = math::mul_div_floor(&env, storage::asset_reserve(&env), shares, total).unwrap_or(0);
        (shares, pt, a)
    }

    /// Permissionless TTL keep-alive for an LP's share entry (`tofix.md` #30).
    pub fn bump_lp(env: Env, lp: Address) {
        Self::ensure_initialized(&env);
        storage::bump_shares_ttl(&env, &lp);
        storage::bump_instance(&env);
    }

    pub fn total_shares(env: Env) -> i128 {
        storage::total_shares(&env)
    }
    pub fn series(env: Env) -> Address {
        storage::get_series(&env)
    }
    pub fn pt_token(env: Env) -> Address {
        storage::get_pt(&env)
    }
    pub fn yt_token(env: Env) -> Address {
        storage::get_yt(&env)
    }
    pub fn asset_token(env: Env) -> Address {
        storage::get_asset(&env)
    }
    pub fn expiry(env: Env) -> u64 {
        storage::get_expiry(&env)
    }
    pub fn treasury(env: Env) -> Address {
        storage::get_treasury(&env)
    }
    pub fn treasury_fee_share_bps(env: Env) -> u32 {
        storage::treasury_fee_share_bps(&env)
    }
    /// Lifetime USTRY routed to the treasury from swap fees.
    pub fn treasury_earned(env: Env) -> i128 {
        storage::treasury_earned(&env)
    }
    pub fn ln_fee_root(env: Env) -> i128 {
        storage::ln_fee_root(&env)
    }
    pub fn scalar_root(env: Env) -> i128 {
        storage::scalar_root(&env)
    }
    pub fn last_ln_implied_rate(env: Env) -> i128 {
        storage::last_ln_implied_rate(&env)
    }
    pub fn is_paused(env: Env) -> bool {
        storage::is_paused(&env)
    }
    pub fn admin(env: Env) -> Address {
        storage::get_admin(&env)
    }

    /// The fee a trader of `notional` PT face would pay right now, in USD-face units.
    pub fn fee_preview(env: Env, notional: i128) -> i128 {
        Self::try_quote(&env, |env, _f, p| {
            let t = curve::try_sell_pt(env, notional, storage::pt_reserve(env), p)?;
            Ok(t.fee_asset)
        })
    }

    // ================= admin =================

    /// **Schedule** a new fee root and treasury share. They take effect only through
    /// [`Self::apply_fee_params`], after the same governance timelock as an upgrade (≥ 24 h), so
    /// traders and LPs see a fee change coming and can act before it lands. Scheduling again
    /// replaces the pending change and restarts its clock. Returns the earliest apply time.
    pub fn schedule_fee_params(env: Env, ln_fee_root: i128, treasury_fee_share_bps: u32) -> u64 {
        storage::get_admin(&env).require_auth();
        if !(0..=MAX_LN_FEE_ROOT).contains(&ln_fee_root) {
            panic_with_error!(&env, Error::FeeNotAllowed);
        }
        if treasury_fee_share_bps > MAX_TREASURY_FEE_SHARE_BPS {
            panic_with_error!(&env, Error::FeeShareTooHigh);
        }
        let eta = env
            .ledger()
            .timestamp()
            .saturating_add(governance::timelock(&env));
        storage::set_pending_fee_params(
            &env,
            Some(&storage::PendingFeeParams {
                ln_fee_root,
                treasury_fee_share_bps,
                eta,
            }),
        );
        storage::bump_instance(&env);
        events::fee_params_scheduled(&env, ln_fee_root, treasury_fee_share_bps, eta);
        eta
    }

    /// Apply the scheduled fee change once its timelock has elapsed.
    pub fn apply_fee_params(env: Env) {
        storage::get_admin(&env).require_auth();
        let p = storage::pending_fee_params(&env)
            .unwrap_or_else(|| panic_with_error!(&env, MarketError::NoPendingChange));
        if env.ledger().timestamp() < p.eta {
            panic_with_error!(&env, Error::TimelockNotElapsed);
        }
        storage::set_ln_fee_root(&env, p.ln_fee_root);
        storage::set_treasury_fee_share_bps(&env, p.treasury_fee_share_bps);
        storage::set_pending_fee_params(&env, None);
        storage::bump_instance(&env);
        events::fee_root_set(&env, p.ln_fee_root);
        events::treasury_share_set(&env, p.treasury_fee_share_bps);
    }

    pub fn cancel_fee_params(env: Env) {
        storage::get_admin(&env).require_auth();
        if storage::pending_fee_params(&env).is_none() {
            panic_with_error!(&env, MarketError::NoPendingChange);
        }
        storage::set_pending_fee_params(&env, None);
        storage::bump_instance(&env);
        events::fee_params_cancelled(&env);
    }

    pub fn pending_fee_params(env: Env) -> Option<storage::PendingFeeParams> {
        storage::pending_fee_params(&env)
    }

    /// Send `to` whatever the pool holds **above** its recorded reserves: PT or USTRY donated or
    /// restored by the issuer after LPs already exited with a clawback haircut, and any YT (the
    /// market holds YT only inside a trade). Recorded reserves are never touched, so this cannot
    /// reach LP funds; while the pool is short, the excess is zero. Lets the operator make a
    /// haircut LP whole after a restoration instead of the tokens being stranded.
    pub fn skim(env: Env, to: Address) -> (i128, i128, i128) {
        storage::get_admin(&env).require_auth();
        let me = env.current_contract_address();
        let pt = token::Client::new(&env, &storage::get_pt(&env));
        let asset = token::Client::new(&env, &storage::get_asset(&env));
        let yt = token::Client::new(&env, &storage::get_yt(&env));
        let excess = |held: i128, reserve: i128| if held > reserve { held - reserve } else { 0 };
        let pt_x = excess(pt.balance(&me), storage::pt_reserve(&env));
        let as_x = excess(asset.balance(&me), storage::asset_reserve(&env));
        let yt_x = yt.balance(&me).max(0);
        if pt_x > 0 {
            pt.transfer(&me, &to, &pt_x);
        }
        if as_x > 0 {
            asset.transfer(&me, &to, &as_x);
        }
        if yt_x > 0 {
            yt.transfer(&me, &to, &yt_x);
        }
        storage::bump_instance(&env);
        // No `assert_sane`: skim must work while the pool is short too (its excess is then zero
        // for the short leg), and it only ever moves `held − reserve`.
        events::skimmed(&env, &to, pt_x, as_x, yt_x);
        (pt_x, as_x, yt_x)
    }

    /// Instant, unlike the fee parameters: it moves no trader or LP funds — only where the
    /// protocol's own fee cut goes — and a treasury that can no longer receive USTRY must be
    /// replaceable at once. The treasury must be able to receive USTRY (a contract, or an account
    /// with a trustline), or every fee-bearing trade fails.
    pub fn set_treasury(env: Env, treasury: Address) {
        storage::get_admin(&env).require_auth();
        storage::set_treasury(&env, &treasury);
        storage::bump_instance(&env);
    }

    pub fn pause(env: Env) {
        storage::get_admin(&env).require_auth();
        storage::set_paused(&env, true);
        storage::bump_instance(&env);
    }

    pub fn unpause(env: Env) {
        storage::get_admin(&env).require_auth();
        storage::set_paused(&env, false);
        storage::bump_instance(&env);
    }

    // ---------- governance: two-step admin rotation + timelocked upgrades ----------

    pub fn propose_admin(env: Env, new_admin: Address) {
        governance::propose_admin(&env, &storage::get_admin(&env), &new_admin);
    }

    pub fn accept_admin(env: Env) {
        let new_admin = governance::accept_admin(&env);
        storage::set_admin(&env, &new_admin);
        storage::bump_instance(&env);
    }

    pub fn cancel_admin_transfer(env: Env) {
        governance::cancel_admin_transfer(&env, &storage::get_admin(&env));
    }

    pub fn pending_admin(env: Env) -> Option<Address> {
        governance::pending_admin(&env)
    }

    pub fn schedule_upgrade(env: Env, wasm_hash: BytesN<32>) -> u64 {
        governance::schedule_upgrade(&env, &storage::get_admin(&env), wasm_hash)
    }

    pub fn apply_upgrade(env: Env) {
        governance::apply_upgrade(&env, &storage::get_admin(&env));
    }

    pub fn cancel_upgrade(env: Env) {
        governance::cancel_upgrade(&env, &storage::get_admin(&env));
    }

    pub fn pending_upgrade(env: Env) -> Option<governance::PendingUpgrade> {
        governance::pending_upgrade(&env)
    }

    pub fn timelock(env: Env) -> u64 {
        governance::timelock(&env)
    }

    pub fn set_timelock(env: Env, secs: u64) {
        governance::set_timelock(&env, &storage::get_admin(&env), secs);
    }

    pub fn code_hash(env: Env) -> BytesN<32> {
        governance::code_hash(&env)
    }

    pub fn version(env: Env) -> String {
        String::from_str(&env, "spield-ustry-market-0.4.0")
    }

    // ================= internals =================

    fn ensure_initialized(env: &Env) {
        if !storage::is_initialized(env) {
            panic_with_error!(env, Error::NotInitialized);
        }
    }

    fn ensure_can_trade(env: &Env) {
        Self::ensure_initialized(env);
        if storage::is_paused(env) {
            panic_with_error!(env, Error::Paused);
        }
        if env.ledger().timestamp() >= storage::get_expiry(env) {
            panic_with_error!(env, Error::SeriesExpired);
        }
    }

    fn ensure_deadline(env: &Env, deadline_ledger: u32) {
        if deadline_ledger != 0 && env.ledger().sequence() > deadline_ledger {
            panic_with_error!(env, Error::SeriesExpired);
        }
    }

    /// The factor a value-moving call prices on: **after** folding any newer NAV sample.
    /// `sync()` is best-effort — on a bad feed it keeps the stored state, so a stale index only
    /// lags real NAV by the rate-capped, at-most-`max_age` step the series itself tolerates.
    fn factor_current(env: &Env) -> i128 {
        let f = SeriesClient::new(env, &storage::get_series(env)).sync().factor;
        if f <= 0 {
            panic_with_error!(env, MarketError::SeriesRejected);
        }
        // Keep the YT-buy sizing bound tight (see `buy_yt_exact_out`).
        if f < storage::last_factor(env) {
            storage::set_last_factor(env, f);
        }
        f
    }

    /// The stored factor — a pure read, for quotes and views.
    fn factor_view(env: &Env) -> i128 {
        SeriesClient::new(env, &storage::get_series(env)).state().factor
    }

    /// USD-face per USTRY at `factor`, SCALAR_12 — the curve's `index`.
    fn index_of(env: &Env, factor: i128) -> i128 {
        math::mul_div_floor(env, SCALAR_12, FACTOR_SCALE, factor)
            .unwrap_or_else(|e| panic_with_error!(env, e))
    }

    fn index_view(env: &Env) -> i128 {
        if !storage::is_initialized(env) {
            return SCALAR_12;
        }
        Self::index_of(env, Self::factor_view(env))
    }

    fn params(env: &Env, index: i128) -> curve::Params {
        curve::params_or_panic(
            env,
            curve::try_params(
                env,
                storage::pt_reserve(env),
                storage::asset_reserve(env),
                index,
                storage::scalar_root(env),
                storage::ln_fee_root(env),
                storage::last_ln_implied_rate(env),
                storage::get_expiry(env),
                env.ledger().timestamp(),
            ),
        )
    }

    /// Run a fallible quote on the stored factor, mapping every failure to `0`.
    fn try_quote<F>(env: &Env, f: F) -> i128
    where
        F: Fn(&Env, i128, &curve::Params) -> Result<i128, Error>,
    {
        if !storage::is_initialized(env) {
            return 0;
        }
        let factor = match SeriesClient::new(env, &storage::get_series(env)).try_state() {
            Ok(Ok(s)) if s.factor > 0 => s.factor,
            _ => return 0,
        };
        let index = match math::mul_div_floor(env, SCALAR_12, FACTOR_SCALE, factor) {
            Ok(i) => i,
            Err(_) => return 0,
        };
        match curve::try_params(
            env,
            storage::pt_reserve(env),
            storage::asset_reserve(env),
            index,
            storage::scalar_root(env),
            storage::ln_fee_root(env),
            storage::last_ln_implied_rate(env),
            storage::get_expiry(env),
            env.ledger().timestamp(),
        ) {
            Ok(p) => f(env, factor, &p).unwrap_or(0).max(0),
            Err(_) => 0,
        }
    }

    /// USTRY → USD face: ⌊amount·SCALE/factor⌋ — **exactly** the face `split` mints.
    fn usd_from_asset(env: &Env, amount: i128, factor: i128) -> i128 {
        math::mul_div_floor(env, amount, FACTOR_SCALE, factor).unwrap_or(0)
    }

    /// USD face → USTRY: ⌊face·factor/SCALE⌋ — **exactly** what `redeem` pays.
    fn asset_from_usd(env: &Env, face: i128, factor: i128) -> i128 {
        math::mul_div_floor(env, face, factor, FACTOR_SCALE).unwrap_or(0)
    }

    /// The fewest USTRY whose split yields at least `face`. ⌈face·factor/SCALE⌉ satisfies
    /// `amount·SCALE/factor ≥ face`, so its floor is ≥ face; the loop is a belt-and-braces check.
    fn asset_from_usd_ceil(env: &Env, face: i128, factor: i128) -> i128 {
        let mut a = math::mul_div_ceil(env, face, factor, FACTOR_SCALE)
            .unwrap_or_else(|e| panic_with_error!(env, e));
        while Self::usd_from_asset(env, a, factor) < face {
            a += 1;
        }
        a
    }

    fn treasury_cut(env: &Env, fee: i128) -> i128 {
        if fee <= 0 {
            return 0;
        }
        math::mul_div_floor(env, fee, storage::treasury_fee_share_bps(env) as i128, 10_000)
            .unwrap_or(0)
    }

    fn record_treasury(env: &Env, amount: i128) {
        if amount > 0 {
            storage::set_treasury_earned(env, storage::treasury_earned(env) + amount);
        }
    }

    /// Re-derive the implied rate: anchor on the PRE-trade reserves, price the POST-trade
    /// proportion (`srmarket::sync_implied_rate`, `tofix.md` #34 — anchoring on the post-trade
    /// state is a fixpoint and freezes the rate).
    fn sync_implied_rate(env: &Env, pre_pt_res: i128, pre_as_res: i128, index: i128) {
        if let Ok(p) = curve::try_params(
            env,
            pre_pt_res,
            pre_as_res,
            index,
            storage::scalar_root(env),
            storage::ln_fee_root(env),
            storage::last_ln_implied_rate(env),
            storage::get_expiry(env),
            env.ledger().timestamp(),
        ) {
            let pt_res = storage::pt_reserve(env);
            let as_usd = math::mul_div_floor(env, storage::asset_reserve(env), index, SCALAR_12)
                .unwrap_or(0);
            if let Some(r) = curve::try_new_ln_implied_rate(env, pt_res, as_usd, &p) {
                storage::set_last_ln_implied_rate(env, r);
            }
        }
    }

    /// PT share of pool value, SCALAR_12, with the USTRY leg valued at `index` (as the curve does).
    fn pt_proportion(env: &Env, pt: i128, asset: i128, index: i128) -> i128 {
        let usd = math::mul_div_floor(env, asset, index, SCALAR_12)
            .unwrap_or_else(|e| panic_with_error!(env, e));
        let total = pt
            .checked_add(usd)
            .unwrap_or_else(|| panic_with_error!(env, Error::MathOverflow));
        if total <= 0 {
            return 0;
        }
        math::mul_div_floor(env, pt, SCALAR_12, total).unwrap_or_else(|e| panic_with_error!(env, e))
    }

    /// Refuse a trade that leaves the pool's **booked** reserves outside the safe band
    /// ([`SAFE_MIN_PROPORTION`]–[`SAFE_MAX_PROPORTION`]), unless it moves the pool towards
    /// balance. The curve checks its own band on the post-fee amount, but the pool books the LP
    /// fee too, and NAV growth lowers the PT share after the fact; without this a trade could
    /// leave the pool where the curve refuses every later trade, permanently.
    fn assert_band(env: &Env, pre_pt: i128, pre_as: i128, index: i128) {
        let post = Self::pt_proportion(
            env,
            storage::pt_reserve(env),
            storage::asset_reserve(env),
            index,
        );
        if (SAFE_MIN_PROPORTION..=SAFE_MAX_PROPORTION).contains(&post) {
            return;
        }
        let pre = Self::pt_proportion(env, pre_pt, pre_as, index);
        let half = SCALAR_12 / 2;
        if (post - half).abs() < (pre - half).abs() {
            return;
        }
        panic_with_error!(env, Error::InsufficientLiquidity);
    }

    /// Recorded reserves must be non-negative and backed by what the pool holds. A donation only
    /// makes the held side larger; a clawback makes it smaller and fails trading closed.
    fn assert_sane(env: &Env) {
        let pt_res = storage::pt_reserve(env);
        let as_res = storage::asset_reserve(env);
        if pt_res < 0 || as_res < 0 {
            panic_with_error!(env, Error::InsufficientLiquidity);
        }
        let me = env.current_contract_address();
        if token::Client::new(env, &storage::get_pt(env)).balance(&me) < pt_res
            || token::Client::new(env, &storage::get_asset(env)).balance(&me) < as_res
        {
            panic_with_error!(env, MarketError::PoolCustodyShortfall);
        }
    }

    /// Translate a series failure into this market's error space, so the app can say *why*.
    fn series_failure(env: &Env, e: Result<soroban_sdk::Error, soroban_sdk::InvokeError>) -> ! {
        let code = match e {
            Ok(err) if err.is_type(soroban_sdk::xdr::ScErrorType::Contract) => Some(err.get_code()),
            Err(soroban_sdk::InvokeError::Contract(c)) => Some(c),
            _ => None,
        };
        let mapped = match code {
            // Above every Stellar Asset Contract code (1–13) and the claim token's (5, 100): only
            // the series raises these.
            Some(series_code::PAUSED) => MarketError::SeriesPaused,
            Some(series_code::CAP) => MarketError::SeriesCapReached,
            // These four numbers are also Stellar Asset Contract codes (AccountMissing,
            // AccountIsNotClassic, Allowance, Overflow), and a USTRY transfer failing inside the
            // series surfaces with the same number. Name the series' reason only when its own
            // view confirms it. This runs only on the failure path.
            Some(
                c @ (series_code::ORACLE_UNAVAILABLE
                | series_code::ORACLE_STALE
                | series_code::DRAWDOWN
                | series_code::INSOLVENT),
            ) => Self::confirmed_series_reason(env, c),
            _ => MarketError::SeriesRejected,
        };
        panic_with_error!(env, mapped)
    }

    /// The market error for series code `code`, if the series' current view agrees; otherwise
    /// [`MarketError::SeriesRejected`]. The failed call was rolled back, so the view reflects the
    /// same state the call saw.
    fn confirmed_series_reason(env: &Env, code: u32) -> MarketError {
        let series = storage::get_series(env);
        let status = match SeriesClient::new(env, &series).try_status() {
            Ok(Ok(s)) => s,
            _ => return MarketError::SeriesRejected,
        };
        let nav_unusable = !status.oracle_ok || !status.fresh;
        match code {
            series_code::ORACLE_UNAVAILABLE if nav_unusable => MarketError::NavUnavailable,
            series_code::ORACLE_STALE if nav_unusable => MarketError::NavStale,
            series_code::DRAWDOWN
                if !nav_unusable
                    && status.state.last_observation.price < status.state.high_water =>
            {
                MarketError::NavDrawdown
            }
            series_code::INSOLVENT => {
                let held = token::Client::new(env, &storage::get_asset(env)).balance(&series);
                if held < status.state.receipts.saturating_add(status.state.backing) {
                    MarketError::SeriesCustodyFrozen
                } else {
                    MarketError::SeriesRejected
                }
            }
            _ => MarketError::SeriesRejected,
        }
    }

    fn authorize_asset_pull(env: &Env, asset: &Address, spender: &Address, amount: i128) {
        use soroban_sdk::{
            auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
            IntoVal, Symbol,
        };
        let me = env.current_contract_address();
        let args: Vec<soroban_sdk::Val> = (me, spender.clone(), amount).into_val(env);
        env.authorize_as_current_contract(Vec::from_array(
            env,
            [InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: asset.clone(),
                    fn_name: Symbol::new(env, "transfer"),
                    args,
                },
                sub_invocations: Vec::new(env),
            })],
        ));
    }
}
