#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────────────────────────
# pol_cycle.sh: seed protocol-owned liquidity (POL) on one SR series, cycle small trades through it
# from a few team wallets, then unwind everything back to USDC and report what it cost.
#
# TEAM-RUN ACTIVITY. Every wallet this script touches is ours and is funded from MAKER. The trades
# are real and land on chain, but they are not users and not demand. Describe the result as
# "protocol-owned liquidity plus team market-making", never as organic usage, TVL growth or
# traction. All trader wallets trace back to MAKER on any explorer in one click.
#
# Why it is cheap: MAKER is the only LP and the treasury, so the 80% LP share and the 20% treasury
# share of every swap fee come back to us. Capital is conserved except dust; what is actually spent
# is network fees. `report` proves that from chain state rather than asserting it.
#
# Only MAKER ever touches Blend (one deposit at setup, one redeem at unwind). The cycle stays in
# SR / PT / YT, so traders need no USDC and no USDC trustline, only a PT trustline.
#
# Usage (from contract/spield):
#   STATE=path/to/series.state ./scripts/pol_cycle.sh setup     # deposit, split, LP, fund traders
#   STATE=... ROUNDS=10 ./scripts/pol_cycle.sh cycle             # 4 swaps per round
#   STATE=... ./scripts/pol_cycle.sh unwind                      # everything back to MAKER's USDC
#   STATE=... ./scripts/pol_cycle.sh report                      # fees per op, capital delta
#   STATE=... ./scripts/pol_cycle.sh all                         # the four in order
#
# Mainnet: NETWORK=mainnet CONFIRM_MAINNET=yes, traders must exist or CREATE_TRADERS=1 (MAKER
# creates them with TRADER_XLM). Expired series refuse every swap (`SeriesExpired`), so check the
# series expiry first.
# ─────────────────────────────────────────────────────────────────────────────────────────────────
set -uo pipefail
cd "$(dirname "$0")/.."

PHASE="${1:-all}"
NETWORK="${NETWORK:-testnet}"
STATE="${STATE:?set STATE to the series state file}"
MAKER="${MAKER:-alice425}"
read -r -a TRADERS <<< "${TRADERS:-pol_t1 pol_t2}"
ROUNDS="${ROUNDS:-5}"
PAUSE="${PAUSE:-1}"
LOG_DIR="${LOG_DIR:-$(dirname "$STATE")}"
TXLOG="$LOG_DIR/pol_cycle.$NETWORK.txlog"      # label  account  hash  status
SNAP="$LOG_DIR/pol_cycle.$NETWORK.snapshot"    # MAKER USDC before setup

# Sizes, 7-decimal base units. Defaults are the 50 USDC plan.
SEED_USDC="${SEED_USDC:-500000000}"     # 50 USDC into SR
TRADER_SR="${TRADER_SR:-50000000}"      # 5 SR float per trader
BUY_PT_SR="${BUY_PT_SR:-10000000}"      # 1 SR per PT buy
BUY_YT="${BUY_YT:-20000000}"            # 2 YT per YT buy
SLIP_BPS="${SLIP_BPS:-100}"             # 1% bound on every trade

case "$NETWORK" in
  mainnet)
    [ "${CONFIRM_MAINNET:-}" = "yes" ] || { echo "Refusing mainnet without CONFIRM_MAINNET=yes"; exit 1; }
    NET=(--network-passphrase "Public Global Stellar Network ; September 2015" --rpc-url "${RPC_URL:-https://mainnet.sorobanrpc.com}")
    HORIZON="https://horizon.stellar.org"; FEE="${FEE:-10000}" ;;
  *)
    NET=(--network testnet); HORIZON="https://horizon-testnet.stellar.org"; FEE="${FEE:-100}" ;;
esac

g(){ grep -m1 "^$1=" "$STATE" | cut -d= -f2- | tr -d "'\""; }
SR=$(g SR); YIELD=$(g YIELD); MARKET=$(g SRMARKET); PT=$(g PT_SAC); USDC=$(g USDC_SAC); PT_ASSET=$(g PT_ASSET_ID)
for v in SR YIELD MARKET PT USDC PT_ASSET; do [ -n "${!v}" ] || { echo "STATE is missing $v"; exit 1; }; done
addr(){ stellar keys address "$1"; }
M=$(addr "$MAKER")

OK=0; FAIL=0
# inv <label> <source-key> <contract> <fn> [args...]: submit, one retry on transport errors only.
inv(){
  local label="$1" who="$2" cid="$3"; shift 3
  local out rc n=0 hash
  while :; do
    out=$(stellar contract invoke --id "$cid" --source-account "$who" "${NET[@]}" --inclusion-fee "$FEE" --send=yes -- "$@" 2>&1); rc=$?
    [ $rc -eq 0 ] && break
    printf '%s' "$out" | grep -qE 'Error\(Contract, #[0-9]+\)|#[0-9]+' && break   # a contract refusal is final
    n=$((n+1)); [ $n -ge 2 ] && break; sleep 4
  done
  hash=$(printf '%s' "$out" | grep -oE '[0-9a-f]{64}' | tail -1)
  if [ $rc -eq 0 ]; then
    OK=$((OK+1)); printf '%s\t%s\t%s\tok\n' "$label" "$who" "${hash:-?}" >> "$TXLOG"
    printf '  ✓ %-18s %-10s %s\n' "$label" "$who" "$(printf '%s' "$out" | tail -1 | cut -c1-40)"
  else
    FAIL=$((FAIL+1)); printf '%s\t%s\t%s\tfail\n' "$label" "$who" "${hash:-none}" >> "$TXLOG"
    printf '  ✗ %-18s %-10s %s\n' "$label" "$who" "$(printf '%s' "$out" | grep -oE 'Error\([^)]*\)|#[0-9]+' | head -1)"
  fi
  sleep "$PAUSE"
  return $rc
}
# rd <contract> <fn> [args...]: simulation only, prints an integer (0 on failure).
rd(){ local v; v=$(stellar contract invoke --id "$1" --source-account "$MAKER" "${NET[@]}" --send=no -- "${@:2}" 2>/dev/null | tail -1 | tr -d '"[] '); v="${v%%,*}"; case "$v" in ''|*[!0-9-]*) echo 0;; *) echo "$v";; esac; }
lp_shares(){ stellar contract invoke --id "$MARKET" --source-account "$MAKER" "${NET[@]}" --send=no -- lp_position --lp "$1" 2>/dev/null | tail -1 | tr -d '"[] ' | cut -d, -f1; }
bps(){ echo $(( $1 * (10000 + $2) / 10000 )); }    # bps <x> <+/-bps>
h(){ python3 -c "print(f'{int(\"$1\")/1e7:,.4f}')"; }

account_exists(){ curl -s -o /dev/null -w '%{http_code}' "$HORIZON/accounts/$1" | grep -q 200; }

setup(){
  echo "── setup on $NETWORK: series expiry $(date -u -r "$(rd "$MARKET" expiry)" '+%F %R UTC')"
  local usdc0; usdc0=$(rd "$USDC" balance --id "$M")
  [ -f "$SNAP" ] || echo "$usdc0" > "$SNAP"
  echo "   MAKER $MAKER USDC $(h "$usdc0")"
  [ "$usdc0" -ge "$SEED_USDC" ] || { echo "MAKER needs $(h "$SEED_USDC") USDC"; exit 1; }

  for t in "${TRADERS[@]}"; do
    if ! stellar keys address "$t" >/dev/null 2>&1; then stellar keys generate "$t" >/dev/null; fi
    local ta; ta=$(addr "$t")
    if ! account_exists "$ta"; then
      if [ "$NETWORK" = "testnet" ]; then stellar keys fund "$t" --network testnet >/dev/null 2>&1
      elif [ "${CREATE_TRADERS:-0}" = "1" ]; then
        stellar tx new create-account --source-account "$MAKER" --destination "$ta" \
          --starting-balance "${TRADER_XLM:-25000000}" "${NET[@]}" --inclusion-fee "$FEE" >/dev/null || exit 1
      else echo "Trader $t ($ta) does not exist on $NETWORK. Fund it or set CREATE_TRADERS=1."; exit 1; fi
    fi
    if ! curl -s "$HORIZON/accounts/$ta" | grep -q "\"asset_code\": \"${PT_ASSET%%:*}\""; then
      stellar tx new change-trust --source-account "$t" --line "$PT_ASSET" "${NET[@]}" --inclusion-fee "$FEE" >/dev/null \
        && echo "   ✓ PT trustline for $t" || echo "   ✗ PT trustline for $t"
    fi
  done

  inv "sr.deposit" "$MAKER" "$SR" deposit --from "$M" --receiver "$M" --amount "$SEED_USDC" \
      --min_shares_out "$(bps "$(rd "$SR" preview_deposit --amount "$SEED_USDC")" -50)" || exit 1
  local sr_all float rest half
  sr_all=$(rd "$SR" balance --id "$M")
  float=$(( TRADER_SR * ${#TRADERS[@]} ))
  rest=$(( sr_all - float )); half=$(( rest / 2 ))
  inv "yield.mint_py" "$MAKER" "$YIELD" mint_py --from "$M" --receiver "$M" --sr_in "$half" || exit 1
  local pt; pt=$(rd "$PT" balance --id "$M")
  local sr_lp=$(( $(rd "$SR" balance --id "$M") - float ))
  if [ "$(rd "$MARKET" total_shares)" = "0" ]; then
    inv "market.add_liq" "$MAKER" "$MARKET" add_liquidity --lp "$M" --pt_in "$pt" --sr_in "$sr_lp" --min_shares 0 || exit 1
  else
    # A pool with liquidity already in it: add at its ratio with an explicit floor (`tofix.md` #26c).
    inv "market.add_liq" "$MAKER" "$MARKET" add_liquidity --lp "$M" --pt_in "$pt" --sr_in "$sr_lp" --min_shares 1 || exit 1
  fi
  for t in "${TRADERS[@]}"; do
    inv "sr.transfer→t" "$MAKER" "$SR" transfer --from "$M" --to "$(addr "$t")" --amount "$TRADER_SR"
  done
  echo "   reserves $(stellar contract invoke --id "$MARKET" --source-account "$MAKER" "${NET[@]}" --send=no -- reserves 2>/dev/null | tail -1)  implied APY $(rd "$MARKET" implied_apy)"
}

cycle(){
  local n=${#TRADERS[@]}
  for r in $(seq 1 "$ROUNDS"); do
    local A="${TRADERS[$(( r % n ))]}" B="${TRADERS[$(( (r+1) % n ))]}"
    local a b; a=$(addr "$A"); b=$(addr "$B")
    echo "── round $r/$ROUNDS  (A=$A  B=$B)  apy=$(rd "$MARKET" implied_apy)"

    # 1. A buys PT with a fixed slice of SR.
    local s=$BUY_PT_SR sa; sa=$(rd "$SR" balance --id "$a"); [ "$s" -gt $(( sa / 2 )) ] && s=$(( sa / 2 ))
    [ "$s" -gt 100000 ] && inv "buy_pt" "$A" "$MARKET" swap_exact_sr_for_pt --trader "$a" --sr_in "$s" \
        --min_pt_out "$(bps "$(rd "$MARKET" quote_buy_pt --sr_in "$s")" -"$SLIP_BPS")" --deadline_ledger 0

    # 2. B buys YT. buy_yt pulls max_sr_in and refunds, so the bound must also fit B's balance.
    local q mx sb; q=$(rd "$MARKET" quote_buy_yt --yt_out "$BUY_YT"); mx=$(( $(bps "$q" "$SLIP_BPS") + 1000 ))
    sb=$(rd "$SR" balance --id "$b")
    [ "$q" -gt 0 ] && [ "$mx" -le "$sb" ] && inv "buy_yt" "$B" "$MARKET" buy_yt_exact_out --user "$b" \
        --yt_out "$BUY_YT" --max_sr_in "$mx" --deadline_ledger 0

    # 3. A sells all its PT back.
    local p; p=$(rd "$PT" balance --id "$a")
    [ "$p" -gt 100000 ] && inv "sell_pt" "$A" "$MARKET" swap_exact_pt_for_sr --trader "$a" --pt_in "$p" \
        --min_sr_out "$(bps "$(rd "$MARKET" quote_sell_pt --pt_in "$p")" -"$SLIP_BPS")" --deadline_ledger 0

    # 4. B sells all its YT back.
    local y; y=$(rd "$YIELD" balance --id "$b")
    [ "$y" -gt 100000 ] && inv "sell_yt" "$B" "$MARKET" sell_yt_exact_in --user "$b" --yt_in "$y" \
        --min_sr_out "$(bps "$(rd "$MARKET" quote_sell_yt --yt_in "$y")" -"$SLIP_BPS")" --deadline_ledger 0
  done
  echo "── cycle done: ok=$OK fail=$FAIL"
}

unwind(){
  echo "── unwind: traders → MAKER, remove liquidity, recombine, redeem"
  for t in "${TRADERS[@]}"; do
    local ta v; ta=$(addr "$t")
    v=$(rd "$PT" balance --id "$ta");    [ "$v" -gt 0 ] && inv "pt.transfer→M" "$t" "$PT" transfer --from "$ta" --to "$M" --amount "$v"
    v=$(rd "$YIELD" balance --id "$ta"); [ "$v" -gt 0 ] && inv "yt.transfer→M" "$t" "$YIELD" transfer --from "$ta" --to "$M" --amount "$v"
    v=$(rd "$SR" balance --id "$ta");    [ "$v" -gt 0 ] && inv "sr.transfer→M" "$t" "$SR" transfer --from "$ta" --to "$M" --amount "$v"
  done
  local sh; sh=$(lp_shares "$M")
  [ "${sh:-0}" -gt 0 ] && inv "market.remove_liq" "$MAKER" "$MARKET" remove_liquidity --lp "$M" --shares "$sh" --min_pt_out 0 --min_sr_out 0
  local pt yt mn; pt=$(rd "$PT" balance --id "$M"); yt=$(rd "$YIELD" balance --id "$M")
  mn=$pt; [ "$yt" -lt "$mn" ] && mn=$yt
  [ "$mn" -gt 0 ] && inv "yield.redeem_py" "$MAKER" "$YIELD" redeem_py --from "$M" --receiver "$M" --py_amount "$mn"
  local s; s=$(rd "$SR" balance --id "$M")
  [ "$s" -gt 0 ] && inv "sr.redeem" "$MAKER" "$SR" redeem --from "$M" --receiver "$M" --shares "$s" \
      --min_underlying_out "$(bps "$(rd "$SR" preview_redeem --shares "$s")" -50)"
}

report(){
  echo "── report ($NETWORK)"
  local usdc0 usdc1; usdc0=$(cat "$SNAP" 2>/dev/null || echo 0); usdc1=$(rd "$USDC" balance --id "$M")
  echo "   MAKER USDC before setup $(h "$usdc0")   now $(h "$usdc1")   delta $(h $(( usdc1 - usdc0 )))"
  for w in "$MAKER" "${TRADERS[@]}"; do
    local wa; wa=$(addr "$w")
    echo "   $w  SR $(h "$(rd "$SR" balance --id "$wa")")  PT $(h "$(rd "$PT" balance --id "$wa")")  YT $(h "$(rd "$YIELD" balance --id "$wa")")  LP $(lp_shares "$wa")"
  done
  echo "   pool reserves $(stellar contract invoke --id "$MARKET" --source-account "$MAKER" "${NET[@]}" --send=no -- reserves 2>/dev/null | tail -1)  treasury_earned $(rd "$MARKET" treasury_earned)"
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
print(f"   {'op':<20}{'n':>4}{'avg XLM':>11}{'max XLM':>11}{'sum XLM':>11}")
for k, v in sorted(agg.items()):
    print(f"   {k:<20}{len(v):>4}{sum(v)/len(v):>11.5f}{max(v):>11.5f}{sum(v):>11.5f}")
print(f"   total fees {total:.5f} XLM over {sum(len(v) for v in agg.values())} txs; failures {dict(fails) or 'none'}")
PY
}

case "$PHASE" in
  setup) setup ;; cycle) cycle ;; unwind) unwind ;; report) report ;;
  all) setup && cycle && unwind; report ;;
  *) echo "phase: setup | cycle | unwind | report | all"; exit 1 ;;
esac
