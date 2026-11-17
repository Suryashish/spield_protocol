# USTRY market fixes — 17 November 2026

These fixes cover the USTRY PT/YT market contract and its trade panel. They are fixed and tested in the code, but the market deployed on testnet still runs the old version.

**1. The pool could stop trading forever.** The pricing curve refuses to work once PT falls below 0.5% of the pool, and it gives no exception to trades that would move the pool back. An ordinary trader could reach that edge with about four of the largest buys the pool allows. One day of NAV growth then tipped it below, and after that every trade and quote failed for good; only LP withdrawals still worked. Now no trade can leave the pool below 1% or above 99% PT, though trades that move it back towards balance are always allowed. A test repeats the attack with both curve settings: it stops at 1% instead of 0.5%, and after 81 days of NAV growth the pool still trades. With the fix switched off, the same test reaches 0.5% and fails.

**2. A bad first deposit could break the pool.** After the admin initializes the market, anyone can make the first deposit, and it had no ratio check. A first deposit at 0.2% PT broke all trading, and the 1,000 permanently locked shares kept that bad ratio even after reseeding. Now the first deposit must keep PT between 1% and 99% of the pool's value: 0.2% and 0.9% are refused, while 1.5% is accepted and trades.

**3. Slippage didn't protect the price the user reviewed.** Buying PT, selling PT, selling YT, and buying YT with USDC all took their price limit from a fresh quote at click time, so a price move after review went through. Now each trade is held to the reviewed quote less the user's slippage, and if the price has moved further, nothing is signed.

**4. Change from a YT buy came back as USTRY.** When buying YT with sUSTRY or USDC, the unused slippage allowance (about 1% by default) came back as USTRY. Now it is returned in the asset the user paid with: deposited back as sUSTRY, or swapped back to USDC. If that isn't possible at the moment, the user is told it stays as USTRY.

**5. Errors could show the wrong reason.** Four series error codes share their numbers with USTRY token errors, so a failure could show a misleading reason; the trade itself still failed safely. Now those four reasons are shown only if the series confirms them. The token errors users actually hit (not enough balance, frozen funds, no trustline) now get a clear message in the app instead of a vague one.

**6. The admin could change fees instantly.** A fee could jump to 5% a year, with half going to the treasury, in a single transaction. Now fee changes wait at least 24 hours. Pausing stays instant because it is a safety switch. Changing the treasury address stays instant too: it decides only where the protocol's own fee cut goes and moves no user or LP funds.

**7. Returned tokens got stuck in the pool.** If the issuer clawed USTRY back and later returned all of it, the part matching the loss of LPs who had already left stayed stuck forever. Now the admin can send out only what the pool holds above its records, never LP funds, and use it to repay those LPs.

**Next step:** upgrade the testnet market. The upgrade becomes active after a 24-hour delay.
