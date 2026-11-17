# USTRY PT/YT AMM — `spield-ustry-market`

**Status:** implemented and tested on branch `ustry-amm`. **Not audited, not deployed.**
Contract: `contracts/ustry-market`. App: `frontend/src/lib/ustry-market.ts`,
`frontend/src/components/dashboard/ustry/UstryMarketPanels.tsx`. Deploy:
`scripts/deploy_ustry_market.mjs`.

## Why the Blend AMM carries over

The Blend stack (`sr` → `yield` → `srmarket`) and the USTRY series (`ustry-series`) are the same
principal/yield model with different names, so `srmarket`'s Pendle curve applies unchanged:

| Blend stack | USTRY series |
|---|---|
| SR share (the pool's non-PT leg) | the USTRY token itself (NAV accretes, so the pool's USTRY half earns) |
| PY index = SR exchange rate | high-water NAV = `FACTOR_SCALE / factor` |
| `mint_py`: face = SR × index | `split`: face = ⌊amount × FACTOR_SCALE / factor⌋ |
| PT redeems face ÷ index | `redeem` pays ⌊face × factor / FACTOR_SCALE⌋ |
| YT transfer hook settles both sides | YT claim token (`rwa-token`) settles both sides |

`ustry-market` compiles **the same `curve.rs` file** as `srmarket` (a `#[path]` include, not a
copy). `srmarket` and `shared` are untouched, so no deployed contract's WASM hash changes.

What could not be reused as-is: `srmarket` calls the Blend engine's `mint_py` / `redeem_py` /
`py_index_current`, and its YT-sale path authorizes a `pt.burn`, which on the USTRY claim token
*abandons* the claim and pays nothing. So the market is a sibling contract, not an adapter.

## Design decisions

1. **Exact conversions.** Every value-moving conversion uses the series' own `factor` and
   rounding (`usd_from_asset` = exactly what `split` mints, `asset_from_usd` = exactly what
   `redeem` pays), so splits and redeems the market performs reconcile to the stroop. The curve's
   `index` is derived from the same factor.
2. **Fresh NAV for pricing.** PT swaps and YT sales call `series.sync()` (a best-effort NAV fold)
   and price on the result, the USTRY form of `srmarket`'s `py_index_current` rule
   (`FINAL_CHECK.md` V2-01). YT buys price on the factor **their own split folds** (below).
   LP exits never touch the oracle.
3. **YT buys fold NAV once, not twice, and size without a read.** The split is sized from the
   factor the market *last observed*. The factor only ever falls, so any observed factor is an
   upper bound. The split performs the series' strict fold, and the trade is then priced on the
   post-split factor for every unit of face minted. All of that YT goes to the buyer, so none is
   stranded in the market. If NAV rose since the market last traded (for example, a keeper
   `sync()` while the pool sat idle), the buyer receives slightly more than requested (+0.197%
   after 20 idle days at 3.6%) and pays the fair price for exactly that. `quote_buy_yt_face`
   tells the app how much. Measured as WASM against RedStone's mainnet feed, these two changes took
   `buy_yt_exact_out` from 50.3% to 47.2% of the per-transaction memory limit (from 53.6% to 44.5%
   on the relay fixture).
4. **Series refusals become specific errors** (codes 120–129, above every shared code):
   `NavUnavailable`, `NavStale`, `NavDrawdown`, `SeriesPaused`, `SeriesCapReached`,
   `SeriesCustodyFrozen`, `PoolCustodyShortfall`, `SeriesNotBound`, `SeriesRejected`,
   `NoPendingChange`. The app maps each to a sentence. `shared` gained no variants, because that
   would change every dependent contract's WASM. Four series codes (6, 7, 9, 12) are also Stellar
   Asset Contract codes, so a USTRY transfer failing inside the series arrives with the same
   number. For those four the market names the series' reason only if the series' own `status()`
   (and, for custody, its USTRY balance) confirms it; otherwise it reports `SeriesRejected`. This
   runs only on the failure path.
5. **Clawback policy for the pool (new).** USTRY has `auth_clawback_enabled`. If USTRY is clawed
   back from the pool, every trade fails closed (`PoolCustodyShortfall`). `remove_liquidity` stays
   open: each leg is paid pro-rata from `min(reserve, held)` while the full pro-rata claim is retired
   from the reserve. Every LP takes the same haircut whatever order they leave in, and a later
   restoration benefits whoever remains. This complements the series' policy A, where a clawback
   from the *series* freezes its USTRY payouts, which blocks YT trades only.
6. **Trades keep the pool where the curve can price it.** The curve refuses to price at all
   outside a 0.5%–99.5% PT share, and nothing can move a pool back once it is outside. The curve
   checks the post-fee input, the pool books the LP fee too, and NAV growth keeps lowering the PT
   share between trades. So with the flatter deploy curve (`scalar_root` 160), one large PT buy
   could book the pool at about 0.8% and leave it one NAV update from never trading again. Every
   trade therefore checks the **booked** reserves against 1%–99%, which leaves a 2× margin for
   drift. A trade that moves an out-of-band pool back towards balance is always allowed. The first
   deposit must also fall inside 1%–99% (anyone may seed first), valued at the factor `initialize`
   cached, so no oracle read is needed.
7. **Fee changes are timelocked.** `schedule_fee_params(ln_fee_root, treasury_fee_share_bps)` →
   `apply_fee_params()` after the governance timelock (≥ 24 h, the same as upgrades), with
   `cancel_fee_params` and `pending_fee_params`. Traders and LPs see a change coming. `pause` stays
   instant, because it is a safety switch. `set_treasury` stays instant too: it moves no trader or
   LP funds, and a treasury that can no longer receive USTRY must be replaceable at once. This
   intentionally differs from the Blend `srmarket`.
8. **`skim(to)`** (admin) sends out only what the pool holds **above** its recorded reserves, plus
   any YT. That covers donations, and an issuer restoration that arrives after LPs already exited
   with a haircut; before `skim`, those tokens stayed stranded with no owner. It can never reach
   reserves, and while the pool is short the excess is zero.
9. **No USDC router.** USDC → USTRY is a classic DEX path payment. A contract cannot invoke one, and
   a transaction cannot combine one with a contract call. The app converts on Markets first, so
   USDC → PT/YT is two signatures, stated up front. If a Soroban AMM ever holds deep USTRY/USDC
   liquidity, a router becomes possible; no such pool was evaluated here.

## What works when

| Condition | PT swaps | Buy YT | Sell YT | Add LP | Remove LP |
|---|---|---|---|---|---|
| Normal | yes | yes | yes | yes | yes |
| NAV stale / feed down | yes (stored NAV) | `NavStale` / `NavUnavailable` | yes | yes | yes |
| NAV below high-water | yes | `NavDrawdown` | yes | yes | yes |
| Series paused / capped | yes | `SeriesPaused` / `SeriesCapReached` | yes | yes | yes |
| Clawback from series | yes | `SeriesCustodyFrozen` | `SeriesCustodyFrozen` | yes | yes |
| Clawback from pool | `PoolCustodyShortfall` | same | same | same | yes, pro-rata |
| Market paused | `Paused` | `Paused` | `Paused` | `Paused` | yes |
| At/after expiry | `SeriesExpired` | same | same | same | yes |

Each row is pinned by a test in `src/test.rs`.

## Launch parameters (measured)

`calibrate_the_fee_root_and_scalar_for_ustry`, round trip at a 1%-of-pool trade, 3.5% implied:

| term | scalar_root | fee root/yr | PT round trip | YT round trip |
|---|---|---|---|---|
| 90d | 40 | 0.25% | 0.136% | 14.57% |
| 90d | 40 | 0.10% | 0.062% | 6.84% |
| 90d | 160 | 0.25% | 0.126% | 13.77% |
| **90d** | **160** | **0.10%** | **0.052%** | **5.93%** ← deploy default |
| 90d | 160 | 0.05% | 0.028% | 3.17% |
| 30d | 160 | 0.10% | 0.017% | 5.95% |

A YT trader pays about `ln_fee_root ÷ yield` of the YT's value per side. At USTRY's ~3.5% NAV
growth, Blend's 0.25%/yr root is expensive. Price impact is the other half: at a 5%-of-pool trade
it dominates, and the fee root barely matters. **Pool depth relative to trade size is the real
lever**, so the planned 46-USTRY mainnet cap is a demonstration, not a market.

Deploy defaults: `scalar_root` 160 (as `V2_WORK.md` §14 recommends for Blend), fee root 0.10%/yr,
opening rate 3.50%, treasury share 20%.

Other measured results:

- Any seed ratio opens at the configured rate (PT 0.991553 at 90d/3.5% for 1:1, 2:1 and 1:2).
- PT walks to par (0.991553 → 0.999906 a day before expiry).
- PT held 30 days realized 3.345% against a 3.5% quote (the entry fee amortized over a short
  term).
- YT bought through the pool earns exactly the series' NAV growth on its face.
- Over 180 days with no trades, the pool's USTRY half gained the NAV growth.

## Resource cost (compiled WASM)

`wasm_budget_test.rs`, every contract running as its release WASM. The assertion is half of each
network limit, because `srstack.md` §1 records a path that measured 22% locally and did not run on
chain.

**Relay-oracle fixture (testnet shape):**

| path | instructions | memory |
|---|---|---|
| `swap_exact_asset_for_pt` | 11.0% | 29.2% |
| `swap_exact_pt_for_asset` | 12.7% | 29.5% |
| `buy_yt_exact_out` (with a new NAV sample to fold) | 12.6% | 44.5% |
| `sell_yt_exact_in` | 12.4% | 38.5% |
| `add_liquidity` | 6.2% | 19.4% |
| `remove_liquidity` | 1.5% | 15.5% |

Where the memory goes: one NAV fold (3 oracle calls) is 5.1 MB, a pure `state()` read is 1.3 MB,
`deposit_split` (with its strict fold) is 10.2 MB, and a YT claim-token transfer is 2.6 MB.

**RedStone mainnet fork** (genuine USTRY SAC and RedStone's SEP-40 wrapper from captured mainnet
state; this is the mainnet configuration):

| path | instructions | memory |
|---|---|---|
| `swap_exact_asset_for_pt` | 11.3% | 32.0% |
| `swap_exact_pt_for_asset` | 13.1% | 32.3% |
| `buy_yt_exact_out` | 12.9% | **47.3%** |
| `sell_yt_exact_in` | 13.0% | 41.3% |
| `remove_liquidity` | 1.5% | 15.5% |

RedStone's fold costs about 1.1 MB more than the relay's. `buy_yt_exact_out` is the tightest path.
Further savings would have to come from the series itself: `deposit_split` makes four claim-token
`issued` calls, including a receipt mint and burn that cancel out.

These are fixture measurements, not chain measurements. **Simulate every path on testnet before
seeding real liquidity** (`buy_yt_exact_out` above all).

## Tests

- `cargo test -p spield-ustry-market`: 47 tests against the real series, NAV relay and claim
  tokens over a clawback-enabled SAC. They cover exact conservation on every trade, NAV
  freshness/drawdown/pause/cap refusals, both clawback policies, expiry and post-maturity
  redemption, slippage/deadline/zero/overflow guards, panic-free quotes, ratio-guarded LP adds,
  donations, the fee split, admin bounds, three tests with real (non-mocked) authorization, and the
  calibration above.
- `cargo test -p spield-ustry-market --features wasm-budget` (build the release WASMs first): the
  two budget tests above.
- `frontend`: `npm run test:ustry:market` (proportional-add rounding matches the contract to the
  stroop; every market error has a message) and the existing `npm run test:ustry`.

## Deploying (testnet first)

```sh
stellar contract build            # or: cargo build --release --target wasm32v1-none
node scripts/deploy_ustry_market.mjs testnet --admin <key> --treasury <G…|C…> --series-label series-2
```

The script refuses a classic-account treasury without a USTRY trustline, because every fee-bearing
trade would fail. It verifies the deployment on chain and writes
`frontend/src/lib/ustry-market-testnet-series-2.json`. The app then shows the PT/YT trade panel on
Markets and the pool on Liquidity for that series. Series without a market keep the existing
"not deployed" pages.

Seeding is a separate, funded step: split USTRY on the series for PT, then
`add_liquidity(PT, USTRY)`. Any ratio opens at the configured rate.

## On chain (Stellar testnet, 16 November 2026)

- **USTRY Series 2 market** `CC6LKM5HTP6DNRWXUY33WBD7VM6OHJXD3GIHPQWEWB525X6EWADFXWPA`, deployed by
  `deploy_ustry_market.mjs` and seeded for the app. `live_ustry_market.mjs series-2`: 48 checks,
  0 failed ([evidence](live-ustry-market-series-2.json)). Its admin and treasury are a throwaway
  test key; hand admin over with `propose_admin` / `accept_admin` before relying on it.
- **Controlled fixture** (own NAV oracle, series and market on a clawback-enabled test asset):
  `live_ustry_market.mjs fixture`: 65 checks, 0 failed ([evidence](live-ustry-market-fixture.json)).
  It drove on chain every refusal in the table above (#101, #121–#126), equal-haircut LP exits
  after a pool clawback, restoration, and maturity through finalization and PT redemption.
- **The app**: `frontend/scripts/test-ustry-market-ui-live.mjs` drives the real Markets and SR
  Wrapper pages with real signatures through every USTRY / USDC / sUSTRY route: 44 checks, 0 failed.

## Not done

1. **Testnet only.** Nothing is deployed on mainnet.
2. **Not audited.** New contract, new clawback policy, and a new cross-contract auth path
   (`authorize_asset_pull` into the series' `deposit_split`).
3. **Add-liquidity auth drift.** As with `srmarket`, `add_liquidity` pulls amounts derived from
   live reserves. A trade landing between simulation and execution changes them, and the signed
   auth no longer matches, so the add fails and must be retried. It is safe, never mis-priced.
4. **Mainnet sizing.** The series cap bounds the pool's PT too, so pool depth is capped by the
   series cap. Raise both together.
5. **Admin.** Single key. Use the same multisig plan as the series before any real liquidity.
6. **The deployed testnet market runs the previous WASM.** The band guard, timelocked fees,
   `skim` and error confirmation are in the source and tests (49 tests) but not on chain yet. Ship
   them with `schedule_upgrade` + `apply_upgrade` (24 h timelock), or by redeploying.
7. **Issuer-controlled exits.** `remove_liquidity` pays PT and USTRY together. If the issuer
   freezes an LP's USTRY, their PT leg waits with it. This is accepted: the PT is the series' claim
   on the same issuer's asset.
8. **Discrete NAV steps.** A trader who could order trades around a NAV fold could capture about
   one step of yield near expiry. This is the same exposure as Pendle's discrete yield index, and
   Stellar's ordering makes it hard to do in practice.

### Trade panel (app)

- Every market trade is held to the quote the user **reviewed**: the on-chain minimum is that
  quote less the chosen slippage. If a fresh simulation at click time is already below it, nothing
  is signed. (Before this, the bound came from the click-time simulation, so a price move between
  review and click went through silently.)
- Buying YT with sUSTRY withdraws the whole max-in, including the slippage allowance. The unused
  part is now returned in the asset paid with, in a third signature: deposited back as sUSTRY, or
  swapped back to USDC. If that isn't possible (deposits closed, or too small to swap), the user is
  told it stays as USTRY.
- Token failures inside trade and LP calls (not enough balance, frozen balance, no trustline, not
  enough PT/YT) get a clear message instead of a vague one.
