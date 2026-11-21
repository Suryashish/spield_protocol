# Proper test of the USTRY contracts

**Date:** 2026-11-22
**Scope:** every contract on the USTRY path, plus the shared code it uses.

| Contract | File | Role |
|---|---|---|
| `spield-ustry-series` | `contracts/ustry-series/src/lib.rs` (910 lines) | Deposit USTRY, split into PT + YT, NAV fold, yield, maturity |
| `spield-ustry-market` | `contracts/ustry-market/src/{lib,storage,events}.rs` (1,605 lines) | PT/USTRY AMM, YT buy and sell |
| `spield-ustry-nav` | `contracts/ustry-nav/src/lib.rs` (283 lines) | Testnet SEP-40 NAV relay (stands in for RedStone) |
| `spield-ustry-oracle` | `contracts/ustry-oracle/src/lib.rs` (158 lines) | Series 1 (v1) NAV relay, legacy |
| `spield-rwa-token` | `contracts/rwa-token/src/lib.rs` (173 lines) | SEP-41 facade for the receipt, PT and YT claims |
| shared | `shared/src/{governance,token,math}.rs`, `srmarket/src/curve.rs` | Admin rotation and upgrade timelock, allowances, mul-div, AMM curve |

---

## 1. Verdict

**There is no direct theft bug: an outsider with no keys cannot take anyone's funds.** All 86 tests pass. That covers 74 existing tests and 12 new adversarial ones. A randomised run of 600 mixed operations kept every accounting invariant and conserved USTRY to the stroop.

> **Mainnet with no relayer:** see **§8** (added 2026-11-22). Without a relayer, M-2 becomes
> **High** (MN-H1: YT can be paid nothing). There is also one new Medium (MN-M1: the app
> overstates claimable yield) and three new Low items. §8.6 is the guarded-launch checklist.

**It is still not completely fine.** There is one High issue and three Medium issues to fix or explicitly accept before larger caps:

| ID | Severity | Issue | Proven by |
|---|---|---|---|
| H-1 | **High** | A bad NAV print can move **~13% of PT principal to YT** at the end of a 1-year series, because rate-cap headroom builds up over time | `audit_h2_…` |
| M-1 | **Medium** | Anyone can make the first LP deposit at an extreme ratio and **permanently brick** a freshly initialized market | `audit_h8b_…` |
| M-2 | **Medium** | If nobody syncs before `expiry + grace`, finalization **pays YT holders zero** for the whole term | `audit_h5_…` |
| M-3 | **Medium** (centralization) | `bind_tokens` trusts what a token says about itself, so a backdoored claim token passes every check and can move all claims | `audit_h1_…` |
| L-1 … L-5 | Low | Uncapped `value_usd`, window flush at finalize, v1 oracle fills up at 256 samples, trading depends on oracle liveness, wide NAV move bound | see §4 |
| I-1 … I-9 | Info | Stranded dust and burns, events, error codes, TTL edge | see §5 |

---

## 2. How it was tested

### 2.1 Baseline (existing suites, unchanged code)

Run in WSL Ubuntu (`cargo 1.99.1`) from `spield_protocol/contract/spield`:

```bash
cargo test -p spield-ustry-oracle -p spield-ustry-nav -p spield-ustry-series \
           -p spield-ustry-market -p spield-rwa-token
```

| Crate | Result |
|---|---|
| spield-ustry-market | 38 passed |
| spield-ustry-series | 28 passed |
| spield-ustry-nav | 7 passed |
| spield-ustry-oracle | 1 passed |
| spield-rwa-token | 0 (it is tested through series and market) |

### 2.2 New adversarial suite

Added files (test-only; no contract logic changed):

* `contracts/ustry-market/src/audit_test.rs` is new. It has 11 tests on the real series, NAV relay, claim tokens and market, over a SAC with clawback enabled. It also includes a hostile `EvilToken` contract.
* `contracts/ustry-market/src/test.rs` gains three lines at the end that include `audit_test.rs` as a child module, so it reuses `World`.
* `contracts/ustry-oracle/src/lib.rs` gains one test, `audit_h10_…`, inside the existing `#[cfg(test)]` module.

```bash
cargo test -p spield-ustry-market audit -- --nocapture --test-threads=1   # prints the numbers below
cargo test -p spield-ustry-oracle audit
```

**Final run: 86 passed, 0 failed** (market 49, series 28, nav 7, oracle 2).

A passing `audit_` test means the behaviour in its name was reproduced. For a defence, that means the defence held. For a finding, it means the weakness is real.

### 2.3 Not run / out of scope

* `fork-tests` (series, against a captured mainnet RedStone snapshot) and `wasm-budget` (market, needs release WASMs built first) were not run.
* `srmarket/src/curve.rs` is shared with the Blend market. It was exercised through every trade path here but not re-derived line by line.
* The deployed configuration was not read on-chain. Only `frontend/src/lib/ustry-deployment.json` (testnet: `maxAge 46800`, cap 1,000 USTRY) and `research/ustry/v2-sep40-series.md` (`max_apr_bps 2000`, `window 16`, `grace` 3 to 7 days) were checked.
* The relay and keeper scripts and the frontend were not reviewed.

---

## 3. High and Medium findings

### H-1 — Rate-cap headroom builds up, so one bad print can shift up to ~13% of principal (High)

**Where:** `ustry-series/src/lib.rs:245-252` (fold) and `:260-265` (`rate_cap`).

The high-water mark may rise to `anchor · (1 + max_apr · (t − t_seed) / year)`. That bound is measured **from the seed sample, once, for the whole series**. Real USTRY NAV grows about 3.6%/yr, but `max_apr_bps = 2000` allows 20%/yr. The gap between the two builds up unused. A single spiked print near expiry can use all of it at once. Every unit the high-water mark rises takes USTRY from PT holders and gives it to YT holders.

The sources of a bad print:
* On testnet, the publisher is a hot key on `ustry-nav`. It can move the price 50% per publish every 60 s (`max_move_bps` up to 5000, 60 s floor, `ustry-nav/src/lib.rs:355-362`).
* On mainnet, it would take a RedStone fault or manipulation. Thin USTRY markets have been manipulated before: MAINNET.md records the YieldBlox drain, where USTRY was pushed from $1.06 to $107.

**Evidence (`audit_h2_…`):** a 1-year series, 10,000 USTRY split, PT and YT held by different people. The relay prints honestly for 364 days, then publishes two +50% prints 60 s apart.

```
honest NAV 111877347, spiked print 251724030, high-water now 129540904 (= rate cap)
value_usd(1 USTRY) after the spike = 25172403 (honest ~11187734)
after the honest price returns, entry_open = false
PT holder gets 96525096524 honest vs 83371323251 attacked
   (loss 13153773273 = 13.15% of the 10,000 USTRY deposit); YT holder 3474903474 -> 16628676747
```

There are two more consequences:
* After the honest price returns, NAV sits below the ratcheted high-water mark. `split` and YT buys stay blocked (drawdown) until real NAV catches up, which can take the rest of the series. A spike in mid-term closes new entry for months.
* `value_usd` reports the raw 2.25× price (L-1).

**Fix:**
1. Bound each rise **against the last high-water mark and the time elapsed since it was set**, not against the seed:
   `hw_next ≤ hw_prev · (1 + max_apr · (t − t_prev) / year)`.
   Headroom can then never build up. The compounding over a year is below `e^max_apr − (1 + max_apr)`, which is negligible. Store the timestamp of the last high-water rise in `State`.
2. Set `max_apr_bps` near the real yield plus a margin, for example 600 to 800, not 2000.
3. On `ustry-nav`, deploy with `max_move_bps` at the floor, `100` (1%). Daily USTRY moves are around 0.01%.
4. Optionally, ignore a print that moves more than X% from the last folded price instead of folding it at the cap.

### M-1 — A hostile first LP permanently bricks a new market (Medium)

**Where:** `ustry-market/src/lib.rs:299-340` (`add_liquidity`), together with `MINIMUM_LIQUIDITY` at `:63`.

`initialize` and the first `add_liquidity` are separate calls, and `add_liquidity` is permissionless. Anyone can seed first at an extreme ratio. When that LP withdraws, the 1,000 locked shares keep a sliver of the bad ratio in the pool **for ever**. Every later LP must match it.

**Evidence (`audit_h8b_…`):**
```
hostile seed 10 USTRY of PT : 100,000 USTRY; pt_price 0
buy PT ok = false, sell PT ok = false
after the attacker leaves, locked reserves PT 11 : USTRY 96226
an honest 1:1 add with min_shares=0 -> ok = false        (ImbalancedLiquidity)
with min_shares=1 it mints ... and the pool is PT 11431432 : USTRY 100000096208
trading after an honest LP joins -> buy PT ok = false
```
No funds are lost, because the LP exit works. The market has to be redeployed and re-wired, though. The attack costs almost nothing and can be repeated on every new deployment.

**Fix (any one of these):**
* Seed inside `initialize`: it takes `pt_in` and `asset_in` from the admin.
* Allow only the admin to make the first `add_liquidity`.
* Reject a first deposit whose spot price is far from the price that `initial_apy` implies.

### M-2 — A grace finalize on an unsynced series pays YT nothing (Medium)

**Where:** `ustry-series/src/lib.rs:650-651` (`finalize`, grace branch).

The stored state moves forward only on `sync`, a split, or a market trade. Once `expiry + grace` passes, `finalize` deliberately freezes the **stored** state without reading the feed, so that a broken feed cannot block it. If the series sat idle, every print it never folded is lost. The YT yield for the whole term goes to PT holders instead. A PT holder has a reason to wait out the grace period and then finalize.

**Evidence (`audit_h5_…`):** a 30-day series. The feed prints honestly through expiry, but nobody syncs.
```
finalized high-water 108000000 (seed 108000000); YT would have earned ~295016889 (≈29.5 USTRY per 10,000)
```

**Fix:** this is an operational risk, not a code bug, and it needs a guarantee:
* The relay or keeper calls `sync()` after every publish and calls `finalize()` as soon as a post-expiry sample exists. Add an alert if `status().synced == false` for more than a few hours, or if the series is not finalized within 24 h of expiry.
* Optionally, make `grace` long (the maximum is 90 days). Or allow a grace finalize only after a recent `sync()` has been recorded on-chain.

### M-3 — Claim-token binding and admin powers are trusted, not verified (Medium, centralization)

**Where:** `ustry-series/src/lib.rs:393-408` (`bind_tokens`), plus the governance timelock in `shared/src/governance.rs`.

`bind_tokens` checks only that each token *says* `series() == this`, the right `kind()` and `decimals() == 7`. Any contract can say that. After binding, `transfer_claim` and `burn_claim` trust that token completely.

**Evidence (`audit_h1_…`):** `EvilToken` answers correctly and has a `steal()` that calls `transfer_claim` with **no signatures at all** (`set_auths(&[])`). The thief then withdraws the victim's 1,000 USTRY.

Binding is one-shot and admin-gated, so the risk is a malicious or compromised deployer key, or a mistake in the deploy script. The same admin can also schedule an upgrade of the series or market after the 24 h timelock. Holders who have only PT cannot leave the series before maturity (combining needs YT), so 24 h is not a real exit window for them.

**Fix:**
* In `bind_tokens`, check `address.executable() == Executable::Wasm(EXPECTED_HASH)`, with the hash fixed in the constructor. Or deploy the three claim tokens from the series constructor with the deployer, so their code is known.
* Put the admin of series and market behind a multisig. Publish the WASM hashes of the claim tokens. State in the UI that PT-only holders cannot exit before maturity except through the market.

---

## 4. Low findings

| ID | Finding | Where | Evidence / note | Fix |
|---|---|---|---|---|
| L-1 | `value_usd` prices with the **raw** last print, not a capped or high-water price, so a spike reports 2.25× | `ustry-series/src/lib.rs:714-725` | `audit_h2`: 25172403 vs honest 11187734 | Return `min(last_price, high_water)`, or document it as unsafe for collateral or limits |
| L-2 | If more than `window` (16) prints arrive after expiry before anyone finalizes, the last rise before expiry is never folded, and YT loses it | `fold` `:218-254`, `finalize` `:653` | `audit_h4`: peak 108633835; finalized with 1 print 108633835, with 16 prints 108308909 | Covered by M-2's keeper. Or refuse a boundary finalize when the oldest record returned is newer than `last_observation` (a gap) |
| L-3 | v1 `ustry-oracle` history is append-only with a cap of 256. After that, every `publish` fails with `Full` for ever (about 128 days at the 12 h cadence) | `ustry-oracle/src/lib.rs:106-108` | `audit_h10` | Retire every Series 1 deployment that depends on it before it fills up. Already fixed in `ustry-nav` (ring buffer) |
| L-4 | Every market trade, YT sales included, calls `series.sync()`. A feed that **exhausts the budget** (a failure `try_` cannot catch) blocks all trading. LP exits are unaffected | `ustry-market/src/lib.rs:1065-1075` | Analysis. The series' own exits are already covered by `a_budget_burning_feed_cannot_block_any_exit_or_late_finalize` | Accept, since the feed is RedStone. Or let `sell_yt` and PT swaps fall back to `state()` when a flag is set |
| L-5 | `ustry-nav` allows `max_move_bps` up to 5000 (50%) with a 60 s floor, so a hot publisher key can move the price 2.25× in two minutes. The test fixture uses 5000 | `ustry-nav/src/lib.rs:265-269, 355-362` | `audit_h2` | Deploy at 100. Lower the ceiling to around 500. Consider a two-step `set_publisher` |

---

## 5. Informational

| ID | Note |
|---|---|
| I-1 | Burning PT or YT leaves its backing in the series for ever, and there is no sweep. `audit_h6`: after burning all PT, 997 USTRY stays in `backing` with nobody able to claim it. This hurts only the person who burned. |
| I-2 | YT sent to the market address keeps earning yield that the market has no function to claim. |
| I-3 | Clawback policy A (by design): a clawback from the series freezes **every** USTRY payout for every user until restored. A clawback from the pool fails trading closed and pays LPs a fair pro-rata share. Both are covered by existing tests. |
| I-4 | `approve` with an `expiration_ledger` beyond the network max TTL reverts (`audit_h7b`). Wallets must cap it, as with the SAC. |
| I-5 | `ensure_deadline` reverts with `SeriesExpired` (`ustry-market/src/lib.rs:1056-1060`). A dedicated `DeadlineExceeded` code would be clearer. `deadline_ledger = 0` means no deadline. |
| I-6 | The treasury must be able to receive USTRY. If the issuer deauthorizes it, every fee-bearing trade reverts until `set_treasury` is called. |
| I-7 | No events for `ustry-nav` `set_publisher`, `set_min_interval` and `set_max_move_bps`, or for series `set_paused` and `set_cap`. Monitoring cannot see them. |
| I-8 | Sending 1-stroop YT to someone forces a settle on them. Each settle floors and loses less than 1 stroop per NAV step. Negligible. |
| I-9 | `transfer_from` and `burn_from` with amount 0 succeed with no allowance and emit a 0-amount event in the victim's name. No balance moves. This matches SEP-41 and is covered by `zero_transfers_from_strangers_do_not_touch_the_owner`. |

---

## 6. Defences that were attacked and held

| Attack | Result | Test |
|---|---|---|
| Unsigned caller on every owner or admin path: claim-token `issued`, `transfer`, `burn`; series `split`, `claim_yield`, `redeem`, `burn_claim`, `bind_tokens`, `propose_admin`; NAV `publish`, `set_publisher`, `set_max_move_bps`; market `remove_liquidity`, `buy_yt`, swaps, `set_treasury`, `set_ln_fee_root`, `schedule_upgrade` | All refused | `audit_h7` |
| `bind_tokens` called a second time | Refused | `audit_h7` |
| `transfer_from` with no allowance, over the allowance, or after expiry | Refused; the allowance is used up exactly | `audit_h7` |
| Just-in-time YT: buy 60 s before a NAV print, sell after it, claim | **Loses** 49.8 USTRY at the recommended fee and still loses 40.9 USTRY **with zero fee** (price impact is far larger than one print of yield, 0.9 USTRY) | `audit_h3` |
| 150 add/remove cycles with odd amounts to farm rounding | PT change 0, USTRY change 0 | `audit_h8` |
| 600 random operations by 5 actors (split, YT buy and sell, PT swaps, add and remove liquidity, claims, combines, NAV prints), then expiry, finalize and full exit | After every step: series custody ≥ obligations, market custody ok, ΣPT = `face`, ΣYT = `total_yt`, market holds no YT. At the end, **total USTRY exactly conserved**. Leftover is 596 stroops of rounding dust in the series and 1,517 stroops of locked minimum liquidity in the market | `audit_h9` |
| Existing suite, re-run | Broken, malformed, descending, oversized or budget-burning feeds; stale and drawdown gating; boundary and grace finalization; linear rate bound; clawback (both policies); pause and cap; dust redemption; feed clock skew; two-step admin; upgrade timelock; mainnet per-transaction budget | 74 passed |

---

## 7. Recommended order of work

1. **H-1:** switch the rate cap to "since the last high-water rise", lower `max_apr_bps`, and deploy `ustry-nav` with `max_move_bps = 100`. Re-run `audit_h2`. After the fix the attacked PT payout should match the honest one within about 0.5%.
2. **M-1:** seed the pool atomically in `initialize`, or allow only the admin to seed it. Flip the last assertion in `audit_h8b` so that trading works.
3. **M-3:** pin the claim-token WASM hash in `bind_tokens`. `audit_h1` should then fail to bind `EvilToken`.
4. **M-2 and L-2:** a keeper that syncs after each publish and finalizes right after expiry, with alerts.
5. L-1, L-3, L-5 and the Info items as time allows.

---

## 8. Mainnet with no relayer — guarded-launch review (2026-11-22)

### 8.1 What mainnet actually is

The configuration comes from `scripts/ustry_v2.mjs` (mainnet profile) and `scripts/deploy_ustry_market.mjs` (defaults):

| Item | Mainnet value |
|---|---|
| NAV source | RedStone SEP-40 wrapper `CBMGLKUQ…WYRF`, read **directly**. `ustry-nav` and `ustry-oracle` are not deployed, so §4 L-3 and L-5 do not apply |
| USTRY | SAC `CBLV4ATS…OPNUR`, issuer `GCRYUGD5…MYWC` |
| Series | 30-day term, `max_age` 46,800 s, `grace` 7 days, `max_apr_bps` 2000, cap 1,000 USTRY, `window` 16 |
| Market | scalar root 160, fee root 10 bps, opening APY 3.5%, treasury share 20% |
| Who calls `sync()` | **Nobody.** It only happens as a side effect of a market trade, a split or `deposit_split`. The app's "sync" is a simulation (`frontend/src/lib/ustry.ts:133`) and writes nothing |

### 8.2 Live mainnet read (read-only, ledger 65,601,267, 2026-11-21 20:19 UTC)

`scripts/probe_ustry_oracle.mjs` and `scripts/fetch_redstone_fork.mjs` were run read-only (simulations only, no keys, nothing submitted). Output was saved outside the repository.

| Check | Result |
|---|---|
| RedStone WASM hashes (feed / adapter / SEP-40) | `3e464b6d…`, `f0ccdffc…`, `5700be21…`: **unchanged** since the October probe |
| RedStone owner | `GCXYXZHR…LUFY` (unchanged). It can change the SEP-40 mapping, decimals and code with no timelock. The wrapper is shared by 22 assets |
| `base` / `decimals` / `resolution` | `Other(USD)` / 8 / 43,200 |
| Latest price | $1.081102, 31,400 s old at read time |
| **Records retained** | **10**, even when 16 or 32 are requested, covering 305,490 s (**about 3.5 days**) |
| Heartbeat intervals observed | 43,210–43,220 s, plus off-cycle prints (2,640 s, 340 s). The slack under `max_age` is **about 3,580 s** |
| Instance TTLs | feed 21.0 days, adapter 13.1 days, **SEP-40 wrapper 7.5 days** (corrected in §8.8; an earlier draft gave the feed's 21 days for the wrapper). RedStone normally extends them, and anyone can |
| USTRY issuer flags | `auth_required` **false** (contracts can hold USTRY), `auth_revocable` **true**, `auth_clawback_enabled` **true**. The issuer has 5 signers with threshold 3 |
| Network protocol | 29. The tests run the SDK-25 host. The contracts are already live on testnet under the current protocol |

### 8.3 Mainnet tests run

| Suite | Command | Result |
|---|---|---|
| Fork tests on the **captured** RedStone state (2026-10-30) | `cargo test -p spield-ustry-series --features fork-tests fork` | 3 passed |
| Fork tests on **today's** RedStone state (fixture swapped in temporarily, then restored byte-for-byte) | same | 3 passed: seeds at $1.081102, `deposit_split` 4.85M CPU, stale blocks entry only, grace finalize works |
| Compiled-WASM budget, including the RedStone mainnet fork | `cargo build --release --target wasm32v1-none …` then `cargo test -p spield-ustry-market --features wasm-budget wasm` | 2 passed |
| New mainnet-profile suite: `ustry-market/src/mainnet_audit_test.rs` (RedStone-like feed with 10 retained records, 43,215 s heartbeat, nobody syncing, the exact mainnet params) | `cargo test -p spield-ustry-market mainnet_audit -- --nocapture` | 6 passed |
| Whole USTRY workspace after all additions | `cargo test -p spield-ustry-{oracle,nav,series,market} -p spield-rwa-token` | **92 passed, 0 failed** |

Peak per-transaction cost on the RedStone fork, as compiled WASM:

| Path | CPU | Memory |
|---|---|---|
| `buy_yt_exact_out` | 12.7% | **47.2%** |
| `sell_yt_exact_in` | 12.8% | 41.3% |
| `swap_exact_pt_for_asset` | 13.1% | 32.3% |
| `swap_exact_asset_for_pt` | 11.3% | 32.0% |
| `remove_liquidity` | 1.5% | 15.5% |

All paths fit with room. `buy_yt` memory is the one to watch if `window` is raised.

### 8.4 Mainnet findings

#### MN-H1 — With no keeper, YT holders can be paid **zero** for the whole term (High on mainnet; this is M-2 made worse)

This combines M-2 and L-2 with RedStone's short retention. Nothing folds NAV during an idle term. At finalization the series can only fold what RedStone still retains, which is the last 10 prints, about 3.5–4.5 days. The grace path folds nothing.

`audit_mn1_…` (500 USTRY split, no trades, no sync):

```
finalize 1d after expiry -> high_water=108314344 YT paid 14510728
finalize 3d after expiry -> high_water=108314344 YT paid 14510728
finalize 4d after expiry -> high_water=108314344 YT paid 14510728
finalize 5d after expiry -> high_water=108000000 YT paid 0
finalize 6d after expiry -> high_water=108000000 YT paid 0
finalize 8d after expiry -> high_water=108000000 YT paid 0     (grace path)
```

So unless **someone calls `sync()` or `finalize()` within about 4 days of expiry**, every YT holder loses the whole term's yield to PT holders. The live feed's off-cycle prints shorten that window further: today's 10 records cover only 3.5 days. Market trades sync as a side effect, but a quiet guarded launch may have none.

**Fix (needed before mainnet; no relayer or special key required):**
1. **A keeper.** Any funded account runs a cron job: call `series.sync()` every 12–24 h, and `series.finalize()` as soon as `status().finalizable` turns true after expiry (normally within 12 h). Both are permissionless and cost cents. Extend `scripts/ttl_keeper.mjs`, which already runs this pattern for the Blend series.
2. **Alerts.** Alert if `status().synced == false` for more than 24 h, or if a series is not finalized 24 h after expiry.
3. Optional contract hardening: refuse a boundary finalize while there is a gap between `last_observation` and the oldest retained record, or shorten `grace` so the boundary path is the normal one. Neither replaces the keeper.

#### MN-M1 — The app shows more claimable yield than `claim_yield` pays (Medium on mainnet)

The v2 app shows `status().state`, which is a **simulated** fold (`frontend/src/lib/ustry.ts:133`, `entitlement()` at `:248`). `claim_yield` pays from the **stored** state. With no relayer, the two differ whenever no trade has happened recently.

`audit_mn2_…`: on day 15 the app shows **7,142,929** claimable, and `claim_yield` pays **0**. After one permissionless `sync()` the same claim pays 7,142,929. The user sees a successful transaction that paid nothing, or only part, and the button stays enabled.

**Fix:** in the claim flow, when `status.synced === false`, submit `sync` first (one extra signature), then `claim_yield`. Alternatively, show "claimable now" from `state()` and "after sync" from `status()`.

#### MN-H1b — How big H-1 is on mainnet

`audit_mn3_…`: a 2× RedStone print one minute before expiry, 30-day term.

| `max_apr_bps` | Principal moved from PT to YT |
|---|---|
| 2000 (current profile) | **1.322%** |
| 800 | **0.358%** |

The source would be RedStone's 3-of-5 signers, its owner key (which can remap the shared wrapper to another 8-decimal USD feed without a timelock), or a manipulated upstream price. The series' rate cap is the only defence. The exposure scales with term length; at a 1-year term it is the 13% in §3. **For the guarded launch, set `max_apr_bps` to 800** if the H-1 code fix is not in yet.

#### MN-L1 — Only about 1 h of heartbeat slack (Low)

`audit_mn4_…`: one RedStone print that is 1 h 05 min late closes entry (`yt_entry_open = false`, `buy_yt` reverts with `NavStale` #121). `sell_yt`, PT swaps, combining and LP exits all keep working, and entry reopens on the next print. This blocks entry only; no funds are at risk. A stale split harms only the user making it, because it is zero-sum between their own PT and YT. Consider `max_age` of 90,000 s (25 h) so that one missed heartbeat is not an outage.

#### MN-L2 — At launch size, pool depth limits YT buys before the cap does (Low / sizing)

`audit_mn6_…`: a 350 PT : 350 USTRY pool sells about **370 YT face**. After that, YT buys revert with `InsufficientLiquidity` (#80), because the pool's USTRY pays for every PT the split mints. The series was at 693 of 1,000 USTRY at that point. `audit_mn5_…` confirms that the cap itself stops cleanly with `SeriesCapReached` (#124) while sales keep working. Size the seed with this in mind, and show a clear "pool depth" message in the app.

#### MN-L3 — `max_asset_in` above the wallet balance fails with an unclear SAC error (Low / UX)

`buy_yt_exact_out` pulls the full `max_asset_in` first. If it exceeds the wallet's balance, the SAC reverts with `#10` (BalanceError) before any market logic runs. Found while writing `audit_mn5`. In `frontend/src/lib/ustry-market.ts:241-247`, the bound is `expected + slippage`. Clamp it to the wallet balance, and map `#10` to a message.

#### Earlier findings, re-rated for mainnet

| ID | Mainnet status |
|---|---|
| H-1 | Applies. 1.32% at the current profile, 0.36% with `max_apr_bps` 800 (MN-H1b) |
| M-1 | Applies, because `deploy_ustry_market.mjs` initializes, and seeding is a separate transaction. The impact is limited: a griefed market can be redeployed against the same series. Seed in the very next transaction and check `reserves()` |
| M-2 | **Promoted to MN-H1** |
| M-3 | Applies. Use a multisig admin. After deploying, check that each claim token's on-chain WASM hash equals `wasm.token` in the deploy JSON. `deploy_ustry_v2.mjs` records that hash but does not check it on-chain |
| L-1 | Applies, but the app does not use `value_usd` for limits |
| L-2 | Part of MN-H1 |
| L-3, L-5 | Do not apply (no `ustry-oracle` or `ustry-nav` on mainnet) |
| L-4 | Applies: a broken RedStone blocks trading, not exits. Watch RedStone's instance TTL (about 21 days left at read time) |
| I-3 | Real on mainnet: the issuer has `auth_revocable` and `auth_clawback_enabled`, so it can freeze the series' or pool's USTRY |

### 8.5 Verdict for mainnet

**No contract bug lets anyone steal funds on mainnet.** Every path fits the mainnet budget on RedStone's real state, and today's live feed works with the series exactly as the tests expect.

**It is not ready to launch as is.** With no relayer, the YT side can silently pay nothing (MN-H1), and the app overstates what a claim pays (MN-M1). Neither needs a relayer key to fix. Both need a small keeper and a frontend change.

### 8.6 Guarded-launch checklist

**Before deploying**
- [ ] Keeper cron (any funded account): `sync()` every 12–24 h. `finalize()` as soon as `status().finalizable` after expiry. Alerts for `synced == false` for more than 24 h and for "not finalized 24 h after expiry" (MN-H1).
- [ ] Frontend: run `sync` before `claim_yield` when `!status.synced` (MN-M1). Clamp `max_asset_in` to the balance (MN-L3).
- [ ] `max_apr_bps` = 800 (MN-H1b), or ship the H-1 fix. Consider `max_age` 90,000 (MN-L1).
- [ ] Series and market admin on a multisig (M-3). Keep a fast path to `set_paused(true)` on the series (entry only) and `pause()` on the market (trades and adds; LP exits stay open).
- [ ] Rebuild the release WASMs and record their hashes. Re-run `fetch_redstone_fork.mjs` and the fork and budget suites on the day of the launch.

**Right after deploying**
- [ ] On-chain WASM hash of the series, the 3 claim tokens and the market equals the recorded build (M-3).
- [ ] `initialize` the market, then seed it in the very next transaction, then check that `reserves()` and `pt_price()` match the intended opening rate (M-1). If griefed, redeploy the market only.
- [ ] Treasury: a contract address, or an account with an authorized USTRY trustline (the script checks this).
- [ ] Cap stays at 1,000 USTRY. Seed depth is chosen knowing that about 1 YT face sells per 1 USTRY of pool USTRY (MN-L2).

**While live**
- [ ] Daily `probe_ustry_oracle.mjs`: RedStone hashes, owner, `decimals`, `base` and mapping unchanged; price age under 13 h; SEP-40 instance TTL.
- [ ] Solvency watch: `USTRY.balance(series) ≥ receipts + backing` and `market.custody_ok()`. Alert on any USTRY clawback or deauthorization involving the series or market.

### 8.7 Files added in this pass (tests only)

* `contracts/ustry-market/src/mainnet_audit_test.rs` is new. It holds the `RedStoneLike` feed and MN-1 to MN-6.
* `contracts/ustry-market/src/test.rs` gains three more lines at the end that include it.
* The fork fixture `contracts/ustry-series/fixtures/redstone-mainnet.txt` was swapped for a fresh capture during the run and **restored unchanged** afterwards. The fresh capture and the live probe JSON were kept outside the repository.

### 8.8 Must-do items: implemented (2026-11-22)

| Item | What changed | How it was verified |
|---|---|---|
| **Keeper (MN-H1)** | New `scripts/ustry_keeper.mjs`. Each run: `finalize()` when finalizable, else `sync()` when the series lags the feed. It then checks and alerts (exit 1) on: not finalized 24 h after expiry; not synced; stored NAV older than 30 h; feed older than `max_age`; series custody short; market `custody_ok` false; admin ≠ `--expect-admin`; RedStone SEP-40 code ≠ pinned hash; RedStone instance TTL under 7 days. It refuses to run with an admin key. New `.github/workflows/ustry-keeper.yml` runs it every 6 h (manual runs default to `--dry-run`). Setup: secret `USTRY_KEEPER_SECRET` (a fee-paying key, not an admin) and variable `USTRY_EXPECT_ADMIN` (the multisig) | `audit_mn7_…` runs the keeper's exact policy every 6 h over a 30-day term: YT is paid **in full** (14,510,728) with 60 transactions, **and also when the keeper dies 6 h after expiry** and finalization only comes 8 days later on the grace path. A live `--dry-run` against testnet series-2 and its market passed every check. A mainnet `--dry-run` correctly reports that no series is deployed yet |
| **Frontend claim (MN-M1)** | `frontend/src/lib/ustry.ts`: the snapshot carries `synced`; `writeUstry('claim_yield')` first submits the permissionless `sync()` when `status().synced` is false (new `syncIfBehind`). YT transfers do the same, so a sender does not hand unfolded yield to the recipient. The claim button says `Sync NAV & claim … (2 signatures)` when needed | `tsc -b` clean, eslint clean, `npm run test:ustry` and `test:ustry:market` pass. `audit_mn2_…` shows a claim after one `sync()` pays exactly what the app displays |
| **`max_asset_in` (MN-L3)** | `frontend/src/lib/ustry-market.ts`: the YT-buy simulation ceiling and the signed `max_asset_in` are clamped to the wallet's USTRY. If even the expected cost exceeds the balance, the app says so instead of signing. Error `#10` (SAC balance) has a clear message | Type check, lint, `test:ustry:market` ("every market error is mapped") |
| **Parameters (MN-H1b, MN-L1)** | `scripts/ustry_v2.mjs` mainnet profile: `max_apr_bps` 2000 → **800**, `max_age` 46,800 → **90,000** (25 h). RedStone's SEP-40 WASM hash is pinned (`oracleWasm`). The fork tests use the same profile | Fork tests pass on today's RedStone state. `audit_mn3`: 0.358% worst case at 800. `audit_mn4`: a print 1 h 05 min late now keeps entry open; only a whole missed heartbeat closes it, and exits stay open |
| **Multisig admin + code hashes (M-3)** | `deploy_ustry_v2.mjs` and `deploy_ustry_market.mjs`: on mainnet `--handoff-admin <G…>` is required (or `--single-key-admin` to accept the risk). The account must pass `multisigReport`: at least 2 active signers and no single key reaching the medium threshold. That is checked **before** anything is deployed. After verification the scripts `propose_admin(multisig)`. Every contract's on-chain WASM hash (series, 3 claim tokens, market, and on mainnet RedStone's) is checked against the local build or pin. New `scripts/ustry_admin_accept.mjs` builds the multisig's `accept_admin` transaction as unsigned XDR (valid 7 days), then submits the signed XDR and confirms the admin changed | `multisigReport` checked against 1-signer, 3-of-2, heavy-key and unusable configurations. `contractInfo` read RedStone's live hash (`5700be21…`, matches the pin) and testnet series-2's hash (`f6a1ef64…`, matches its deploy record). All scripts pass `node --check` |
| **Seed right after `initialize` (M-1)** | `deploy_ustry_market.mjs`: `--seed-split` / `--seed-side` (required on mainnet). The seed PT is split **before** `initialize`, so `add_liquidity` is the only transaction after it. The script first checks that the series is open, the cap has room and the seeder holds the USTRY. If the pool is not empty when it seeds, it stops ("do not publish; re-run with `--redeploy`") and keeps the split PT/YT for the fresh market. After seeding it checks the reserves and that PT opens at `(1+apy)^-years` (within 1e-4) | Syntax-checked. The guard logic matches `audit_h8b_…`. **Not yet executed end to end:** run it once on testnet before mainnet (below) |

**New finding while verifying:** RedStone's SEP-40 wrapper instance has only **7.5 days** of TTL left (live until ledger 65,731,865). The 21 days in §8.2 was the *feed* contract's TTL. RedStone normally extends it, and anyone can (ExtendFootprintTTL is permissionless). The keeper alerts below 7 days, so expect its first mainnet runs to raise this alarm until it is extended.

---

## 9. Contract fixes for mainnet (series 0.2.0, market 0.2.0)

### 9.1 Every finding and its status

| ID | Was | Status | Fix | Proof (test → result) |
|---|---|---|---|---|
| **H-1** | One print could spend a year's unused rate allowance: **13.15%** of PT principal moved to YT (1-year term), **1.32%** on the mainnet profile | **Fixed in code** | `ustry-series` fold: each rise is bounded **per step**, from the current mark over the time since the previous folded sample, *and* in total, linearly from the seed (the old bound). The tighter one wins | `audit_h2`: loss 13.15% → **0** (the attacked PT holder even ends 0.005% *ahead*, from print timing). `audit_mn3`: 1.322% / 0.358% → **0.0219% / 0.0059%** (2000 / 800 bps). New `a_single_print_cannot_spend_allowance_left_unused_while_nav_was_flat`: after 200 flat days, a +50% spike moves the mark **0.0002%** (the old bound allowed +55%). Existing `rate_bound_is_linear_from_the_seed…` and `high_water_cannot_rise_faster_than_max_apr` still pass |
| H-1 side effect | Entry blocked for months after a spike | **Fixed** (same change) | The mark barely moves, so honest NAV is back above it on the next print | `audit_h2`: `entry_open` true one print after the price returns |
| **M-1** | Anyone could make the first LP deposit at an extreme ratio and brick a new market for ever | **Fixed in code** | `ustry-market::add_liquidity`: opening an empty pool (or re-opening one with a zero reserve) also requires the **admin's** signature. Every later deposit is permissionless. `deploy_ustry_market.mjs` seeds with the admin key (`--seeder` removed) | `audit_h8b` with **real (non-mocked) auth**: a hostile first deposit is refused, and reserves stay (0, 0). After the admin seed, the pool trades, and a later LP with only its own signature deposits successfully |
| **M-2 / MN-H1** | No keeper meant YT could be paid **0** | **Fixed operationally** (a contract cannot recover prints RedStone has deleted) | `ustry_keeper.mjs` + `ustry-keeper.yml` every 6 h (§8.8) | `audit_mn7`: YT paid in full with 60 txs per 30 days, **and also when the keeper dies 6 h after expiry** |
| **M-3** | `bind_tokens` trusts what a token reports about itself | **Mitigated** (it remains an admin-trust property, made verifiable) | (1) Deploy scripts check every contract's **on-chain code hash** against the local build before handing over. (2) The admin moves to a **verified multisig**. (3) **New:** the keeper checks every 6 h that the series, all three claim tokens and the market still run the code in their deploy record, that the bound tokens are the recorded ones, and that **no upgrade is scheduled**. That alert lands inside the ≥24 h timelock | Live: the keeper verified testnet series-2, its 3 tokens and its market against their records (all match), and found no pending upgrades. `audit_h1` still documents that a hostile *admin* could bind a backdoored token. A contract-level hash pin would also be chosen by that same admin, so it would add no protection, only a constructor change |
| **L-1** | `value_usd` reported a spiked print raw (2.25×) | **Fixed in code** | Values at `min(last price, high-water)`: never above the rate-bounded mark, and the lower feed price in a drawdown | New `value_usd_is_capped_at_the_high_water_mark`. `audit_h2`: 25172403 → **11187743** (honest 11187734) |
| L-2 | Window flush at finalize | **Fixed operationally** (keeper) | as M-2 | `audit_h4` (re-pointed to a rise inside the step allowance) still shows why the keeper matters |
| L-3, L-5 | v1 oracle fills up; wide `ustry-nav` move bound | **Not on mainnet** | Neither contract is deployed there | — |
| L-4 | A budget-burning feed blocks trading (not exits) | **Accepted** | The feed is RedStone. The keeper alerts on feed failure, RedStone code change and TTL | — |
| MN-M1 | The app overstated claimable yield | **Fixed** (frontend) | `sync` before `claim_yield` and before YT transfers | §8.8 |
| MN-L1 | 1 h of heartbeat slack | **Fixed** (params) | `max_age` 25 h | `audit_mn4`: a print 1 h 05 min late keeps entry open |
| MN-L2 | Pool depth bounds YT buys before the cap | **Sizing** | Seed size chosen with it in mind; the app maps #80 | `audit_mn6` |
| MN-L3 | `max_asset_in` above the balance gave a cryptic #10 | **Fixed** (frontend) | Clamp + message | §8.8 |
| **I-7** | No events for pause/cap changes | **Fixed in code** | `PausedSet` and `CapSet` events on the series | New `pause_and_cap_changes_emit_events` |
| I-1, I-2, I-4, I-5, I-6, I-8, I-9 | Informational | Unchanged | Self-inflicted dust, SEP-41 behaviour, cosmetic error codes. None is a risk to others' funds | — |

### 9.2 The one trade-off the H-1 fix introduces

An **honest** NAV rise larger than `max_apr × (time since the last print)` is now clamped, then caught up on later prints at up to `max_apr − real growth` per year. YT is paid **late, not less**. Proven by `an_honest_jump_above_the_step_allowance_is_deferred_not_lost`: a +0.1% jump at 800 bps is caught up after 9 prints, and the yield is paid to the stroop.

The exception is a large jump **just before expiry**. A rise that has not been caught up by expiry is lost to YT.

On real data this does not arise. USTRY's live RedStone prints rise about **0.0051% per 12 h** (2026-11-21 read), against a step allowance of **0.011%** at 800 bps, so roughly 2× headroom. If Etherfuse's NAV ever starts moving in larger steps, raise `max_apr_bps` (2000 gives 0.027% per 12 h). The per-step bound keeps single-print risk small at any setting; only a *sustained* compromise over the whole term reaches `max_apr × term`.

### 9.3 Full verification after the fixes

| Suite | Result |
|---|---|
| `spield-ustry-market` (unit, audit H1–H9, mainnet MN-1–MN-7) | **56 passed** |
| `spield-ustry-series` (unit + 4 new fix tests) | **32 passed** |
| `spield-ustry-nav` / `spield-ustry-oracle` / `spield-rwa-token` | 7 / 2 / 0 passed |
| RedStone mainnet fork (launch profile: 800 bps, 25 h) | **3 passed** |
| Compiled-WASM budget, incl. the RedStone fork | **2 passed**. Peak is still `buy_yt` at 47.2% memory and 12.7% CPU. The extra bound costs about 0.3M instructions per fold |
| `spield-rwa` (unrelated crate, regression check) | 33 passed |
| Frontend `tsc -b`, eslint, `test:ustry`, `test:ustry:market` | all pass (no frontend changes in this pass) |
| Keeper `--dry-run`, live testnet | ok, including the new code-hash and pending-upgrade checks |

Release WASM to deploy (sha256): series `c86b85b6b3a9057ef6f3803500c71b13a9ed32a175e8e54784f612da1c4f6bb3`, market `c51024d36eff5c9fbf4cc9fd86bcc6fa013b133d520ad79d5a0fa7cc8c2cbbff`, claim token `f38174a0f385a777686f9310f1d84c4208c66ffe665a077a40589216c7d54be6`. Rebuild on the launch machine and confirm the same hashes: the deploy scripts compare the chain against whatever is built locally.

The testnet series-2 and its market run the **old** 0.1.0 code. They keep working with the app, but they do not have these fixes. The launch rehearsal below deploys 0.2.0.

**Before mainnet, run once on testnet** (spends testnet XLM and sandbox USTRY only):
```bash
node deploy_ustry_v2.mjs testnet --admin <key> --publisher <key> --label launch-rehearsal --handoff-admin <testnet multisig G…>
node deploy_ustry_market.mjs testnet --admin <key> --treasury <C…|G…> --series-label launch-rehearsal --seed-split 50 --seed-side 50 --handoff-admin <same G…>
node ustry_admin_accept.mjs testnet --contract <series C…> --admin <G…> --out accept.xdr   # sign, then --submit
node ustry_keeper.mjs testnet --dry-run --expect-admin <G…>
```

---

## 10. Merged with `main` at `9a8387f9` (2026-11-22)

`main` gained the market fixes in `research/ustry/ustry-fixes-2026-11-17.md`. They merged into this work without textual conflicts. How the two combine:

| Topic | `main` | This work | Combined |
|---|---|---|---|
| Hostile first LP (M-1) | First deposit must keep PT within 1%–99% of pool value (still anyone may deposit) | First deposit needs the admin's signature | **Both kept**: the admin opens the pool, and the band protects even the admin's seed from a bad ratio |
| Pool drifting out of the curve's band | Trades may not leave the pool outside 1%–99% PT | — | Kept. `audit_mn6` still stops on `InsufficientLiquidity` at launch size |
| Admin fee changes | Timelocked: `schedule_fee_params` / `apply_fee_params` (the instant setters are removed) | — | Kept. The audit access test now covers the new calls, and the **keeper alerts on a scheduled fee change** like a pending upgrade |
| Stranded tokens (I-2) | `skim` sends the admin only what the pool holds above its records | — | Kept: I-2 is resolved |
| Token error codes in the app | `TOKEN_ERRORS`, used only for trade/LP calls | I had added `10` to `MARKET_ERRORS` | **Main's version kept**; mine was removed, because it would also have mislabelled an admin call's `TimelockOutOfBounds` (#10) |

Re-verified on the merged tree: market **65**, series 32, nav 7, oracle 2, fork 3, WASM budget 2, `spield-rwa` 33. Frontend: `tsc -b`, eslint, `test:ustry`, `test:ustry:market` all pass. Keeper dry-run passes on live testnet.

**Follow-up:** `scripts/ustry_sdk_fixture.mjs` (from `main`) seeds its market from a non-admin trader key. It runs today because it deploys the binaries fetched from live testnet Series 2 (the old 0.1.0 code). Once that market is upgraded to 0.2.0, the fixture must seed with the admin key (`alice425`) instead.
