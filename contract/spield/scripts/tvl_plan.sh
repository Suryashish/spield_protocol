#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────────────────────────
# tvl_plan.sh: ten team wallets (A to J) take real positions in one Blend SR series, funded from
# MAKER, so the series holds about $1,000 to $1,500 of TVL. The plan and the numbers are in tvl.md.
#
# TEAM-RUN ACTIVITY. Every wallet here is ours and every one is funded by MAKER, which any explorer
# shows in one click. The deposits are real TVL (real USDC sits in Blend). The trades between these
# wallets are not users and not demand: describe the result as "team-owned positions and
# protocol-owned liquidity", never as organic usage or a user count.
#
# Phases (run from contract/spield). Run them on separate days on mainnet; back to back on testnet.
#   STATE=… ./scripts/tvl_plan.sh fund     # create A..J, trustlines, send each FUND_EACH USDC
#   STATE=… ./scripts/tvl_plan.sh cap      # check (testnet: raise) the SR deposit cap
#   STATE=… ./scripts/tvl_plan.sh seed     # MAKER deposits SEED_USDC and becomes the pool's LP
#   STATE=… ./scripts/tvl_plan.sh day1     # C E A B D
#   STATE=… ./scripts/tvl_plan.sh day2     # J F G H I (+F YT)
#   STATE=… ./scripts/tvl_plan.sh day3     # partial exits: G H F E
#   STATE=… ./scripts/tvl_plan.sh report   # TVL, pool, every wallet, fees per op, trade log
#   STATE=… ./scripts/tvl_plan.sh all      # fund cap seed day1 day2 day3 report
#   Market-only plan (tvl2.md): SEED_USDC=150 … seed, then mfund, mday1, mday2, mday3, report
#   STATE=… ./scripts/tvl_plan.sh exit     # every wallet back to MAKER as USDC (after maturity; MERGE=1 closes accounts)
#
# Mainnet: NETWORK=mainnet CONFIRM_MAINNET=yes MAKER=<funder key>. Wallets are created by MAKER
# with WALLET_XLM each. On mainnet `cap` only checks; raising it needs the 2-of-3 multisig, or set
# SR_DEPOSIT_CAP when the series is deployed.
# ─────────────────────────────────────────────────────────────────────────────────────────────────
set -uo pipefail
cd "$(dirname "$0")/.."

PHASE="${1:-all}"
NETWORK="${NETWORK:-testnet}"
STATE="${STATE:?set STATE to the series state file}"
MAKER="${MAKER:-alice425}"
PREFIX="${PREFIX:-tvl}"                       # wallet keys are ${PREFIX}_a … ${PREFIX}_j
PAUSE="${PAUSE:-1}"
SLIP_BPS="${SLIP_BPS:-100}"                   # 1% bound on every trade
LOG_DIR="${LOG_DIR:-scripts}"
TXLOG="$LOG_DIR/tvl_plan.$NETWORK.$PREFIX.txlog"      # label  account  hash  status
TRADES="$LOG_DIR/tvl_plan.$NETWORK.$PREFIX.trades.tsv"
RECEIPTS="$LOG_DIR/tvl_plan.$NETWORK.$PREFIX.receipts"  # wallet  vault receipt id

# ── Sizes in whole USDC. SCALE multiplies every one of them (SCALE=1.5 → $150 wallets). ─────────
SCALE="${SCALE:-1}"
SEED_USDC="${SEED_USDC:-500}"     # MAKER's pool seed (counts as TVL)
SEED_PT_SHARE="${SEED_PT_SHARE:-0.60}"   # share of MAKER's SR split into PT (model: 60% is best, tvl.md §3)
FUND_EACH="${FUND_EACH:-100}"     # USDC sent to each of A..J
# Plan v2 (balanced): every PT a buyer takes out of the pool, a "supplier" (E, F) puts back by
# splitting USDC into PT+YT and selling the PT. v1 was a net PT buyer and ran the pool dry on
# testnet (I's buy reverted #80, APY fell 2.98% → 1.87%). See tvl.md §3.
A_PT=90;  B_SR=100; C_LP=100; D_VAULT=100; E_SPLIT=100; E_SELL_PT=90; E_SELL_MORE=5
F_SPLIT=100; F_SELL_PT=80; F_YT_FACE="${F_YT_FACE:-40}"; G_PT=80; H_SR=100; H_PT_SR=50; I_PT=90; J_LP=100

case "$NETWORK" in
  mainnet)
    [ "${CONFIRM_MAINNET:-}" = "yes" ] || { echo "Refusing mainnet without CONFIRM_MAINNET=yes"; exit 1; }
    NET=(--network-passphrase "Public Global Stellar Network ; September 2015" --rpc-url "${RPC_URL:-https://mainnet.sorobanrpc.com}")
    HORIZON="https://horizon.stellar.org"; FEE="${FEE:-10000}"
    USDC_ASSET="USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN" ;;
  *)
    NET=(--network testnet); HORIZON="https://horizon-testnet.stellar.org"; FEE="${FEE:-100}"
    USDC_ASSET="USDC:GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56" ;;
esac

g(){ grep -m1 "^$1=" "$STATE" | cut -d= -f2- | tr -d "'\""; }
SR=$(g SR); YIELD=$(g YIELD); MARKET=$(g SRMARKET); PT=$(g PT_SAC); USDC=$(g USDC_SAC)
PT_ASSET=$(g PT_ASSET_ID); ROUTER=$(g SRROUTER); VAULT=$(g SRVAULT)
for v in SR YIELD MARKET PT USDC PT_ASSET ROUTER VAULT; do [ -n "${!v}" ] || { echo "STATE is missing $v"; exit 1; }; done
addr(){ stellar keys address "$1"; }
M=$(addr "$MAKER")
W(){ echo "${PREFIX}_$1"; }                    # W a → tvl_a
u(){ python3 -c "print(int(round(float('$1')*float('$SCALE')*10**7)))"; }   # whole USDC → base units, scaled
h(){ python3 -c "print(f'{int(\"$1\")/1e7:,.4f}')"; }
bps(){ python3 -c "print(int($1) * (10000 + int('$2')) // 10000)"; }

OK=0; FAIL=0
inv(){  # inv <label> <source-key> <contract> <fn> [args...]
  local label="$1" who="$2" cid="$3"; shift 3
  local out rc n=0 hash
  while :; do
    out=$(stellar contract invoke --id "$cid" --source-account "$who" "${NET[@]}" --inclusion-fee "$FEE" --send=yes -- "$@" 2>&1); rc=$?
    hash=$(printf '%s' "$out" | grep -oE '[0-9a-f]{64}' | tail -1); LAST_OUT="$out"
    [ $rc -eq 0 ] && break
    printf '%s' "$out" | grep -qE 'Error\(Contract, #[0-9]+\)' && break
    # The CLI can report an error after the transaction was already submitted. Never resend a
    # deposit or trade blindly: ask Horizon whether that hash landed first (seen on testnet 2026-11-25).
    if [ -n "$hash" ]; then
      sleep 6
      if curl -s "$HORIZON/transactions/$hash" | grep -q '"successful": true'; then rc=0; break; fi
    fi
    n=$((n+1)); [ $n -ge 2 ] && break; sleep 4
  done
  if [ $rc -eq 0 ]; then OK=$((OK+1)); printf '%s\t%s\t%s\tok\n' "$label" "$who" "${hash:-?}" >> "$TXLOG"
    printf '  ✓ %-22s %-8s\n' "$label" "$who"
  else FAIL=$((FAIL+1)); printf '%s\t%s\t%s\tfail\n' "$label" "$who" "${hash:-none}" >> "$TXLOG"
    printf '  ✗ %-22s %-8s %s\n' "$label" "$who" "$(printf '%s' "$out" | grep -oE 'Error\([^)]*\)' | head -1)"
  fi
  sleep "$PAUSE"; return $rc
}
rd(){ local v; v=$(stellar contract invoke --id "$1" --source-account "$MAKER" "${NET[@]}" --send=no -- "${@:2}" 2>/dev/null | tail -1 | tr -d '"[] '); v="${v%%,*}"; case "$v" in ''|*[!0-9-]*) echo 0;; *) echo "$v";; esac; }
reserves(){ stellar contract invoke --id "$MARKET" --source-account "$MAKER" "${NET[@]}" --send=no -- reserves 2>/dev/null | tail -1 | tr -d '"[] '; }
apy(){ python3 -c "print(f'{int(\"$(rd "$MARKET" implied_apy)\")/1e10:.3f}')"; }   # 1e12 = 100%
tvl(){ rd "$SR" total_assets; }
lp_shares(){ stellar contract invoke --id "$MARKET" --source-account "$MAKER" "${NET[@]}" --send=no -- lp_position --lp "$1" 2>/dev/null | tail -1 | tr -d '"[] ' | cut -d, -f1; }
account_exists(){ curl -s -o /dev/null -w '%{http_code}' "$HORIZON/accounts/$1" | grep -q 200; }
has_line(){ curl -s "$HORIZON/accounts/$1" | grep -q "\"asset_code\": \"${2%%:*}\""; }

# trade <day> <who> <action> <in base units> <quote> <out-before> <out-after> <apy-before>
trade(){ local got=$(( $7 - $6 )) slip
  slip=$(python3 -c "q=int('$5');g=int('$got');print(f'{(q-g)/q*1e4:.1f}' if q>0 else '-')")
  [ -f "$TRADES" ] || printf 'day\twho\taction\tin\tquoted_out\tgot_out\tslip_bps_vs_quote\tapy_before\tapy_after\ttvl_after\tpt_res\tsr_res\n' > "$TRADES"
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$(h "$4")" "$(h "$5")" "$(h "$got")" "$slip" "$8" "$(apy)" "$(h "$(tvl)")" "$(reserves)" >> "$TRADES"
}

# ── actions (each one logs quote vs. result) ────────────────────────────────────────────────────
buy_pt_usdc(){ local d=$1 k=$2 amt=$3 a q b0 a0; a=$(addr "$k"); a0=$(apy)
  q=$(rd "$ROUTER" quote_buy_pt_with_usdc --usdc_in "$amt"); b0=$(rd "$PT" balance --id "$a")
  inv "router.buy_pt" "$k" "$ROUTER" buy_pt_with_usdc --user "$a" --usdc_in "$amt" --min_pt_out "$(bps "$q" -"$SLIP_BPS")" --deadline_ledger 0 \
    && trade "$d" "$k" buy_pt_usdc "$amt" "$q" "$b0" "$(rd "$PT" balance --id "$a")" "$a0"; }
sell_pt_usdc(){ local d=$1 k=$2 pt=$3 a q b0 a0; a=$(addr "$k"); a0=$(apy)
  q=$(rd "$ROUTER" quote_sell_pt_for_usdc --pt_in "$pt"); b0=$(rd "$USDC" balance --id "$a")
  inv "router.sell_pt" "$k" "$ROUTER" sell_pt_for_usdc --user "$a" --pt_in "$pt" --min_usdc_out "$(bps "$q" -"$SLIP_BPS")" --deadline_ledger 0 \
    && trade "$d" "$k" sell_pt_usdc "$pt" "$q" "$b0" "$(rd "$USDC" balance --id "$a")" "$a0"; }
buy_yt_usdc(){ local d=$1 k=$2 face=$3 a q mx b0 a0; a=$(addr "$k"); a0=$(apy)
  q=$(rd "$ROUTER" quote_buy_yt_with_usdc --yt_out "$face"); mx=$(bps "$q" "$SLIP_BPS"); b0=$(rd "$USDC" balance --id "$a")
  [ "$q" -gt 0 ] || { echo "  ✗ buy_yt quote failed for $face face (pool too shallow?)"; FAIL=$((FAIL+1)); return 1; }
  inv "router.buy_yt" "$k" "$ROUTER" buy_yt_with_usdc --user "$a" --yt_out "$face" --usdc_in "$mx" --deadline_ledger 0 \
    && trade "$d" "$k" "buy_yt_usdc(${face}face)" "$q" "$q" "$(rd "$USDC" balance --id "$a")" "$b0" "$a0"; }   # logs USDC spent
sell_yt_usdc(){ local d=$1 k=$2 yt=$3 a q b0 a0; a=$(addr "$k"); a0=$(apy)
  q=$(rd "$ROUTER" quote_sell_yt_for_usdc --yt_in "$yt"); b0=$(rd "$USDC" balance --id "$a")
  inv "router.sell_yt" "$k" "$ROUTER" sell_yt_for_usdc --user "$a" --yt_in "$yt" --min_usdc_out "$(bps "$q" -"$SLIP_BPS")" --deadline_ledger 0 \
    && trade "$d" "$k" sell_yt_usdc "$yt" "$q" "$b0" "$(rd "$USDC" balance --id "$a")" "$a0"; }
sr_deposit(){ local k=$1 amt=$2 a; a=$(addr "$k")
  inv "sr.deposit" "$k" "$SR" deposit --from "$a" --receiver "$a" --amount "$amt" --min_shares_out "$(bps "$(rd "$SR" preview_deposit --amount "$amt")" -50)"; }
mint_py(){ local k=$1 sr=$2 a; a=$(addr "$k"); inv "yield.mint_py" "$k" "$YIELD" mint_py --from "$a" --receiver "$a" --sr_in "$sr"; }
swap_pt_sr(){ local d=$1 k=$2 pt=$3 a q b0 a0; a=$(addr "$k"); a0=$(apy)
  q=$(rd "$MARKET" quote_sell_pt --pt_in "$pt"); b0=$(rd "$SR" balance --id "$a")
  inv "market.sell_pt→sr" "$k" "$MARKET" swap_exact_pt_for_sr --trader "$a" --pt_in "$pt" --min_sr_out "$(bps "$q" -"$SLIP_BPS")" --deadline_ledger 0 \
    && trade "$d" "$k" sell_pt_for_sr "$pt" "$q" "$b0" "$(rd "$SR" balance --id "$a")" "$a0"; }
swap_sr_pt(){ local d=$1 k=$2 sr=$3 a q b0 a0; a=$(addr "$k"); a0=$(apy)
  q=$(rd "$MARKET" quote_buy_pt --sr_in "$sr"); b0=$(rd "$PT" balance --id "$a")
  inv "market.buy_pt←sr" "$k" "$MARKET" swap_exact_sr_for_pt --trader "$a" --sr_in "$sr" --min_pt_out "$(bps "$q" -"$SLIP_BPS")" --deadline_ledger 0 \
    && trade "$d" "$k" buy_pt_with_sr "$sr" "$q" "$b0" "$(rd "$PT" balance --id "$a")" "$a0"; }
vault_deposit(){ local k=$1 amt=$2 a id; a=$(addr "$k")
  inv "vault.deposit" "$k" "$VAULT" deposit --user "$a" --amount "$amt" || return 1
  id=$(printf '%s' "$LAST_OUT" | tail -1 | tr -d '" ')
  case "$id" in ''|*[!0-9]*) echo "   ⚠ receipt id not printed; find it under the vault's events for $a and add \"$k<TAB>id\" to $RECEIPTS";;
    *) printf '%s\t%s\n' "$k" "$id" >> "$RECEIPTS"; echo "   receipt #$id saved to $RECEIPTS";; esac; }

# LP from USDC: deposit, split just enough SR into PT to match the pool ratio, add both legs.
lp_from_usdc(){ local k=$1 amt=$2 a s rs ps x pt; a=$(addr "$k")
  sr_deposit "$k" "$amt" || return 1
  s=$(rd "$SR" balance --id "$a"); IFS=, read -r ps rs <<< "$(reserves)"
  # PT minted per SR = preview of mint (underlying per share). x·e/(s−x) = ps/rs  ⇒  x = s·ps/(ps + e·rs)
  local e; e=$(rd "$SR" preview_redeem --shares 10000000)
  x=$(python3 -c "s,ps,rs,e=$s,$ps,$rs,$e/1e7; print(int(s*ps/(ps+e*rs)))")
  mint_py "$k" "$x" || return 1
  pt=$(rd "$PT" balance --id "$a")
  inv "market.add_liq" "$k" "$MARKET" add_liquidity --lp "$a" --pt_in "$pt" --sr_in "$(rd "$SR" balance --id "$a")" --min_shares 1
}

# ── exit: everything back to MAKER as USDC (run after maturity on mainnet) ──────────────────────
# Before expiry PT and YT are combined pairwise and any leftover is sold; after expiry PT redeems
# alone. Vault receipts pay only after maturity (D). MERGE=1 also removes the trustlines and
# merges the account into MAKER, which returns its XLM reserve (mainnet: about 3 XLM per wallet).
exit_wallet(){ local k=$1 a lp pt yt m q s u expired=0; a=$(addr "$k")
  account_exists "$a" || { echo "   $k: account already closed, skipping"; return 0; }
  [ "$(date +%s)" -ge "$(rd "$MARKET" expiry)" ] && expired=1
  lp=$(lp_shares "$a"); [ "${lp:-0}" -gt 0 ] && inv "market.remove_liq" "$k" "$MARKET" remove_liquidity --lp "$a" --shares "$lp" --min_pt_out 0 --min_sr_out 0
  pt=$(rd "$PT" balance --id "$a"); yt=$(rd "$YIELD" balance --id "$a")
  if [ "$expired" = 1 ]; then m=$pt; else m=$pt; [ "$yt" -lt "$m" ] && m=$yt; fi
  if [ "$m" -gt 0 ]; then q=$(rd "$ROUTER" quote_redeem_py_for_usdc --py_amount "$m")
    inv "router.redeem_py" "$k" "$ROUTER" redeem_py_for_usdc --user "$a" --py_amount "$m" --min_usdc_out "$(bps "$q" -50)"; fi
  if [ "$expired" = 0 ]; then
    pt=$(rd "$PT" balance --id "$a"); [ "$pt" -gt 100000 ] && sell_pt_usdc X "$k" "$pt"
    yt=$(rd "$YIELD" balance --id "$a"); [ "$yt" -gt 100000 ] && [ "$(rd "$ROUTER" quote_sell_yt_for_usdc --yt_in "$yt")" -gt 0 ] && sell_yt_usdc X "$k" "$yt"
  fi
  [ "$(rd "$YIELD" claimable_interest --user "$a")" -gt 0 ] && inv "router.claim_yield" "$k" "$ROUTER" claim_yield_to_usdc --user "$a" --min_usdc_out 0
  s=$(rd "$SR" balance --id "$a"); [ "$s" -gt 0 ] && inv "sr.redeem" "$k" "$SR" redeem --from "$a" --receiver "$a" --shares "$s" --min_underlying_out "$(bps "$(rd "$SR" preview_redeem --shares "$s")" -50)"
  if [ -f "$RECEIPTS" ]; then
    while IFS=$'\t' read -r who id; do
      [ "$who" = "$k" ] || continue
      if [ "$(date +%s)" -ge "$(rd "$VAULT" maturity)" ]; then inv "vault.redeem#$id" "$k" "$VAULT" redeem --receipt_id "$id"
      else echo "   $k vault receipt #$id pays at maturity $(date -u -r "$(rd "$VAULT" maturity)" '+%F %R UTC'); run exit again then"; fi
    done < "$RECEIPTS"
  fi
  [ "$k" = "$MAKER" ] && return 0
  u=$(rd "$USDC" balance --id "$a"); [ "$u" -gt 0 ] && inv "usdc.${k}→maker" "$k" "$USDC" transfer --from "$a" --to "$M" --amount "$u"
  if [ "${MERGE:-0}" = "1" ]; then
    local open_r=0
    [ -f "$RECEIPTS" ] && grep -q "^$k	" "$RECEIPTS" && while IFS=$'\t' read -r who id; do
      [ "$who" = "$k" ] && stellar contract invoke --id "$VAULT" --source-account "$MAKER" "${NET[@]}" --send=no -- get_receipt --receipt_id "$id" 2>/dev/null | grep -q '"open":true' && open_r=1
    done < "$RECEIPTS"
    if [ "$open_r" = 1 ]; then echo "   $k owns an open vault receipt; not merging (the account must exist to redeem it)"
    elif [ "$(rd "$PT" balance --id "$a")" = "0" ] && [ "$(rd "$USDC" balance --id "$a")" = "0" ] && [ "$(rd "$YIELD" balance --id "$a")" = "0" ]; then
      for line in "$PT_ASSET" "$USDC_ASSET"; do stellar tx new change-trust --source-account "$k" --line "$line" --limit 0 "${NET[@]}" --inclusion-fee "$FEE" >/dev/null || echo "  ✗ untrust ${line%%:*} $k"; done
      stellar tx new account-merge --source-account "$k" --account "$M" "${NET[@]}" --inclusion-fee "$FEE" >/dev/null && echo "  ✓ merged $k into MAKER" || echo "  ✗ merge $k"
    else echo "   $k still holds PT, YT or USDC; not merging"; fi
  fi
}
exit_all(){
  echo "── exit on $NETWORK (expiry $(date -u -r "$(rd "$MARKET" expiry)" '+%F %R UTC'))"
  local usdc0; usdc0=$(rd "$USDC" balance --id "$M")
  for p in a b c d e f g h i j; do exit_wallet "$(W "$p")"; done
  [ "${EXIT_MAKER:-0}" = "1" ] && exit_wallet "$MAKER"
  echo "   MAKER USDC $(h "$usdc0") → $(h "$(rd "$USDC" balance --id "$M")")   TVL now $(h "$(tvl)")"
}

# ── market-only plan (tvl2.md): wallets only buy and sell PT/YT in the market section (router, USDC).
# No vault, no splitting by wallets. Each PT buyer is paired with a YT buyer of the same face: the PT
# buy takes PT out of the pool, the YT buy (a few cents) pushes the same PT back, so the rate returns
# to where it started. MAKER is the only one who splits, once, to seed the pool.
#   PT buyers A C E G I get TICKET USDC; YT buyers B D F H J get YT_FUND USDC.
#   G and H round-trip on day 3; their USDC goes back to MAKER and funds I and J.
TICKET="${TICKET:-25}"; YT_FUND="${YT_FUND:-1}"
open_wallet(){ local k=$1 amt=$2 ka have
  stellar keys address "$k" >/dev/null 2>&1 || stellar keys generate "$k" >/dev/null
  ka=$(addr "$k")
  if ! account_exists "$ka"; then
    if [ "$NETWORK" = "testnet" ]; then stellar keys fund "$k" --network testnet >/dev/null 2>&1
    else stellar tx new create-account --source-account "$MAKER" --destination "$ka" --starting-balance "$(( ${WALLET_XLM:-4} * 10000000 ))" "${NET[@]}" --inclusion-fee "$FEE" >/dev/null || return 1; fi
  fi
  for line in "$USDC_ASSET" "$PT_ASSET"; do
    has_line "$ka" "$line" || stellar tx new change-trust --source-account "$k" --line "$line" "${NET[@]}" --inclusion-fee "$FEE" >/dev/null \
      || { echo "  ✗ trustline ${line%%:*} for $k"; return 1; }
  done
  have=$(rd "$USDC" balance --id "$ka")
  [ "$have" -lt "$amt" ] && inv "usdc.maker→${k}" "$MAKER" "$USDC" transfer --from "$M" --to "$ka" --amount $(( amt - have ))
  return 0
}
# pair <day> <pt-buyer key> <yt-buyer key> <usdc base units>
pair(){ local d=$1 pb=$2 yb=$3 amt=$4 a b0 got; a=$(addr "$pb"); b0=$(rd "$PT" balance --id "$a")
  buy_pt_usdc "$d" "$pb" "$amt" || return 1
  got=$(( $(rd "$PT" balance --id "$a") - b0 ))
  buy_yt_usdc "$d" "$yb" "$got"
}
mfund(){
  local t y; t=$(u "$TICKET"); y=$(u "$YT_FUND")
  echo "── market fund on $NETWORK: PT buyers $(h "$t") each, YT buyers $(h "$y") each"
  for p in a c e g; do open_wallet "$(W $p)" "$t" || return 1; done
  for p in b d f h; do open_wallet "$(W $p)" "$y" || return 1; done
}
mday1(){ echo "── market day 1  (apy $(apy)%, TVL $(h "$(tvl)"))"
  pair 1 "$(W a)" "$(W b)" "$(u "$TICKET")"; pair 1 "$(W c)" "$(W d)" "$(u "$TICKET")"
  echo "   after day 1: apy $(apy)%  reserves $(reserves)  TVL $(h "$(tvl)")"; }
mday2(){ echo "── market day 2  (apy $(apy)%, TVL $(h "$(tvl)"))"
  pair 2 "$(W e)" "$(W f)" "$(u "$TICKET")"; pair 2 "$(W g)" "$(W h)" "$(u "$TICKET")"
  echo "   after day 2: apy $(apy)%  reserves $(reserves)  TVL $(h "$(tvl)")"; }
mday3(){ local MERGE=1 p u0 back
  echo "── market day 3  (apy $(apy)%, TVL $(h "$(tvl)"))"
  u0=$(rd "$USDC" balance --id "$M")
  p=$(rd "$PT" balance --id "$(addr "$(W g)")"); [ "$p" -gt 0 ] && sell_pt_usdc 3 "$(W g)" "$p"      # G closes
  p=$(rd "$YIELD" balance --id "$(addr "$(W h)")"); [ "$p" -gt 0 ] && sell_yt_usdc 3 "$(W h)" "$p"   # H closes
  exit_wallet "$(W g)"; exit_wallet "$(W h)"                                                         # USDC back, merge
  back=$(( $(rd "$USDC" balance --id "$M") - u0 )); echo "   G and H returned $(h "$back") USDC to MAKER"
  open_wallet "$(W i)" "$(u "$TICKET")" && open_wallet "$(W j)" "$(u "$YT_FUND")" || return 1     # the same money, recycled
  pair 3 "$(W i)" "$(W j)" "$(u "$TICKET")"
  echo "   after day 3: apy $(apy)%  reserves $(reserves)  TVL $(h "$(tvl)")"; }

# ── phases ──────────────────────────────────────────────────────────────────────────────────────
fund(){
  local need; need=$(( $(u "$FUND_EACH") * 10 + $(u "$SEED_USDC") ))
  echo "── fund on $NETWORK: MAKER $M needs $(h "$need") USDC (seed + 10 wallets)"
  if [ "$NETWORK" = "testnet" ]; then   # testnet only: top MAKER up from Blend's faucet via helper keys
    local i=1
    while [ "$(rd "$USDC" balance --id "$M")" -lt "$need" ] && [ $i -le 5 ]; do
      local b="${PREFIX}_bank$i" ba; stellar keys address "$b" >/dev/null 2>&1 || stellar keys generate "$b" >/dev/null
      ba=$(addr "$b"); account_exists "$ba" || stellar keys fund "$b" --network testnet >/dev/null 2>&1
      curl -s -m 30 "https://ewqw4hx7oa.execute-api.us-east-1.amazonaws.com/getAssets?userId=$ba" | tr -d '"' \
        | stellar tx sign --sign-with-key "$b" --network testnet 2>/dev/null | stellar tx send --network testnet >/dev/null 2>&1
      local bb; bb=$(rd "$USDC" balance --id "$ba"); [ "$bb" -gt 0 ] && inv "usdc.bank→maker" "$b" "$USDC" transfer --from "$ba" --to "$M" --amount "$bb"
      i=$((i+1))
    done
  fi
  [ "$(rd "$USDC" balance --id "$M")" -ge "$need" ] || { echo "MAKER has $(h "$(rd "$USDC" balance --id "$M")") USDC, needs $(h "$need")"; exit 1; }
  for p in a b c d e f g h i j; do
    local k; k=$(W "$p"); stellar keys address "$k" >/dev/null 2>&1 || stellar keys generate "$k" >/dev/null
    local ka; ka=$(addr "$k")
    if ! account_exists "$ka"; then
      if [ "$NETWORK" = "testnet" ]; then stellar keys fund "$k" --network testnet >/dev/null 2>&1
      else stellar tx new create-account --source-account "$MAKER" --destination "$ka" --starting-balance "$(( ${WALLET_XLM:-4} * 10000000 ))" "${NET[@]}" --inclusion-fee "$FEE" >/dev/null || exit 1; fi
    fi
    for line in "$USDC_ASSET" "$PT_ASSET"; do
      has_line "$ka" "$line" || stellar tx new change-trust --source-account "$k" --line "$line" "${NET[@]}" --inclusion-fee "$FEE" >/dev/null \
        || echo "  ✗ trustline ${line%%:*} for $k"
    done
    local have; have=$(rd "$USDC" balance --id "$ka")
    local want; want=$(u "$FUND_EACH")
    # Testnet friendbot accounts may already hold faucet USDC: return any surplus so every wallet starts at FUND_EACH.
    if [ "$have" -gt "$want" ]; then inv "usdc.surplus→maker" "$k" "$USDC" transfer --from "$ka" --to "$M" --amount $(( have - want ))
    elif [ "$have" -lt "$want" ]; then inv "usdc.maker→$p" "$MAKER" "$USDC" transfer --from "$M" --to "$ka" --amount $(( want - have )); fi
  done
}

cap(){
  local c t need; c=$(rd "$SR" deposit_cap); t=$(tvl)
  need=$(( t + $(u "$SEED_USDC") + $(u "$FUND_EACH") * 10 ))
  need=$(( need * 12 / 10 ))   # 20% headroom so no wallet ever hits the cap mid-plan
  echo "── cap: deposit_cap $(h "$c")  total_assets $(h "$t")  wanted ≥ $(h "$need")"
  if [ "$c" != "0" ] && [ "$c" -lt "$need" ]; then
    if [ "$NETWORK" = "testnet" ]; then inv "sr.set_deposit_cap" "$MAKER" "$SR" set_deposit_cap --cap "$need"
    else echo "  ✗ cap too low. Raise it to ≥ $(h "$need") through the 2-of-3 multisig before day1."; exit 1; fi
  fi
}

seed(){
  echo "── seed: MAKER deposits $(h "$(u "$SEED_USDC")") USDC and provides liquidity"
  local before s x pt; before=$(rd "$SR" balance --id "$M")
  sr_deposit "$MAKER" "$(u "$SEED_USDC")" || exit 1
  s=$(( $(rd "$SR" balance --id "$M") - before ))
  if [ "$(rd "$MARKET" total_shares)" = "0" ]; then
    # Empty pool (a fresh mainnet series): open PT-heavy, because the plan's net flow is PT buying.
    x=$(python3 -c "print(int($s*float('$SEED_PT_SHARE')))")
    mint_py "$MAKER" "$x" || exit 1
    inv "market.add_liq(open)" "$MAKER" "$MARKET" add_liquidity --lp "$M" --pt_in "$(rd "$PT" balance --id "$M")" --sr_in "$(( s - x ))" --min_shares 0 || exit 1
  else
    # Pool already open: add at its ratio (the same maths as an LP wallet).
    local ps rs e; IFS=, read -r ps rs <<< "$(reserves)"; e=$(rd "$SR" preview_redeem --shares 10000000)
    x=$(python3 -c "s,ps,rs,e=$s,$ps,$rs,$e/1e7; print(int(s*ps/(ps+e*rs)))")
    mint_py "$MAKER" "$x" || exit 1
    inv "market.add_liq" "$MAKER" "$MARKET" add_liquidity --lp "$M" --pt_in "$(rd "$PT" balance --id "$M")" --sr_in "$(( s - x ))" --min_shares 1 || exit 1
  fi
  echo "   reserves $(reserves)  implied APY $(apy)%  TVL $(h "$(tvl)")"
}

# split_all <key>: deposit USDC, split every SR into PT+YT (a "supplier" who will sell PT).
split_all(){ local k=$1 amt=$2; sr_deposit "$k" "$amt" || return 1; mint_py "$k" "$(rd "$SR" balance --id "$(addr "$k")")"; }
# YT in SR, straight on the market (keeps the money inside the protocol, unlike the USDC router path).
buy_yt_sr(){ local d=$1 k=$2 face=$3 a q mx b0 a0; a=$(addr "$k"); a0=$(apy)
  q=$(rd "$MARKET" quote_buy_yt --yt_out "$face"); mx=$(( $(bps "$q" "$SLIP_BPS") + 1000 )); b0=$(rd "$SR" balance --id "$a")
  [ "$q" -gt 0 ] && [ "$mx" -le "$b0" ] || { echo "  ✗ buy_yt: quote $q, SR balance $b0"; FAIL=$((FAIL+1)); return 1; }
  inv "market.buy_yt" "$k" "$MARKET" buy_yt_exact_out --user "$a" --yt_out "$face" --max_sr_in "$mx" --deadline_ledger 0 \
    && trade "$d" "$k" "buy_${face}_yt_face(sr_spent)" "$q" "$q" "$(rd "$SR" balance --id "$a")" "$b0" "$a0"; }
sell_yt_sr(){ local d=$1 k=$2 yt=$3 a q b0 a0; a=$(addr "$k"); a0=$(apy)
  q=$(rd "$MARKET" quote_sell_yt --yt_in "$yt"); b0=$(rd "$SR" balance --id "$a")
  inv "market.sell_yt" "$k" "$MARKET" sell_yt_exact_in --user "$a" --yt_in "$yt" --min_sr_out "$(bps "$q" -"$SLIP_BPS")" --deadline_ledger 0 \
    && trade "$d" "$k" sell_yt_for_sr "$yt" "$q" "$b0" "$(rd "$SR" balance --id "$a")" "$a0"; }

day1(){
  echo "── day 1  (apy $(apy)%, TVL $(h "$(tvl)"))"
  lp_from_usdc "$(W c)" "$(u $C_LP)"                     # C: LP first, so the pool is deeper for everyone after
  split_all "$(W e)" "$(u $E_SPLIT)"                     # E: supplier. Split, sell 90 PT, keep YT + SR
  swap_pt_sr 1 "$(W e)" "$(u $E_SELL_PT)"
  buy_pt_usdc 1 "$(W a)" "$(u $A_PT)"                    # A: fixed-rate saver, holds PT to maturity
  sr_deposit "$(W b)" "$(u $B_SR)"                       # B: variable-rate saver, holds SR
  vault_deposit "$(W d)" "$(u $D_VAULT)"                 # D: Fixed-Rate Vault receipt, held to maturity
  echo "   after day 1: apy $(apy)%  reserves $(reserves)  TVL $(h "$(tvl)")"
}

day2(){
  echo "── day 2  (apy $(apy)%, TVL $(h "$(tvl)"))"
  lp_from_usdc "$(W j)" "$(u $J_LP)"                     # J: second LP, again before the buyers
  split_all "$(W f)" "$(u $F_SPLIT)"                     # F: supplier + YT trader
  swap_pt_sr 2 "$(W f)" "$(u $F_SELL_PT)"
  buy_pt_usdc 2 "$(W g)" "$(u $G_PT)"                    # G: active trader, sells half on day 3
  sr_deposit "$(W h)" "$(u $H_SR)"                       # H: rate trader, into PT with SR, out again on day 3
  swap_sr_pt 2 "$(W h)" "$(u $H_PT_SR)"
  buy_pt_usdc 2 "$(W i)" "$(u $I_PT)"                    # I: late fixed-rate saver
  buy_yt_sr 2 "$(W f)" "$(u $F_YT_FACE)"                 # F: small YT buy (cents, see tvl.md)
  echo "   after day 2: apy $(apy)%  reserves $(reserves)  TVL $(h "$(tvl)")"
}

day3(){
  echo "── day 3  (apy $(apy)%, TVL $(h "$(tvl)"))"
  local p
  p=$(rd "$PT" balance --id "$(addr "$(W g)")"); [ "$p" -gt 0 ] && sell_pt_usdc 3 "$(W g)" $(( p / 2 ))   # G takes half off (leaves TVL)
  p=$(rd "$PT" balance --id "$(addr "$(W h)")"); [ "$p" -gt 0 ] && swap_pt_sr 3 "$(W h)" "$p"            # H back to SR (stays TVL)
  sell_yt_sr 3 "$(W f)" "$(u $F_YT_FACE)"                                                                # F sells the YT it bought
  swap_pt_sr 3 "$(W e)" "$(u $E_SELL_MORE)"                                                              # E sells a little more
  echo "   after day 3: apy $(apy)%  reserves $(reserves)  TVL $(h "$(tvl)")"
}

report(){
  echo "── report ($NETWORK)  series expiry $(date -u -r "$(rd "$MARKET" expiry)" '+%F %R UTC')"
  echo "   TVL (sr.total_assets) $(h "$(tvl)") USDC   cap $(h "$(rd "$SR" deposit_cap)")   implied APY $(apy)%"
  echo "   pool reserves PT,SR $(reserves)   LP shares $(rd "$MARKET" total_shares)   treasury_earned $(rd "$MARKET" treasury_earned)"
  printf '   %-8s %12s %12s %12s %14s %14s\n' wallet USDC SR PT YT LP
  for k in "$MAKER" $(for p in a b c d e f g h i j; do W "$p"; done); do
    local ka; ka=$(addr "$k")
    printf '   %-8s %12s %12s %12s %14s %14s\n' "$k" "$(h "$(rd "$USDC" balance --id "$ka")")" "$(h "$(rd "$SR" balance --id "$ka")")" \
      "$(h "$(rd "$PT" balance --id "$ka")")" "$(h "$(rd "$YIELD" balance --id "$ka")")" "$(lp_shares "$ka")"
  done
  [ -f "$TRADES" ] && { echo "   trades:"; column -t -s $'\t' "$TRADES" | sed 's/^/     /'; }
  [ -f "$TXLOG" ] || return 0
  HORIZON="$HORIZON" TXLOG="$TXLOG" python3 - <<'PY'
import os, json, urllib.request, collections
H = os.environ["HORIZON"]; rows = [l.rstrip("\n").split("\t") for l in open(os.environ["TXLOG"]) if l.strip()]
agg = collections.defaultdict(list); fails = collections.Counter(); total = 0.0
for label, who, h, st in rows:
    if st != "ok" or len(h) != 64: fails[label] += 1; continue
    try: fee = int(json.load(urllib.request.urlopen(f"{H}/transactions/{h}", timeout=20))["fee_charged"]) / 1e7
    except Exception: fails[label + " (fee lookup)"] += 1; continue
    agg[label].append(fee); total += fee
print(f"   {'op':<24}{'n':>4}{'avg XLM':>11}{'max XLM':>11}{'sum XLM':>11}")
for k, v in sorted(agg.items()):
    print(f"   {k:<24}{len(v):>4}{sum(v)/len(v):>11.5f}{max(v):>11.5f}{sum(v):>11.5f}")
print(f"   total fees {total:.5f} XLM over {sum(len(v) for v in agg.values())} txs; failures {dict(fails) or 'none'}")
PY
}

# volume: the volume1.md plan on a Blend series. USERS wallets (PREFIX_v1..vN) each buy PT with
# TICKET USDC through the router and sell all of it straight back, strictly one at a time. Before each
# buy the pool must hold at least MIN_POOL_PT PT, so a buy never fails for lack of PT. MERGE=1 sends
# each wallet's USDC back to MAKER and merges it; MERGE=0 leaves the USDC with the user.
volume(){ local n="${USERS:-10}" minpt="${MIN_POOL_PT:-100}" i k a t b0 got u0 u1 vol=0 ptres c0
  echo "── volume: $n users x \$$TICKET on $NETWORK  (apy $(apy)%, pool $(reserves), cap $(h "$(rd "$SR" deposit_cap)"))"
  for i in $(seq 1 "$n"); do
    k="${PREFIX}_v$i"; ptres=$(reserves); ptres=${ptres%%,*}
    if [ "$ptres" -lt $(( minpt * 10000000 )) ]; then
      echo "  ✗ pool holds only $(h "$ptres") PT (< $minpt); someone still holds PT. Stopping before $k"; FAIL=$((FAIL+1)); break; fi
    t=$(u "$TICKET")
    open_wallet "$k" "$t" || { FAIL=$((FAIL+1)); continue; }
    a=$(addr "$k"); b0=$(rd "$PT" balance --id "$a"); u0=$(rd "$USDC" balance --id "$a")
    buy_pt_usdc V "$k" "$t" || continue
    got=$(( $(rd "$PT" balance --id "$a") - b0 ))
    sell_pt_usdc V "$k" "$got" || continue
    u1=$(rd "$USDC" balance --id "$a"); vol=$(( vol + t + u1 - (u0 - t) ))
    printf '   %s: bought %s PT with %s USDC, sold back for %s USDC; apy now %s%%\n' "$k" "$(h "$got")" "$(h "$t")" "$(h $(( u1 - (u0 - t) )))" "$(apy)"
    if [ "${MERGE:-1}" = 1 ]; then MERGE=1 exit_wallet "$k"; fi
  done
  python3 -c "print(f'   volume \${$vol/1e7:,.2f} USDC')"
  echo "   after: apy $(apy)%  pool $(reserves)  SR principal vs cap: total_assets $(h "$(tvl)") / cap $(h "$(rd "$SR" deposit_cap)")"; }

case "$PHASE" in
  volume) volume ;;
  fund) fund ;; cap) cap ;; seed) seed ;; day1) day1 ;; day2) day2 ;; day3) day3 ;; report) report ;; exit) exit_all ;; mfund) mfund ;; mday1) mday1 ;; mday2) mday2 ;; mday3) mday3 ;;
  all) fund && cap && seed && day1 && day2 && day3; report ;;
  *) echo "phase: fund | cap | seed | day1 | day2 | day3 | report | all | exit | mfund | mday1 | mday2 | mday3"; exit 1 ;;
esac
echo "── $PHASE done: ok=$OK fail=$FAIL"
