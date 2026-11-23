//! Instance storage for the PT/USTRY market. LP shares are persistent, per-address.
//!
//! Same layout and TTL policy as `srmarket::storage`, with the SR leg renamed to the series'
//! underlying asset (USTRY) and the YT token stored explicitly (on the Blend stack the yield
//! contract *is* the YT token; here YT is a separate claim-token facade).

use soroban_sdk::{contracttype, panic_with_error, Address, Env};
use spield_shared::{ttl, Error};

#[derive(Clone)]
#[contracttype]
pub enum DataKey {
    Initialized,
    Admin,
    /// The `spield-ustry-series` this market is bound to.
    Series,
    /// The PT claim token (a pool reserve).
    Pt,
    /// The YT claim token (held only for an instant inside a YT trade).
    Yt,
    /// The underlying asset — genuine USTRY (the other pool reserve, NAV-accreting).
    Asset,
    Expiry,
    Paused,
    /// Curve steepness root, SCALAR_12.
    ScalarRoot,
    /// Annualized fee root, SCALAR_12: `fee_rate = exp(ln_fee_root * years)`.
    LnFeeRoot,
    /// The last implied rate the pool priced, SCALAR_12 (makes the anchor dynamic).
    LastLnImpliedRate,
    /// PT reserve, in PT face (USD units, 7 decimals).
    PtReserve,
    /// Asset reserve, in USTRY token units (7 decimals).
    AssetReserve,
    TotalShares,
    Shares(Address),
    Treasury,
    /// Share of each swap fee routed to the treasury, bps. The remainder stays with LPs.
    TreasuryFeeShareBps,
    /// Lifetime USTRY sent to the treasury from swap fees.
    TreasuryEarned,
    /// The series factor this market last observed. The factor only ever falls, so this is
    /// always an upper bound on the current one — used to size a YT buy's split without an
    /// extra cross-contract read. Never used for pricing.
    LastFactor,
    /// A fee-root / treasury-share change waiting out the governance timelock.
    PendingFeeParams,
}

/// A scheduled fee change. Both values are replaced together when it is applied.
#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct PendingFeeParams {
    pub ln_fee_root: i128,
    pub treasury_fee_share_bps: u32,
    /// Earliest ledger timestamp `apply_fee_params` may run.
    pub eta: u64,
}

pub fn pending_fee_params(env: &Env) -> Option<PendingFeeParams> {
    env.storage().instance().get(&DataKey::PendingFeeParams)
}

pub fn set_pending_fee_params(env: &Env, p: Option<&PendingFeeParams>) {
    match p {
        Some(p) => env.storage().instance().set(&DataKey::PendingFeeParams, p),
        None => env.storage().instance().remove(&DataKey::PendingFeeParams),
    }
}

/// Renew the instance (and code) on use only in its final 7 days.
pub const RENEW_BELOW: u32 = 7 * 17_280;
/// A last-resort renewal gives at least 30 days.
pub const RENEW_TO: u32 = 30 * 17_280;

/// Last-resort renewal on use. Only in the instance's final 7 days does a call renew it (and the
/// code), to expiry + 30 days (`ttl::maturity_aware_bump`) but never below 30 days, within the
/// network max. Mainnet gives every new entry 120 days, so with no prepay the market is rent-free
/// for every user until day 113 after deploy (a 60-day term, the grace and about 46 days of exits).
/// Before 0.4.0 the threshold was one day below the target, so the first call each day paid a day
/// of code rent.
pub fn bump_instance(env: &Env) {
    let target = match env.storage().instance().get::<_, u64>(&DataKey::Expiry) {
        Some(expiry) => ttl::maturity_aware_bump(env, expiry).1.max(RENEW_TO),
        None => RENEW_TO,
    };
    let hi = target.min(env.storage().max_ttl());
    env.storage().instance().extend_ttl(RENEW_BELOW, hi);
}

macro_rules! inst_addr {
    ($get:ident, $set:ident, $key:expr) => {
        pub fn $get(env: &Env) -> Address {
            env.storage()
                .instance()
                .get(&$key)
                .unwrap_or_else(|| panic_with_error!(env, Error::NotInitialized))
        }
        pub fn $set(env: &Env, a: &Address) {
            env.storage().instance().set(&$key, a);
        }
    };
}

inst_addr!(get_admin, set_admin, DataKey::Admin);
inst_addr!(get_series, set_series, DataKey::Series);
inst_addr!(get_pt, set_pt, DataKey::Pt);
inst_addr!(get_yt, set_yt, DataKey::Yt);
inst_addr!(get_asset, set_asset, DataKey::Asset);
inst_addr!(get_treasury, set_treasury, DataKey::Treasury);

macro_rules! inst_i128 {
    ($get:ident, $set:ident, $key:expr) => {
        pub fn $get(env: &Env) -> i128 {
            env.storage().instance().get(&$key).unwrap_or(0)
        }
        pub fn $set(env: &Env, v: i128) {
            env.storage().instance().set(&$key, &v);
        }
    };
}

inst_i128!(scalar_root, set_scalar_root, DataKey::ScalarRoot);
inst_i128!(ln_fee_root, set_ln_fee_root, DataKey::LnFeeRoot);
inst_i128!(
    last_ln_implied_rate,
    set_last_ln_implied_rate,
    DataKey::LastLnImpliedRate
);
inst_i128!(pt_reserve, set_pt_reserve, DataKey::PtReserve);
inst_i128!(asset_reserve, set_asset_reserve, DataKey::AssetReserve);
inst_i128!(total_shares, set_total_shares, DataKey::TotalShares);
inst_i128!(treasury_earned, set_treasury_earned, DataKey::TreasuryEarned);
inst_i128!(last_factor, set_last_factor, DataKey::LastFactor);

pub fn is_initialized(env: &Env) -> bool {
    env.storage().instance().has(&DataKey::Initialized)
}

pub fn set_initialized(env: &Env) {
    env.storage().instance().set(&DataKey::Initialized, &true);
}

pub fn get_expiry(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::Expiry)
        .unwrap_or_else(|| panic_with_error!(env, Error::NotInitialized))
}

pub fn set_expiry(env: &Env, e: u64) {
    env.storage().instance().set(&DataKey::Expiry, &e);
}

pub fn is_paused(env: &Env) -> bool {
    env.storage()
        .instance()
        .get(&DataKey::Paused)
        .unwrap_or(false)
}

pub fn set_paused(env: &Env, p: bool) {
    env.storage().instance().set(&DataKey::Paused, &p);
}

pub fn treasury_fee_share_bps(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::TreasuryFeeShareBps)
        .unwrap_or(0)
}

pub fn set_treasury_fee_share_bps(env: &Env, v: u32) {
    env.storage()
        .instance()
        .set(&DataKey::TreasuryFeeShareBps, &v);
}

// ---------- LP shares ----------

pub fn shares_of(env: &Env, lp: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::Shares(lp.clone()))
        .unwrap_or(0)
}

/// Permissionless TTL keep-alive for an LP's share entry. No-ops when the LP has no position.
pub fn bump_shares_ttl(env: &Env, lp: &Address) {
    let key = DataKey::Shares(lp.clone());
    if env.storage().persistent().has(&key) {
        let (lo, hi) = ttl::maturity_aware_bump(env, get_expiry(env));
        env.storage().persistent().extend_ttl(&key, lo, hi);
    }
}

pub fn save_shares(env: &Env, lp: &Address, amount: i128) {
    let key = DataKey::Shares(lp.clone());
    env.storage().persistent().set(&key, &amount);
    let (lo, hi) = ttl::maturity_aware_bump(env, get_expiry(env));
    env.storage().persistent().extend_ttl(&key, lo, hi);
}
