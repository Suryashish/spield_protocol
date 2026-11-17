//! Events for the PT/USTRY market. Fee events carry both halves of the split, so revenue and LP
//! earnings are reconstructable from the log alone. All `asset` amounts are USTRY token units.

use soroban_sdk::{contractevent, Address, Env};

#[contractevent]
#[derive(Clone)]
pub struct Initialized {
    #[topic]
    pub series: Address,
    #[topic]
    pub pt: Address,
    pub yt: Address,
    pub asset: Address,
    pub expiry: u64,
    pub scalar_root: i128,
    pub ln_fee_root: i128,
    pub ln_implied_rate: i128,
}

#[contractevent]
#[derive(Clone)]
pub struct AddLiquidity {
    #[topic]
    pub lp: Address,
    pub pt_in: i128,
    pub asset_in: i128,
    pub shares_minted: i128,
}

#[contractevent]
#[derive(Clone)]
pub struct RemoveLiquidity {
    #[topic]
    pub lp: Address,
    pub shares_burned: i128,
    pub pt_out: i128,
    pub asset_out: i128,
    /// True when the pool held less than its recorded reserves (issuer clawback) and this exit was
    /// paid pro-rata from what is actually held.
    pub haircut: bool,
}

#[contractevent]
#[derive(Clone)]
pub struct Swap {
    #[topic]
    pub trader: Address,
    /// True for PT→asset, false for asset→PT.
    pub pt_in: bool,
    pub amount_in: i128,
    pub amount_out: i128,
    /// Total fee charged, in asset units.
    pub fee_asset: i128,
    /// The part of `fee_asset` sent to the treasury; the rest stayed with LPs.
    pub fee_to_treasury: i128,
}

#[contractevent]
#[derive(Clone)]
pub struct YtTrade {
    #[topic]
    pub user: Address,
    /// True for a buy, false for a sale.
    pub is_buy: bool,
    pub yt_amount: i128,
    pub asset_amount: i128,
    pub fee_asset: i128,
    pub fee_to_treasury: i128,
}

#[contractevent]
#[derive(Clone)]
pub struct FeeRootSet {
    pub ln_fee_root: i128,
}

#[contractevent]
#[derive(Clone)]
pub struct TreasuryShareSet {
    pub bps: u32,
}

#[allow(clippy::too_many_arguments)]
pub fn initialized(
    env: &Env,
    series: &Address,
    pt: &Address,
    yt: &Address,
    asset: &Address,
    expiry: u64,
    scalar_root: i128,
    ln_fee_root: i128,
    ln_implied_rate: i128,
) {
    Initialized {
        series: series.clone(),
        pt: pt.clone(),
        yt: yt.clone(),
        asset: asset.clone(),
        expiry,
        scalar_root,
        ln_fee_root,
        ln_implied_rate,
    }
    .publish(env);
}

pub fn added(env: &Env, lp: &Address, pt_in: i128, asset_in: i128, shares_minted: i128) {
    AddLiquidity {
        lp: lp.clone(),
        pt_in,
        asset_in,
        shares_minted,
    }
    .publish(env);
}

pub fn removed(
    env: &Env,
    lp: &Address,
    shares_burned: i128,
    pt_out: i128,
    asset_out: i128,
    haircut: bool,
) {
    RemoveLiquidity {
        lp: lp.clone(),
        shares_burned,
        pt_out,
        asset_out,
        haircut,
    }
    .publish(env);
}

pub fn swapped(
    env: &Env,
    trader: &Address,
    pt_in: bool,
    amount_in: i128,
    amount_out: i128,
    fee_asset: i128,
    fee_to_treasury: i128,
) {
    Swap {
        trader: trader.clone(),
        pt_in,
        amount_in,
        amount_out,
        fee_asset,
        fee_to_treasury,
    }
    .publish(env);
}

pub fn yt_traded(
    env: &Env,
    user: &Address,
    is_buy: bool,
    yt_amount: i128,
    asset_amount: i128,
    fee_asset: i128,
    fee_to_treasury: i128,
) {
    YtTrade {
        user: user.clone(),
        is_buy,
        yt_amount,
        asset_amount,
        fee_asset,
        fee_to_treasury,
    }
    .publish(env);
}

pub fn fee_root_set(env: &Env, ln_fee_root: i128) {
    FeeRootSet { ln_fee_root }.publish(env);
}

pub fn treasury_share_set(env: &Env, bps: u32) {
    TreasuryShareSet { bps }.publish(env);
}

#[contractevent]
#[derive(Clone)]
pub struct FeeParamsScheduled {
    pub ln_fee_root: i128,
    pub treasury_fee_share_bps: u32,
    pub eta: u64,
}

#[contractevent]
#[derive(Clone)]
pub struct FeeParamsCancelled {}

/// Tokens the pool held above its recorded reserves, sent out by `skim`.
#[contractevent]
#[derive(Clone)]
pub struct Skimmed {
    #[topic]
    pub to: Address,
    pub pt: i128,
    pub asset: i128,
    pub yt: i128,
}

pub fn fee_params_scheduled(env: &Env, ln_fee_root: i128, treasury_fee_share_bps: u32, eta: u64) {
    FeeParamsScheduled {
        ln_fee_root,
        treasury_fee_share_bps,
        eta,
    }
    .publish(env);
}

pub fn fee_params_cancelled(env: &Env) {
    FeeParamsCancelled {}.publish(env);
}

pub fn skimmed(env: &Env, to: &Address, pt: i128, asset: i128, yt: i128) {
    Skimmed {
        to: to.clone(),
        pt,
        asset,
        yt,
    }
    .publish(env);
}
