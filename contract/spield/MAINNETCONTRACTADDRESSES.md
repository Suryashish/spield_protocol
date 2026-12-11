# Spield: Mainnet Contract Addresses

**The canonical record of what Spield has on Stellar mainnet (Public network).** Last updated
2026-12-01.

| | Series | Deployed | Matures (UTC) | Status |
|---|---|---|---|---|
| [**§1**](#1-live-series) | **Blend USDC Series 4** (60 days) | 2026-11-30 | 2027-01-29 18:20 | 🟢 **Live** |
| [**§1**](#1-live-series) | **Blend USDC Series 3** (30 days) | 2026-11-27 | 2026-12-27 17:41 | 🟢 **Live** |
| [**§1**](#1-live-series) | **USTRY Series 1** (30 days) | 2026-11-27 | 2026-12-27 17:49 | 🟢 **Live** |
| [**§1**](#1-live-series) | **USTRY Series 2** (60 days) | 2026-11-27 | 2027-01-26 17:51 | 🟢 **Live** |
| [§2](#2-blend-series-2-matured) | Blend USDC Series 2 (15 days) | 2026-10-11 | 2026-10-26 23:12 | ⚪ Matured: exits only |
| [§3](#3-v2-blend-series-1-matured) | Blend USDC Series 1 (30 days) | 2026-09-01 | 2026-09-30 23:09 | ⚪ Matured: exits only |
| [§4](#4-v1--the-original-wrapper-stack-retired) | v1 wrapper stack | 2026-06-08 | n/a | ⚪ Retired, never seeded |

> Network passphrase: `Public Global Stellar Network ; September 2015`
> Explorer base: `https://stellar.expert/explorer/public`
>
> The same addresses are in `frontend/src/lib/series.ts` (Blend) and
> `frontend/src/lib/ustry-{v2,market}-mainnet-series-{1,2}.json` (USTRY), in the SDK's
> `MAINNET_SERIES`, and in the signed list at `https://www.spield.live/sdk/mainnet-series.json`.

---

# 1. Live series

Blend Series 3 and both USTRY series launched on 2026-11-27; Blend Series 4 launched on 2026-11-30.

Every contract below answers `admin()` with the 2-of-3 multisig
`GDJ66WMVVH6MWBL4KORY2HOXWLY4UGFCMP64RC474LUJPQCPQUC4RUFL`, with no handover pending (read back
2026-11-28 for the first three series and 2026-12-01 for Blend Series 4). The deploy key
`spield_deployer` holds no admin role on them; it is the treasury and the seeding LP. A real
buy-and-sell-back was run on the Blend Series 3 and both USTRY pools on 2026-11-28, and each
returned to its opening rate.

## Blend USDC Series 4

Deployed 2026-11-30 with [`scripts/deploy_mainnet.sh`](scripts/deploy_mainnet.sh) from the same
pinned Series 2 WASMs as Series 3 (no upload). State file:
[`scripts/deploy_mainnet_series4.state`](scripts/deploy_mainnet_series4.state). Admin handover by `scripts/rotate_admins.sh` on 2026-11-30
(27 checks passed, 0 failed). This is the app's default Blend series.

| Contract | Address |
| --- | --- |
| SR | [`CC6JYHXTKPH6K4NO2RG7DDQHGHJ5HTNXUFGA2X2T6SI5T3F5ABKJHEIO`](https://stellar.expert/explorer/public/contract/CC6JYHXTKPH6K4NO2RG7DDQHGHJ5HTNXUFGA2X2T6SI5T3F5ABKJHEIO) |
| Strategy (Blend adapter) | [`CDRUNTUZS6X3DZDPSQAMQNNMW3WN3ITPDCMMT2645YRZYUI6AC2PWRE6`](https://stellar.expert/explorer/public/contract/CDRUNTUZS6X3DZDPSQAMQNNMW3WN3ITPDCMMT2645YRZYUI6AC2PWRE6) |
| Yield engine (also the YT token) | [`CAL4EGYMVJ45ODTTFQIGGLAMFQ5OF6YLCNKOKMEGHC5N7KWR6AGDBMTK`](https://stellar.expert/explorer/public/contract/CAL4EGYMVJ45ODTTFQIGGLAMFQ5OF6YLCNKOKMEGHC5N7KWR6AGDBMTK) |
| PT/SR market | [`CD5PCNVOWJPXHDCCV5EG2YUUMGQW5QCQNASHPX5SVUPJJ6GQNVKCW3P2`](https://stellar.expert/explorer/public/contract/CD5PCNVOWJPXHDCCV5EG2YUUMGQW5QCQNASHPX5SVUPJJ6GQNVKCW3P2) |
| Fixed-rate vault | [`CBJJJMYDUXH7V6CNJ5VDNSCZO4TLCRDKLRKAZMKC4YOCZZU47NARVCQU`](https://stellar.expert/explorer/public/contract/CBJJJMYDUXH7V6CNJ5VDNSCZO4TLCRDKLRKAZMKC4YOCZZU47NARVCQU) |
| SR router | [`CDGSRLSAA4LB4HG4OZCGRBJW6MC3MNJTFVTXL7TTFWM67CAXR2OSVT43`](https://stellar.expert/explorer/public/contract/CDGSRLSAA4LB4HG4OZCGRBJW6MC3MNJTFVTXL7TTFWM67CAXR2OSVT43) |
| PT SAC | [`CCQPF4AKZOEFMN373OLZNRMQFOBTFSNMLU2KVU5BTMGDONGSEGQUYOJP`](https://stellar.expert/explorer/public/contract/CCQPF4AKZOEFMN373OLZNRMQFOBTFSNMLU2KVU5BTMGDONGSEGQUYOJP) |
| PT classic asset | `SPLDPT4:GD5JEQX3M54O6ASPXXJ5W5T6ER3LBWTDXVNWJGYKP2PUBIKZ3JGZTDY6` (issuer locked, master weight 0, checked on Horizon 2026-12-01) |

| Parameter | Value |
| --- | --- |
| Expiry | `1801246835` (2027-01-29 18:20:35 UTC) |
| SR deposit cap | `500000000` (50 USDC across the series) |
| Vault rate / ceiling | 300 bps / 2000 bps; coupon seed 0.3 USDC. Rate gate: Blend supply APR measured 6.452%, maximum safe rate 319 bps, 300 bps passed |
| Market | opened at 3.00%; seeded 1 PT + 0.86 SR (2 USDC wrapped, half stripped); fee root 0.25%/yr; treasury share 20% |
| Yield fee | 500 bps |
| Code (sha256, pinned in `pinned-wasm/mainnet-series2-2026-10-11/`) | same six codes as Series 3: sr `390e8e45…`, strategy `99eb4b70…`, yield `f721fdbd…`, srmarket `9d7954af…`, srvault `d4ae1d4f…`, srrouter `61b9fa13…` |

Series 4 matures after **2027-01-09**, the date its shared codes drop under 30 days of life (see
the note under Series 3). Extend the six code entries before then, or the first call into each
contract after that date pays a one-off code renewal.

## Blend USDC Series 3

Deployed with [`scripts/deploy_mainnet.sh`](scripts/deploy_mainnet.sh) from the pinned Series 2
WASMs (no upload). State file: [`scripts/deploy_mainnet_series3.state`](scripts/deploy_mainnet_series3.state).

| Contract | Address |
| --- | --- |
| SR | [`CDAYFUITKOEVBHBRFOVEVFARYBNW3DRUS2WVKUD25ATQ4MZKNBFMEUTD`](https://stellar.expert/explorer/public/contract/CDAYFUITKOEVBHBRFOVEVFARYBNW3DRUS2WVKUD25ATQ4MZKNBFMEUTD) |
| Strategy (Blend adapter) | [`CA5O6ZTY4DN5FSQ3HOZCTHSS35DU3NTVJIGNTGIGQXR5ZZ2ZWTX2IORP`](https://stellar.expert/explorer/public/contract/CA5O6ZTY4DN5FSQ3HOZCTHSS35DU3NTVJIGNTGIGQXR5ZZ2ZWTX2IORP) |
| Yield engine (also the YT token) | [`CD3KTKCMQ6OZ6H7T66TDUGCFJZJQMPQFB7ESZGX6ULJONXDFOGUXF2ZR`](https://stellar.expert/explorer/public/contract/CD3KTKCMQ6OZ6H7T66TDUGCFJZJQMPQFB7ESZGX6ULJONXDFOGUXF2ZR) |
| PT/SR market | [`CCPZ64XUKZ43PE2ZYKZTNU6C22NTOYAXEG5C2X277LOXNUAX4MNJO4HM`](https://stellar.expert/explorer/public/contract/CCPZ64XUKZ43PE2ZYKZTNU6C22NTOYAXEG5C2X277LOXNUAX4MNJO4HM) |
| Fixed-rate vault | [`CDIBJVASMQJJG6QE4FZO6GWPKRQPYIXCA2MBTBLW6OS7EC5DXNMWVGED`](https://stellar.expert/explorer/public/contract/CDIBJVASMQJJG6QE4FZO6GWPKRQPYIXCA2MBTBLW6OS7EC5DXNMWVGED) |
| SR router | [`CCQKAYTRIKB6FUI5FLVZZ3SD3ZNFNSWUKLGL2YVODJPOSS2KJFG5XGPJ`](https://stellar.expert/explorer/public/contract/CCQKAYTRIKB6FUI5FLVZZ3SD3ZNFNSWUKLGL2YVODJPOSS2KJFG5XGPJ) |
| PT SAC | [`CDYL4VN6ZCBOTAOZV4IV2ZMNADY4RKKRCIIVSLS56SWU4Y5Q6RY6Q23P`](https://stellar.expert/explorer/public/contract/CDYL4VN6ZCBOTAOZV4IV2ZMNADY4RKKRCIIVSLS56SWU4Y5Q6RY6Q23P) |
| PT classic asset | `SPLDPT3:GDGTA5KJEWWLI6DR746WOMMCL7L76F5AAKFYG5YIYQ7VPY5WOB4CIOL2` (issuer locked at deploy, master weight 0) |

| Parameter | Value |
| --- | --- |
| Expiry | `1798393289` (2026-12-27 17:41:29 UTC) |
| SR deposit cap | `500000000` (50 USDC across the series) |
| Vault rate / ceiling | 300 bps / 2000 bps; coupon seed 0.2 USDC |
| Market | opened at 3.00%; seeded 2.5 PT + 2.5 USDC of SR; fee root 0.25%/yr; treasury share 20% |
| Yield fee | 500 bps |
| Code (sha256, pinned in `pinned-wasm/mainnet-series2-2026-10-11/`) | sr `390e8e45…`, strategy `99eb4b70…`, yield `f721fdbd…`, srmarket `9d7954af…`, srvault `d4ae1d4f…`, srrouter `61b9fa13…` |

These six codes are shared with Series 2 and Series 4. Their ledger entries drop under 30 days of
life on **2027-01-09** and archive on **2027-02-08** unless extended. Series 3 and its exits are
planned to finish before 2027-01-09; Series 4 (matures 2027-01-29) runs past it, so the codes
need extending before then.

## USTRY Series 1 and 2

Deployed with [`scripts/deploy_ustry_v2.mjs`](scripts/deploy_ustry_v2.mjs) and
[`scripts/deploy_ustry_market.mjs`](scripts/deploy_ustry_market.mjs). The asset is Etherfuse's
mainnet USTRY, priced by RedStone's SEP-40 feed (no Spield oracle on mainnet).

| | USTRY Series 1 (30 days) | USTRY Series 2 (60 days) |
| --- | --- | --- |
| Series | [`CDJRQ3V27HTSNTRJYRUKAPO5HDYLKCQVHBGQYJ5MOSXSZBYE2ZDHUX4D`](https://stellar.expert/explorer/public/contract/CDJRQ3V27HTSNTRJYRUKAPO5HDYLKCQVHBGQYJ5MOSXSZBYE2ZDHUX4D) | [`CABEXGWJKJIGOLZVEUIY5PCDFQJMAHGQHK3E3B37PJDVGCPED6NYQVZK`](https://stellar.expert/explorer/public/contract/CABEXGWJKJIGOLZVEUIY5PCDFQJMAHGQHK3E3B37PJDVGCPED6NYQVZK) |
| Market (PT/USTRY) | [`CBJ34RNSDLZHKTSLMLJ3WLG5R3PZ5U353PWAXK7SVILNDO64PQ5CCTML`](https://stellar.expert/explorer/public/contract/CBJ34RNSDLZHKTSLMLJ3WLG5R3PZ5U353PWAXK7SVILNDO64PQ5CCTML) | [`CCZVKHKUHHRTAGD6CF5ZSTXNVE657RNUBYXZ5B76S473RIT454EBFCAN`](https://stellar.expert/explorer/public/contract/CCZVKHKUHHRTAGD6CF5ZSTXNVE657RNUBYXZ5B76S473RIT454EBFCAN) |
| Receipt token | `CAPA4FAVOO2A4IZMXB7BZGKLPEFVCBNYF4WFIVPNTNVKCHQVPGL7WH6W` | `CCDZ4EYDLRO7QJ2RX6WXGX6RZYJ3XYITFXWGWQL37FJNFVB6ACOA45VA` |
| PT token | `CCT4HFARRXRRPDF4JJOCJM2Q7MCRJBV4CIDBCNKEQNBNKTA77FV5BKNE` | `CCVL3RJFARKHQJ4RJYFTDVKP4DY3UAJ5A5OIVZDAUDFK2V3OSGRTLFSB` |
| YT token | `CASUKGHYC4AZSUOKUKYNRSRVMUG26SIYYZG5QQTUHHXE2K2X5RMAT6FP` | `CCU5B3HFFW2X43DRVTNFCPMYQAONLP2KEG3CJZ7O4RZI7RRR2KHUKQZE` |
| Expiry | `1798393776` (2026-12-27 17:49:36 UTC) | `1800985911` (2027-01-26 17:51:51 UTC) |
| `split_cap` / `cap` | 36 / 10 USTRY | 300 / 50 USTRY |
| Opening pool | 3 PT + 1.85 USTRY at 3.50% | 82.5 PT + 25.42 USTRY at 3.50% |

Shared by both series:

| What | Address |
| --- | --- |
| USTRY SAC | `CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR` |
| USTRY classic asset | `USTRY:GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC` |
| RedStone SEP-40 feed | `CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF` |
| Series params | `max_apr_bps` 800, `max_age` 90,000 s, `grace` 7 days, `window` 16 |
| Market params | scalar root 160, fee root 0.10%/yr, treasury share 20%, treasury `spield_deployer` |
| Code (sha256, pinned in `pinned-wasm/ustry-v2-release/`) | series `a52303cc…`, claim token `4e746c3e…`, market `3151df80…` |

New mainnet entries live 120 days and these contracts renew only in their final 7 days, so neither
series asks a user to pay rent until about day 113 after deploy.

---

# 2. Blend Series 2 (matured)

Deployed 2026-10-11, matured **2026-10-26 23:12 UTC** (`1793056349`). Exits only. State file:
[`scripts/deploy_mainnet_series2.state`](scripts/deploy_mainnet_series2.state); launch record:
[`MAINNET_SERIES2_LAUNCH.md`](MAINNET_SERIES2_LAUNCH.md). Admin: the multisig.

| Contract | Address |
| --- | --- |
| SR | `CDTAPBUE2JWXT4F3PTAFQRYTLC6IF4K736ISGIFNLJQBC7AWAHPU6HWM` |
| Strategy | `CDD2HYLUHT2HWI2L2ZMYM4NYPFDZMYDDMYH2V6ZOE32G6KFZMQKKKA24` |
| Yield engine (YT) | `CAALMLLE4COVQE33RTZOKKFJ3FYEAOONOAGKOUST26P23FE4HX5Q7XZB` |
| PT/SR market | `CC7UQOKGYQLYZY4RALIAPBA4IH2TOMEJENQ6OWWIOSTTUDRZ5VYUERIW` |
| Fixed-rate vault | `CA6TSYNLREIBJP37MD6LUPXKXHC6WB5ZK6YD3PTCQUDZ7XDJUD7AN66C` |
| SR router | `CASPAY3DKWQQSZORJVEF44576OK3DODYOZQ74R4NLZT2YTVBNTO7RQNW` |
| PT SAC / asset | `CALAMDCCXSBWPJWOKUH6CHVVQMBPLJBUU4GVPETHY2FLNZGXFI2FNYUB` / `SPLDPT:GBBRKYFRHSDUQ3YQRIFR42GZ4OKFMVKCZN7JYFPESVNSRU3WEE4JPI7Q` |

Its codes are the ones Series 3 and 4 reuse, so holders should exit before **2027-01-09**, when the
next call into them starts paying a code renewal (unless the codes are extended first for Series 4).

---

# 3. v2 Blend Series 1 (matured)

*Everything below in this section is the 2026-09-01 launch record, kept as written. Series 1
matured on 2026-09-30 and serves exits only; its "next steps" list is historical. One correction,
added 2026-12-11: the record said the AMM was unseeded (`[0, 0]`). That was true at deploy time
only; the market was seeded about 3 hours later, and the two lines below now say so, with the tx.*

Deployed **2026-09-01** via [`scripts/deploy_mainnet.sh`](scripts/deploy_mainnet.sh) against the real
**Blend FixedV2** pool and real **Circle USDC**. State file:
[`scripts/deploy_mainnet_v2.state`](scripts/deploy_mainnet_v2.state). Launch record and funding
receipts: [`MAINNET_LAUNCH.md`](MAINNET_LAUNCH.md).

All six contracts verified on chain after deploy: initialized, correctly wired (**24/24 assertions**),
solvent, PT issuer **locked**, and every live WASM byte-identical to the built artifact.

## Deployed contracts

| Contract | What it is | Address | Explorer |
| --- | --- | --- | --- |
| **SR** | Standardized Return share token over the Blend strategy. **The only mint path — the deposit cap lives here** | `CCOZ2JGQAPLUOG5RVU3TLPGSS7WA356BWCOEWFBJU44DKHDRZTQPABBS` | [↗](https://stellar.expert/explorer/public/contract/CCOZ2JGQAPLUOG5RVU3TLPGSS7WA356BWCOEWFBJU44DKHDRZTQPABBS) |
| **Strategy** | Blend adapter. Holds the actual USDC position | `CAJKHGY3J2XSZHI3TFDFMXJ2GDFFUPUPPTUOP6UOBHSY6FW66J6YYBP7` | [↗](https://stellar.expert/explorer/public/contract/CAJKHGY3J2XSZHI3TFDFMXJ2GDFFUPUPPTUOP6UOBHSY6FW66J6YYBP7) |
| **Yield** | PT/YT engine — **and the YT token itself**, since YT needs a transfer hook no SAC can provide | `CDILIYN4IXUL5H7PJ4TW3GLZ2U6LIZYX35SNN4BGYZWPIXFLJZEFMRLP` | [↗](https://stellar.expert/explorer/public/contract/CDILIYN4IXUL5H7PJ4TW3GLZ2U6LIZYX35SNN4BGYZWPIXFLJZEFMRLP) |
| **SR Market** | PT/SR time-decay AMM | `CDRQJ7EYKTJV3W4BE2U4HIAWSVZB675MHTCBDGCXMKVR5VCURMNSEZ7O` | [↗](https://stellar.expert/explorer/public/contract/CDRQJ7EYKTJV3W4BE2U4HIAWSVZB675MHTCBDGCXMKVR5VCURMNSEZ7O) |
| **SR Vault** | Fixed-Rate Vault — the flagship product | `CDNRQ4YLW4RA4LB4J4M5S3X4SEXXR3Z6TR7336VKOG3FPX3PBFAMVZ6P` | [↗](https://stellar.expert/explorer/public/contract/CDNRQ4YLW4RA4LB4J4M5S3X4SEXXR3Z6TR7336VKOG3FPX3PBFAMVZ6P) |
| **SR Router** | Single-signature USDC front door. **No privileges and no balances, by construction** | `CB7O72TTK7OISNS53HXTLCZ2EAY2F5KKYBPGI7ADSIX5KMPGVVDXAALN` | [↗](https://stellar.expert/explorer/public/contract/CB7O72TTK7OISNS53HXTLCZ2EAY2F5KKYBPGI7ADSIX5KMPGVVDXAALN) |

## Assets

| Asset | SAC (Soroban contract id) | Classic asset |
| --- | --- | --- |
| **PT** (Principal Token) | `CBGA2TFTSF236VYPI5TVYQ2Z53DKD6LQHIR5DCGKSNIUJ4NAPNBI6VJM` | `SPLDPT:GDNSUOHJIWYXX6HC6ZVDJNLSIBLZMLJYBG7NAN2CRUSXOG4FIDAOH5KN` |
| **YT** (Yield Token) | *is the Yield contract* — `CDILIYN4IXUL5H7PJ4TW3GLZ2U6LIZYX35SNN4BGYZWPIXFLJZEFMRLP` | none — YT is not a classic asset |

> **YT has no SAC of its own.** It is the yield contract, because settling interest on transfer
> requires a hook a Stellar Asset Contract cannot expose. Code that treats YT as an ordinary SAC
> address is wrong; point it at the yield contract.
>
> **PT SAC admin is the yield contract** — only it can mint. The issuer account holds no signing
> weight at all (see below), so PT supply cannot be inflated by any key.

## External dependencies (not ours)

| What | Address |
| --- | --- |
| **Circle USDC** (SAC) | `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75` |
| Circle USDC (classic) | `USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN` |
| **Blend FixedV2 pool** (yield source) | `CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD` |

## Accounts

| Identity | Address | Role |
| --- | --- | --- |
| `spield_deployer` | `GBUPDAQJPIYQWTJGVPYSBAK5BOHC3DP7ED3AKDAEZ7FJD7NOX56Z7YDF` | Deployer. **No longer admin** — rotated away 2026-09-01. Still the **treasury** of all six contracts and holder of the PT trustline |
| `spield_pt_issuer` | `GDNSUOHJIWYXX6HC6ZVDJNLSIBLZMLJYBG7NAN2CRUSXOG4FIDAOH5KN` | PT classic issuer. **🔒 Locked forever** at deploy step 6b — verified on Horizon: no signer with weight > 0 |
| `spield_admin_multisig` | `GDJ66WMVVH6MWBL4KORY2HOXWLY4UGFCMP64RC474LUJPQCPQUC4RUFL` | **The admin of all six contracts since 2026-09-01.** 2-of-3: three signers of weight 1, master key weight 0, low/med/high thresholds all 2 |
| `spield_sig_1` | `GA7BTFN2P4EXZS4MM4QNGLQBAWUZYLCYNACWDCRW74P3QJT4FUB7TF7Z` | Future signer. Signer keypairs need no ledger account and no funding |
| `spield_sig_2` | `GAQ3DLLNUE5HPRKYL5JOCSLCD7RHKE3IRCOEHH7DULGXHZZB3V3SAYWP` | Future signer |
| `spield_sig_3` | `GA3ODKNDDTVKGDONUFBRSO4REMGX6JDJTGZ4X5FTRQU3IOFGKTYFU3KP` | Future signer |

Secrets live in `wallets.md` — gitignored, mode 600, **never committed**.

## Deployment parameters (as deployed, read back off chain)

| Param | Value |
| --- | --- |
| Series expiry | `1790809749` — **2026-09-30 23:09 UTC**, 30 days from deploy |
| Vault `rate_bps` / `max_rate_bps` | `300` (3.00%) / `2000` (20% ceiling) |
| Vault coupon capacity | **2 USDC seeded** — `pt_inventory` = `yt_inventory` = `19999999` |
| SR `deposit_cap` | `500000000` = **50 USDC** global TVL ceiling |
| SR headroom at launch | `480000000` — the vault seed consumed 2 USDC of the cap |
| SR `total_assets` | `20000034` — the seed, already earning in Blend |
| `is_paused` | `false` |
| Emissions destination | `spield_deployer` (treasury) |
| Market reserves | `[0, 0]` at deploy time. **Seeded 2026-09-01 02:54 UTC**, about 3 hours later, from the dashboard by `GDVY…6MNM`: `add_liquidity` of 1 PT + 0.875 SR, tx [`36bc61cc…`](https://stellar.expert/explorer/public/tx/36bc61cc50b2cfe033903e16e881cf49710c73e60f16b03e6caf2878fc22c41d) (checked on Horizon 2026-12-11) |

**Maturity is immutable.** `set_expiry` is reachable only from the one-shot `initialize`, and there is
no roll function. A new series means a new deployment.

## Verified WASM code hashes (live == built)

Each contract's on-chain code was fetched back with `stellar contract fetch` and hashed. All six are
**byte-identical** to `target/wasm32v1-none/release/spield_*.wasm` — the deployed code is exactly what
was compiled from this tree.

| Contract | `version()` | sha256 |
| --- | --- | --- |
| SR | `spield-sr-0.1.0` | `4fc2cb87faa5c119bf5c37c6fc45f80849140cba1fa47ff4ab9b338411d1e078` |
| Strategy | `spield-strategy-0.1.0` | `d9d159816210ca2655944a398f20f1b297f2d8b6764925634a9e94ba91150745` |
| Yield | `spield-yield-0.1.0` | `d5e9038212741f84510ec2ee0b614af4a8b4f8c34632e83f7ec8be4c5e82beb1` |
| SR Market | `spield-srmarket-0.1.0` | `0b3f0a36006e8335d0436689d5c052e79ce6d8c90ed4f202a944724be45b5f5b` |
| SR Vault | `spield-srvault-0.1.0` | `c0cdeaf7c36a5268c7882ccda2aac8f7250eb525270c7b7bd0bf023337f30fb9` |
| SR Router | `spield-srrouter-0.1.0` | `a78d10c9c45e13b3e2f36255ac34e3f61159e178083121f0843fa29318b5838e` |

Reproduce it:

```bash
source scripts/deploy_mainnet_v2.state
for p in sr:$SR strategy:$STRATEGY yield:$YIELD srmarket:$SRMARKET srvault:$SRVAULT srrouter:$SRROUTER; do
  f="${p%%:*}"; id="${p##*:}"
  stellar contract fetch --id "$id" \
    --network-passphrase "Public Global Stellar Network ; September 2015" \
    --rpc-url https://mainnet.sorobanrpc.com --out-file "/tmp/$f.wasm" >/dev/null 2>&1
  diff -q "/tmp/$f.wasm" "target/wasm32v1-none/release/spield_$f.wasm" \
    && echo "$f ✓ identical"
done
```

## Status & next steps

- [x] All 6 contracts deployed + initialized on mainnet (2026-09-01).
- [x] Live code hashes verified byte-identical to the built WASMs.
- [x] **PT issuer locked** — irreversible, confirmed on Horizon. PT is mintable only by the engine.
- [x] **Vault seeded** with 2 USDC of coupon capacity — `deposit` works.
- [x] Deposit cap set to 50 USDC. This is the mitigation for shipping unaudited.
- [x] Frontend wired to these addresses (`frontend/src/lib/config.ts`, `mainnet.sr`).
- [x] **AMM seeded** (`market.add_liquidity`) on 2026-09-01 02:54 UTC from the dashboard Liquidity page
      as an ordinary LP: 1 PT + 0.875 SR, tx [`36bc61cc…`](https://stellar.expert/explorer/public/tx/36bc61cc50b2cfe033903e16e881cf49710c73e60f16b03e6caf2878fc22c41d). The first trade followed 10 minutes later (a YT
      buy, [`19879c8e…`](https://stellar.expert/explorer/public/tx/19879c8ebf406953a8d0bf59f2c9bbf3083bd0f78d7af5f1f273d974321d29c9)).
      The liquidity was withdrawn after maturity on 2026-10-11
      ([`2a1df00b…`](https://stellar.expert/explorer/public/tx/2a1df00b75e50c0f8f68bb206484f4f501f87ada25b358b9b56dcb0def156996)).
- [x] **Admins rotated to the multisig** (2026-09-01). All six contracts answer `admin()` with
      `spield_admin_multisig`, nothing left pending. Verified on chain in both directions: the old
      deployer key signing alone is rejected with `TxBadAuth`, and so is any single multisig signer.
      Treasury and `emissions_to` were deliberately **not** moved — see `MODE=payouts`.
- [ ] **Security audit.** Not started. See `MAINNET.md` §7.

## Frontend env block

**Updated 2026-12-01: do not set these in production.** The app reads every series from
`frontend/src/lib/series.ts`, and the `VITE_SR*` overrides apply to whichever Blend series is the
default (today Series 4). The production build sets none of them. If you ever need to override a
build, this is the block for the current default, **Series 4**; older values left here would
silently point Series 4 at another series' contracts:

```
VITE_NETWORK=mainnet
VITE_SR=CC6JYHXTKPH6K4NO2RG7DDQHGHJ5HTNXUFGA2X2T6SI5T3F5ABKJHEIO
VITE_SR_STRATEGY=CDRUNTUZS6X3DZDPSQAMQNNMW3WN3ITPDCMMT2645YRZYUI6AC2PWRE6
VITE_SR_YIELD=CAL4EGYMVJ45ODTTFQIGGLAMFQ5OF6YLCNKOKMEGHC5N7KWR6AGDBMTK
VITE_SR_MARKET=CD5PCNVOWJPXHDCCV5EG2YUUMGQW5QCQNASHPX5SVUPJJ6GQNVKCW3P2
VITE_SR_VAULT=CBJJJMYDUXH7V6CNJ5VDNSCZO4TLCRDKLRKAZMKC4YOCZZU47NARVCQU
VITE_SR_ROUTER=CDGSRLSAA4LB4HG4OZCGRBJW6MC3MNJTFVTXL7TTFWM67CAXR2OSVT43
VITE_SR_PT=CCQPF4AKZOEFMN373OLZNRMQFOBTFSNMLU2KVU5BTMGDONGSEGQUYOJP
VITE_SR_PT_ASSET=SPLDPT4:GD5JEQX3M54O6ASPXXJ5W5T6ER3LBWTDXVNWJGYKP2PUBIKZ3JGZTDY6
VITE_SR_USDC=CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75
```

---

# 4. v1 — the original wrapper stack (RETIRED)

Deployed **2026-06-08**. Superseded by §1 and **never seeded** — the vault has zero coupon capacity
and the AMM pool is empty, so nothing can be deposited or traded and no user funds are at risk. It is
documented here only so these addresses resolve to an explanation.

> ⚠️ **Do not point anything new at these.** Two further caveats, both recorded the hard way:
> its maturity `1788722911` (≈ 2026-09-06) is nearly here and cannot be moved, and the deployed
> binaries **lag** the current `contracts/` source in ways `version()` cannot see.

| Contract | Address |
| --- | --- |
| Wrapper (tokenization engine) | `CDLQY72EFRTNGNXT4PSINHGA4ET5CW3I6FHUSYUOL2HIWV6I55WW46WW` |
| Strategy (Blend adapter) | `CCTRXF5U2P2IMANRH5B54UJGV53APU4IID2QTINFQBZZWOPB765QZVW4` |
| Vault (Fixed-Rate Vault) | `CDWNGJDYZ7VUYRG73WOU6PR6HCYPHO77UICJO642OWSP7LQGRRYPFLX6` |
| Market (PT/USDC time-decay AMM) | `CBTO72XLCM2HV2MW64GMGWQB57NQFDXO3BZJTW3Y5ENTXBAJQ7Z7G5FV` |

| Asset | SAC | Classic asset |
| --- | --- | --- |
| PT | `CDDYIUGAZBSJNYAR2WYPRNHEGOFS25GPY22W7SHHQHIMTMKX5WQ25IXD` | `SPLDPT:GA4R5M7ZWOQZWIYCW246YC5WJ4QHT3H74CAUSTCEUUWIELCWI7IP3MKB` |
| YT | `CDGQLIJVMKRFTYUXOMQAG4YFUN22OKXMOT2K4JA33KDM6P2FCBZTV6CU` | `SPLDYT:GA4R5M7ZWOQZWIYCW246YC5WJ4QHT3H74CAUSTCEUUWIELCWI7IP3MKB` |

> In **v1**, YT *is* a SAC and both legs share one issuer. In **v2**, YT is the yield contract and PT
> has its own dedicated issuer per series. The two designs use the same ticker `SPLDPT` with different
> issuers, which is exactly the kind of thing that gets confused — always compare the full
> `CODE:ISSUER`, never the code alone.

| Identity | Address | Role |
| --- | --- | --- |
| `spield_deployer` (v1 key — a different account from v2's) | `GCRBHHWXSJQHOG6A34MYPVQMQB3J5GOP572TR3YLKB4OBBQHFQG24SFS` | Admin of all 4 v1 contracts |
| `spield_issuer_mainnet` | `GA4R5M7ZWOQZWIYCW246YC5WJ4QHT3H74CAUSTCEUUWIELCWI7IP3MKB` | v1 PT/YT issuer. **Not locked** — unlike v2's |

Parameters as deployed: maturity `1788722911`; strategy `max_apr_bps` `30000`; vault `rate_bps` `500` /
`max_rate_bps` `2000`; market `fee_bps` `30` / `max_fee_bps` `100`; `rate_anchor` `1e12`,
`scalar_root` `40e12`; **vault seed and market seed both 0**.

Live code hashes at v1 deploy: wrapper `94b3c032a5701c727281c82ede3ec446c7b452bf0387a47daa2606fbcd68f361`,
strategy `d867a50a5b2c237924e356ca09f88748285dcf30426f42c216e19d54c6cc5039`,
vault `7e5e4a6bf2517b01ab6606462b15efebc4051d14cd43dbdc36b9d1b0c85042a3`,
market `db8bf67ae190be073f1c172dfe9f4f7e4c7bf4aa294f82338913cdf2744796fe`.

The v1 frontend addresses remain in `frontend/src/lib/config.ts` under `mainnet.contracts`, separate
from `mainnet.sr`, so both stacks stay addressable from one build.

---

**Related:** [`MAINNET_LAUNCH.md`](MAINNET_LAUNCH.md) (launch sheet + funding receipts) ·
[`MAINNET.md`](MAINNET.md) (full reference) · [`DRILLS.md`](DRILLS.md) (rehearsed emergency
procedures) · [`notcovered.md`](../../../notcovered.md) (deliverable status).
