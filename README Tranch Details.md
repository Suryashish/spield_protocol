# Spield: Answers to the SOW 1 and SOW 2 Review

**Date:** 11 December 2026
**Covers:** all 17 points raised in the review (SOW 1 items #1 to #7, SOW 2 items #8 to #17).

The SOW 2 Proof Doc was submitted earlier and has not been changed. Everything done since then (fixes, new transaction links, reasons) is reported in this file.

---

## The short version

- **9 points are now done.** We fixed or added them after the review: #2, #3, #4, #7, #10, #13, #14, #15, #16.
- **4 points were already proved** in the SOW 2 Proof Doc: #6, #11, #12, #17.
- **3 points are design decisions.** We are not building them, and section 3 says why: #1, #5, #9.
- **1 point has a fixed date.** #8 cannot happen before the series mature on 27 Dec 2026.

**Nothing is left to build.** The only open step is #8: on or after 27 Dec 2026 the team redeems the matured positions and adds the links here.

| # | Reviewer point | Status | Details |
|---|---|---|---|
| 1 | Per-address deposit limit | Decision: global cap only | [3.1](#31-a-global-deposit-cap-not-a-per-address-cap-1) |
| 2 | Fuzz tests for the AMM | Done | [1.1](#11-fuzz-tests-for-the-blend-market-2) |
| 3 | Series 1 market had 0 reserves | Done: it was seeded on launch day | [1.2](#12-series-1-market-seeding-3) |
| 4 | Restoring expired contract data | Done, live | [1.3](#13-restoring-expired-contract-data-4) |
| 5 | Tron route | Decision: not supported | [3.2](#32-circle-cctp-so-no-tron-5) |
| 6 | Mainnet bridge-in ending in a deposit | Proved in SOW 2 doc | [2.1](#21-bridge-and-deposit-on-mainnet-6-and-11) |
| 7 | Runnable SDK examples | Done | [1.4](#14-sdk-examples-and-the-sdk-series-list-7-and-15) |
| 8 | Short series matured and redeemed | Earlier series done; live ones mature 27 Dec | [4](#4-scheduled-the-27-december-maturity-8) |
| 9 | Real-user trials | Decision: team-funded, as the SOW said | [3.3](#33-team-funded-trial-wallets-9) |
| 10 | Fixed rate in the series picker | Done, live | [1.5](#15-fixed-rate-in-the-series-picker-10) |
| 11 | Bridge and deposit in one journey | Proved in SOW 2 doc | [2.1](#21-bridge-and-deposit-on-mainnet-6-and-11) |
| 12 | Buy PT and YT with SR on mainnet | Proved in SOW 2 doc | [2.2](#22-buying-with-sr-on-mainnet-12) |
| 13 | Sell PT and YT for SR and USDC on mainnet | Done (all 4 routes) | [1.6](#16-all-four-sell-routes-on-mainnet-13) |
| 14 | "Minimum received" before signing a sale | Done, live | [1.7](#17-minimum-received-on-every-sell-screen-14) |
| 15 | SDK lists only matured series | Done | [1.4](#14-sdk-examples-and-the-sdk-series-list-7-and-15) |
| 16 | USTRY testnet deposit, split and receipt | Done | [1.8](#18-ustry-testnet-lifecycle-16) |
| 17 | Recordings | Proved in SOW 2 doc | [2.3](#23-recordings-17) |

**Where the code is:** app and contracts are in [`spield_protocol`](https://github.com/Suryashish/spield_protocol). All the app fixes are in merge commit [`c2c46244`](https://github.com/Suryashish/spield_protocol/commit/c2c46244), live on [app.spield.live](https://app.spield.live) since 11 Dec 2026. The SDK is in [`spield_sdk`](https://github.com/Suryashish/spield_sdk) and on npm as [`@spield/sdk@0.6.3`](https://www.npmjs.com/package/@spield/sdk).

---

## 1. Done since the review

### 1.1 Fuzz tests for the Blend market (#2)

**What was asked:** property and fuzz tests for the AMM. The SOW 2 doc's fuzz tests (72 attack tests, about 114,000 random steps in [`review_e_test.rs`](https://github.com/Suryashish/spield_protocol/blob/main/contract/spield/contracts/ustry-market/src/review_e_test.rs)) covered only the USTRY market. The Blend market, `srmarket`, had none of its own.

**Why USTRY came first:** the USTRY market was brand-new code holding a new asset, so it carried the most new risk.

**What we added:** [`fuzz_test.rs`](https://github.com/Suryashish/spield_protocol/blob/main/contract/spield/contracts/srmarket/src/fuzz_test.rs), 14 fuzz tests for `srmarket`. They are test-only, so the deployed contract did not change.
- **13 tests on the pricing math:** random pools, settings and trades, including the real mainnet pool size and fees. They check that:
  - the math never crashes;
  - prices move the right way;
  - a trader never gets a better price than the current one;
  - fees are exact;
  - prices reach par at maturity;
  - no sequence of trades makes money.
- **1 test on the whole system:** 100 random pools on the real Blend contract code, each put through 120 random actions (trades, adding and removing liquidity, pausing, time jumps). After every step the books must balance exactly, and at the end every liquidity provider must be able to exit.

**Results:**
- **About 2.6 million checks, all passing.** That is the full-depth run; the everyday run takes about 2 minutes.
- **The tests catch real bugs.** We planted 11 small bugs one at a time (for example, paying a seller 0.1% too much, or skipping the treasury's cut). The tests caught all 11.

**What the tests found.** None of these is a way to take money:
1. **Very large trades.** On a trade of 10% or more of a lopsided pool, the price can be off by up to about 8.5% in the trader's favour. Mainnet trades are under 1% of the pool, where the error is about 0.0001%. With a fee, none of 15,199 attack sequences made a profit.
2. **Zero fee.** If the fee were set to exactly zero, rounding could give a trader 0.0000001 USDC per trade. That is far below the network fee, and every live market has a fee.
3. **Quotes after a quiet period.** A quote can differ slightly from what the trade pays. The user's slippage limit still holds, and the app now shows it as "Minimum received" (#14).
4. **Displayed rate in a tiny pool.** Adding liquidity can move the displayed rate a little. This is cosmetic: the stored rate is exact.

**Team decision:** we accept these as tuning notes, not vulnerabilities, and will not redeploy the contracts for them.
- **Why:** fixing them means deploying new market contracts and moving users across. For changes that close no security hole, that adds more cost and risk than it removes.
- **Later:** if a future series ships new market code, both tuning changes go in then and this suite is re-run against it.

### 1.2 Series 1 market seeding (#3)

**What was asked:** the Series 1 market showed reserves of `[0, 0]`.

**What happened:** `[0, 0]` was a snapshot taken at deploy time. The team seeded the market about 3 hours after launch.
- **Seeding:** 1 PT + 0.875 SR on 1 Sep 2026, 02:54 UTC, tx [`36bc61cc…`](https://stellar.expert/explorer/public/tx/36bc61cc50b2cfe033903e16e881cf49710c73e60f16b03e6caf2878fc22c41d).
- **First trade:** a YT buy 10 minutes later, tx [`19879c8e…`](https://stellar.expert/explorer/public/tx/19879c8ebf406953a8d0bf59f2c9bbf3083bd0f78d7af5f1f273d974321d29c9).
- **Liquidity withdrawn:** after maturity, on 11 Oct 2026, tx [`2a1df00b…`](https://stellar.expert/explorer/public/tx/2a1df00b75e50c0f8f68bb206484f4f501f87ada25b358b9b56dcb0def156996).

The seed was small because Series 1 ran under a 50 USDC cap and only had to prove the market works. [`MAINNETCONTRACTADDRESSES.md`](https://github.com/Suryashish/spield_protocol/blob/main/contract/spield/MAINNETCONTRACTADDRESSES.md) now records the seeding tx. Every live market (Blend S3 and S4, USTRY S1 and S2) is seeded.

### 1.3 Restoring expired contract data (#4)

**What was asked:** Stellar archives contract data that nobody renews. A transaction that touches archived data cannot run until that data is restored, and the app had no code for that.

**What we found:** the network now runs protocol 30.
- **Since protocol 23, restore is automatic.** A normal transaction restores archived data by itself, inside the user's one transaction.
- **The gap was the user's view.** The app already worked, but it never told the user why the fee was higher. That fee can be several XLM: it was 4.07 XLM in our testnet run.
- **Older RPC software** still asks for a separate "restore first" step, and the app had nothing for that.

**What we built:** one helper, [`restore.ts`](https://github.com/Suryashish/spield_protocol/blob/main/frontend/src/lib/restore.ts), used by every Stellar transaction in the app. That covers all 63 contract calls and the bridge's Stellar receive step ([`cctp.ts`](https://github.com/Suryashish/spield_protocol/blob/main/frontend/src/lib/cctp.ts)). The bridge is built into app.spield.live, so it is covered too.
- **Automatic restore:** the app tells the user that the transaction also restores data, and why the fee is higher.
- **Restore first (older RPC):** the app asks the wallet to sign the restore, waits for it, then rebuilds and re-checks the original transaction. It never loops, and it refuses a wallet that alters the restore.

**Tested:**
- 13 offline checks cover every path, including wallet rejection, timeout, on-chain failure and a tampered signature.
- 2 real testnet runs on old archived Spield contracts:
  - **automatic:** one call restored 2 entries, tx [`18328c56…`](https://stellar.expert/explorer/testnet/tx/18328c563715237e55ebb574dbbc91e932c27bfe5477b1bad27f46694652082e);
  - **restore first:** restore [`5cbbd0be…`](https://stellar.expert/explorer/testnet/tx/5cbbd0be1a6bd073bec0d31bc48242e24986022c460ea3f10414de4f80c396ea), then the call [`c874ba53…`](https://stellar.expert/explorer/testnet/tx/c874ba537fc869d85331353affede53a9d6c427b9a21a91000255e00ebb643e8).

**Two smaller notes:**
- **Wait fix:** two-step flows always waited the full 6 seconds before the second transaction. They now continue as soon as the first one lands.
- **Old prototype:** the repo's `cctp-bridge` folder is an early bridge prototype from August 2026. It is not deployed and is not part of the product. It got the same change anyway.

### 1.4 SDK examples and the SDK series list (#7 and #15)

**What was asked:**
- **#7:** the SDK examples were not in the npm package, and the GitHub repo was private.
- **#15:** the SDK's built-in series list held only matured series.

**What we did:**
- **Repo public (10 Dec 2026):** [github.com/Suryashish/spield_sdk](https://github.com/Suryashish/spield_sdk) is public, with 7 runnable [examples](https://github.com/Suryashish/spield_sdk/tree/main/examples).
- **SDK 0.6.3 (11 Dec 2026)**, commit [`125f5df`](https://github.com/Suryashish/spield_sdk/commit/125f5df), published to npm as [`@spield/sdk@0.6.3`](https://www.npmjs.com/package/@spield/sdk):
  - **Examples in the package:** six examples now ship inside it, under `node_modules/@spield/sdk/examples/`. The seventh, `sdk-test-app`, is a browser app with 85 MB of its own dependencies, so it stays on GitHub.
  - **Built-in list complete:** it now has all six mainnet series (Blend S1 to S4, USTRY S1 and S2). It matches the hosted list exactly, and a unit test fails if the two ever differ.
  - **Checks:** 397 unit tests, 5 integration tests and 33 read-only mainnet checks all pass.

**How apps see new series:**
- **The hosted list is the main path.** The SDK loads a signed list from [www.spield.live/sdk/mainnet-series.json](https://www.spield.live/sdk/mainnet-series.json) (`client.loadSeries()`), checks the signature, and adds any new series.
- **Why:** a series lasts weeks. If every new series needed an npm release, apps that do not upgrade would never see it.
- **The built-in list is the fallback.** We still update it at each release.

### 1.5 Fixed rate in the series picker (#10)

**What was asked:** the SOW 2 doc said the series picker shows each series' fixed rate. It did not. This was a real gap, not a design choice.

**What we built:** each live series in the picker now shows its fixed rate. Example: `Series 4 · 3.00% fixed · Jan 29, 2027`.
- **Where the rate comes from:** it is read live from each market on chain and refreshed every minute, not copied from a config file.
- **Ended series** show "Ended" instead of a rate.
- **Checked against direct chain reads:** Blend S4 3.00%, Blend S3 3.00%, USTRY S2 3.46%, USTRY S1 3.50%.
- **Code:** [`useSeriesFixedRates.ts`](https://github.com/Suryashish/spield_protocol/blob/main/frontend/src/hooks/useSeriesFixedRates.ts) and [`SourceSeriesControl.tsx`](https://github.com/Suryashish/spield_protocol/blob/main/frontend/src/components/dashboard/layout/SourceSeriesControl.tsx).

Live on app.spield.live since 11 Dec 2026, and checked there.

### 1.6 All four sell routes on mainnet (#13)

**What was asked:** selling PT and YT for SR and for USDC on mainnet.

**Already in the SOW 2 doc:** the SOW asked for "PT or YT sold for SR". The doc covers that and more:

| Route | Mainnet tx |
|---|---|
| PT sold for SR | [`b1f8fa6c…`](https://stellar.expert/explorer/public/tx/b1f8fa6c153a87969949f6010e82928123183fd91e4688f17f988b036bb02b36) |
| YT sold for SR | [`9ff32ccf…`](https://stellar.expert/explorer/public/tx/9ff32ccf0771c2cb6d87665ed5ff3e7196deae4d926c90ebab83bee85a022ac6) |
| PT sold for USDC | [`19ec7391…`](https://stellar.expert/explorer/public/tx/19ec7391fac58458eed8247ae5251e2ad55f99f8daa1d96d375ecece1526a2c5) |

**Added 11 Dec 2026: YT sold for USDC**, the one route the doc did not link. We ran it through the app's own code (the same code as the "Sell YT" tab paid in USDC). It takes two transactions:
1. **Sell 0.0001 Series 4 YT for SR:** tx [`394e81b7…`](https://stellar.expert/explorer/public/tx/394e81b724d9da5d93913d4fd222c76ad33034bb2ac474ca43a9777cc9c2f8b1). It received 2 stroops of SR. The minimum the transaction allowed was also 2, the same as the "Minimum received" the app showed.
2. **Turn the SR back into USDC through Blend:** tx [`0d2e4f1d…`](https://stellar.expert/explorer/public/tx/0d2e4f1d0d458f532121363776f442489b69a0d75c4c846dc6f69114d5aec042). It received 2 stroops of USDC.

**About the amount:**
- **It is dust on purpose.** The team chose the smallest amount the pool accepts. Sales below about 0.00007 YT are too small to price, so 0.0001 YT is the smallest round amount that clears that limit.
- **The route is the same at any size:** the same two contract calls and the same slippage protection.
- **Cost:** about 0.086 XLM in fees in total.

### 1.7 "Minimum received" on every sell screen (#14)

**What was asked:** the SOW 2 doc said every sale shows a minimum before signing. The sell screens did not show one. Trades were still protected on chain; the number just was not shown. This was a real gap.

**What we built:** every Stellar sell screen now shows a **Minimum received** line under "You receive", before the user signs.
- **What the number is:** the least the sale can pay, meaning the quote less the user's slippage setting.
- **Where:** ten tabs in all. On Blend, sell PT and sell YT, paid in USDC or SR. On USTRY, sell PT and sell YT, paid in USTRY, USDC or sUSTRY.
- **It matches the signed transaction:**
  - The screen and the transaction take the minimum from the same function.
  - The transaction is never signed with a lower minimum than the one shown.
  - If the price moves past the slippage setting after the user looks, nothing is signed and the user is asked to review the new number.
- **Two-step sales say so.** Some sales take two signatures, for example YT to USDC. For these, the line explains that the minimum applies to the first step and that the second step uses the same slippage setting.
- **Bug fixed on the way:** Blend YT to USDC used a fixed 1% limit and ignored the user's setting. It now follows the setting like every other sale.

**Proof:**
- **Test script:** [`test-sell-minimum.mjs`](https://github.com/Suryashish/spield_protocol/blob/main/frontend/scripts/test-sell-minimum.mjs) runs 18 checks, all passing.
  - It simulates sales against mainnet Series 4 with a test wallet that refuses to sign, so nothing is sent.
  - On all four Blend routes, the minimum in the transaction equals the minimum on screen. Example: shown 0.0990474 USDC, signed 0.0990474 USDC.
- **Browser check:** all ten tabs show the line. At 1% slippage the minimum is exactly 1% below "You receive"; switching to 3% moves it to 3% below.
- **On the live site:** selling 0.1 PT shows "You receive 0.099549 USDC, Minimum received 0.098554 USDC".

**Not covered:** sales paid out on another chain through Circle. That flow has its own review screen, which shows the exact amount before the user confirms.

### 1.8 USTRY testnet lifecycle (#16)

**What was asked:** testnet transactions for deposit, split and receipt.

**Already in the SOW 2 doc:** on the 18-minute testnet series `CA3S77HR…`, links for Deposit, Split, Buy PT, Finalize, Redeem PT and Claim YT. In this contract, Deposit is the call that creates the receipt, so receipt creation is already covered.

**Added here: the receipt withdrawal**, the one link the doc left out.
- **Tx:** `withdraw_receipts` [`4230c6a9…`](https://stellar.expert/explorer/testnet/tx/4230c6a92a8eb88a4847f7a11997f593c2612631b70ee299a625f22007f13ca1), testnet, 27 Oct 2026, ledger 5417424.
- **Checked:** it succeeded.
- **Source:** [`app-final-adversarial-execution.json`](https://github.com/Suryashish/spield_protocol/blob/main/contract/spield/research/ustry/app-final-adversarial-execution.json).

With this, deposit, split and receipt are all covered.

---

## 2. Already proved in the SOW 2 Proof Doc

[SOW 2 Proof Doc](https://docs.google.com/document/d/1uLNnNT3J19JWZtD0ueg22AfbEQKGISc64Ug1lVG2yXY/edit)

### 2.1 Bridge and deposit on mainnet (#6 and #11)

One journey from Base to a Spield position on Stellar:

| Step | Tx |
|---|---|
| Burn USDC on Base (Circle CCTP) | `0xc236053579119434d95ddc045632ed9297f8ac759a97f50e05702ea5978acfdf` |
| Mint USDC on Stellar | [`2eee70ed…`](https://stellar.expert/explorer/public/tx/2eee70edebf9799d63484b3e4c2507645fb1e3bfd6e7f1542dbe94f7178a30bf) |
| Swap USDC to USTRY | [`c8808139…`](https://stellar.expert/explorer/public/tx/c88081391ce7526186468db84bf162545eab1642c9d18deb406da0f66c4fc62e) |
| Buy PT on USTRY Series 2 | [`aa391b1c…`](https://stellar.expert/explorer/public/tx/aa391b1cc605053ac55abcb66551367d6836fec3148f004176d64297e54a8e39) |

Recording: [bridge journey video](https://drive.google.com/file/d/1xPGawLYByJo5IeWZrE62BJDo220a98_Q/view?usp=sharing).

### 2.2 Buying with SR on mainnet (#12)

- **PT bought with SR:** [`466a18d3…`](https://stellar.expert/explorer/public/tx/466a18d3131ec9bc0308af28153f580f1d61f74f7f2af3dcfb0d57ce3863105f)
- **YT bought with SR:** [`0b09bd75…`](https://stellar.expert/explorer/public/tx/0b09bd75049d0ef7fdb71ef5cc78f2f9a3f6f63644af7a6e7b668397c55d0492)

### 2.3 Recordings (#17)

**The three recordings that were asked for:**
- [Bridge journey](https://drive.google.com/file/d/1xPGawLYByJo5IeWZrE62BJDo220a98_Q/view?usp=sharing)
- [Treasury flow with a real wallet](https://drive.google.com/file/d/1-sUE713AEJ3xXveRIzQYivHNDlnMKPJe/view?usp=sharing)
- [SDK reading live mainnet data](https://drive.google.com/file/d/1mKiqqOctsSYA4iFHVUZObwLbXpmQcKII/view?usp=sharing)

**Also in the doc:**
- [Main demo](https://drive.google.com/file/d/1wenyfaoDCreNHmkLTq9tW5CXOyNu8TFb/view?usp=sharing)
- [Mainnet app tour](https://drive.google.com/file/d/1cOpiaX3KEZxnjc6UHL1wea_QktUArOr5/view?usp=sharing)
- [Full evidence folder](https://drive.google.com/drive/folders/1MSEZY-ijOPqfwDuTA7FANzzcdqGFMvXD?usp=sharing)

---

## 3. Our decisions, and why

These were choices, not missed items.

### 3.1 A global deposit cap, not a per-address cap (#1)

**Decision:** each series has one cap on total deposits, and no per-address limit.

**Why:**
1. **The cap is a safety limit.** Its job is to limit how much money is at risk until the professional audit. A global cap does exactly that, whoever deposits.
2. **A per-address cap adds no safety.** Anyone can open as many Stellar addresses as they like, so a per-address limit is a fairness rule, not a security control.
3. **The caps are already small.** Blend Series 3 is capped at 50 USDC. USTRY Series 1 is capped at 10 USTRY and Series 2 at 50 USTRY. At these sizes a per-address limit changes nothing.
4. **We had already planned it for later.** Our Instaward 1 report said per-address limits come when the cap is raised after the audit.
5. **Adding it now is costly.** It means new contract code on mainnet (about 215 XLM). Live series can only change through the 2-of-3 multisig and a 24-hour timelock.

**Next:** per-address limits arrive with the first cap increase after the audit, in a new series.

### 3.2 Circle CCTP, so no Tron (#5)

**Decision:** after Allbridge shut down during integration, we moved the on-ramp to Circle CCTP V2.

**Why:**
- **Native USDC, no middleman.** CCTP is Circle's own burn-and-mint, so the user gets native USDC on Stellar, not a wrapped token, and no third-party bridge pool sits in the middle.
- **Wide coverage.** It covers 6 EVM chains and Solana.

**The cost:** CCTP has no Tron route. Supporting Tron would mean bringing back a third-party bridge, which is the risk we moved away from. The team has decided to leave Tron out.

### 3.3 Team-funded trial wallets (#9)

**Decision:** the team funded every trial wallet.

**Why:**
- **The SOW said so in advance:** *"funds supporting the user trials all come from the team's own money"*. The SOW 2 doc says the same.
- **The grant covers development**, not user acquisition, so organic self-funded users were never a deliverable.

**Who used it:**
- **Real people, team money.** Friends and other people outside the core team used the app on mainnet with funds the team gave them: 11 Blend Series 3 deposits and 10 USTRY Series 2 PT round trips.
- **No self-funded users yet.** No one has used the app with only their own money.
- **The chain shows the same pattern.** The trial wallets we checked were created by the team's wallet with 3 XLM and 10 USDC each, deposited, then returned the USDC.

**Public posts by people who used it:**
- https://x.com/0xrupamp53/status/2127422028051619929
- https://x.com/KaushikSam58090/status/2127418926372130832
- https://x.com/souvik_zip/status/2127397879530832284
- https://x.com/pd_0406official/status/2127389453539037426
- https://x.com/SayandeepPal06/status/2127354483000877166 (team member)
- https://x.com/Suryashish_/status/2127335826015277458 (team member)
- https://x.com/CancelSamya/status/2127326132542599251
- https://x.com/Partha_zzz_/status/2126977547208646713

**Next:** users investing their own money come after the audit, when the caps can rise.

---

## 4. Scheduled: the 27 December maturity (#8)

**What was asked:** short series matured and redeemed by users.

**Already done for earlier series.** The SOW 2 doc links matured and redeemed:
- Blend Series 1;
- the 15-day Blend Series 2 (redeemed 10.0054 USDC);
- a 5-minute mainnet test series (`CBLNKYKR…`).

One Series 2 receipt holder has not redeemed yet.

**Why the live series mature on 27 Dec:**
- **The dates.** Blend Series 3 and USTRY Series 1 were given 30-day terms, so they mature on 27 Dec 2026. USTRY Series 2 has 60 days and matures on 26 Jan 2027.
- **Why 30 days.** The Blend contract code on mainnet runs short of storage life around 9 Jan 2027. A 30-day term lets users exit before then, so no user ever pays a storage renewal.
- **It cannot be earlier.** A series' maturity date is fixed for good when the series is created.

**Plan:** on or after 27 Dec 2026, the team will:
1. redeem PT and claim YT on Blend Series 3 and USTRY Series 1;
2. add the transaction links to this file.

Only these direct redemptions count for this point. Other 27 Dec positions are rolled or claimed through the new rollover router, and those router transactions are SOW 3 evidence, not SOW 2.

This will also be the first matured USTRY series on mainnet.
