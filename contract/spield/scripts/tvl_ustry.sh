#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────────────────────────
# tvl_ustry.sh: the minimal market-only TVL plan on a USTRY series (tvl3.md).
#
# TEAM-RUN ACTIVITY. Every wallet is ours and is funded by MAKER, which any explorer shows in one
# click. The USTRY parked in the series and pool is real TVL; the wallets and their trades are not
# users and not organic volume. Report them as team-owned.
#
# Shape: MAKER's pool seed (done by deploy_ustry_market.mjs) + a FLOAT of two TICKET lanes.
# Wallets only trade in the market: buy PT, buy YT, sell PT, sell YT, all in USTRY. No receipts,
# no splitting by wallets. Each PT buyer is paired with a YT buyer of the same face, which puts the
# PT straight back into the pool, so the rate returns to where it started after every pair.
#
#   day1: A+B, C+D open                       (float fully out: TVL = seed + 2 tickets)
#   day2: A+B close, USTRY back to MAKER; E+F open with it
#   day3: C+D close; G+H open
#   day4: E+F close; I+J open                 (G+H and I+J hold to maturity)
#   exit: after maturity (or any time), everything back to MAKER, wallets merged
#
# Usage (from contract/spield):
#   SERIES_REC=../../frontend/src/lib/ustry-v2-testnet-tvl.json \
#   MARKET_REC=../../frontend/src/lib/ustry-market-testnet-tvl.json ./scripts/tvl_ustry.sh day1
# Mainnet: NETWORK=mainnet CONFIRM_MAINNET=yes MAKER=<funding key> WALLET_XLM=3 …
# ─────────────────────────────────────────────────────────────────────────────────────────────────
set -uo pipefail
cd "$(dirname "$0")/.."

PHASE="${1:-report}"
NETWORK="${NETWORK:-testnet}"
MAKER="${MAKER:-alice425}"
PREFIX="${PREFIX:-ustvl}"
PAUSE="${PAUSE:-1}"
SLIP_BPS="${SLIP_BPS:-100}"
TICKET_USD="${TICKET_USD:-25}"        # each PT buy, in USD (converted to USTRY at the series NAV)
YT_FUND_USD="${YT_FUND_USD:-0.25}"    # sent to each YT buyer; a 25-face YT costs about $0.07
SERIES_REC="${SERIES_REC:?set SERIES_REC to the ustry-v2-<network>-<label>.json record}"
MARKET_REC="${MARKET_REC:?set MARKET_REC to the ustry-market-<network>-<label>.json record}"
LOG_DIR="${LOG_DIR:-scripts}"
TXLOG="$LOG_DIR/tvl_ustry.$NETWORK.$PREFIX.txlog"
TRADES="$LOG_DIR/tvl_ustry.$NETWORK.$PREFIX.trades.tsv"

case "$NETWORK" in
  mainnet)
    [ "${CONFIRM_MAINNET:-}" = "yes" ] || { echo "Refusing mainnet without CONFIRM_MAINNET=yes"; exit 1; }
    NET=(--network-passphrase "Public Global Stellar Network ; September 2015" --rpc-url "${RPC_URL:-https://mainnet.sorobanrpc.com}")
    HORIZON="https://horizon.stellar.org"; FEE="${FEE:-10000}"
    USTRY_ASSET="USTRY:GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC" ;;   # the genuine one; copycats exist
  *)
    NET=(--network testnet); HORIZON="https://horizon-testnet.stellar.org"; FEE="${FEE:-100}"
    USTRY_ASSET="USTRY:GC3CW7EDYRTWQ635VDIGY6S4ZUF5L6TQ7AA4MWS7LEQDBLUSZXV7UPS4" ;;  # Etherfuse sandbox
esac

j(){ python3 -c "import json,sys;print(json.load(open(sys.argv[1]))[sys.argv[2]])" "$1" "$2"; }
SERIES=$(j "$SERIES_REC" series); PT=$(j "$SERIES_REC" pt); YT=$(j "$SERIES_REC" yt); ASSET=$(j "$SERIES_REC" asset)
MARKET=$(j "$MARKET_REC" market)
EXPIRY=$(j "$SERIES_REC" expiry)          # the series is the source of truth for maturity
addr(){ stellar keys address "$1"; }
M=$(addr "$MAKER")
W(){ echo "${PREFIX}_$1"; }
h(){ python3 -c "print(f'{int(\"$1\")/1e7:,.4f}')"; }
bps(){ python3 -c "print(int($1) * (10000 + int('$2')) // 10000)"; }

OK=0; FAIL=0; LAST_OUT=""
inv(){  # inv <label> <source-key> <contract> <fn> [args...]; never resends a tx that may have landed
  local label="$1" who="$2" cid="$3"; shift 3
  local out rc n=0 hash
  while :; do
    out=$(stellar contract invoke --id "$cid" --source-account "$who" "${NET[@]}" --inclusion-fee "$FEE" --send=yes -- "$@" 2>&1); rc=$?
    hash=$(printf '%s' "$out" | grep -oE '[0-9a-f]{64}' | tail -1); LAST_OUT="$out"
    [ $rc -eq 0 ] && break
    printf '%s' "$out" | grep -qE 'Error\(Contract, #[0-9]+\)' && break
    if [ -n "$hash" ]; then sleep 6
      curl -s "$HORIZON/transactions/$hash" | grep -q '"successful": true' && { rc=0; break; }; fi
    n=$((n+1)); [ $n -ge 2 ] && break; sleep 4
  done
  if [ $rc -eq 0 ]; then OK=$((OK+1)); printf '%s\t%s\t%s\tok\n' "$label" "$who" "${hash:-?}" >> "$TXLOG"; printf '  ✓ %-24s %s\n' "$label" "$who"
  else FAIL=$((FAIL+1)); printf '%s\t%s\t%s\tfail\n' "$label" "$who" "${hash:-none}" >> "$TXLOG"
    printf '  ✗ %-24s %s %s\n' "$label" "$who" "$(printf '%s' "$out" | grep -oE 'Error\([^)]*\)' | head -1)"; fi
  sleep "$PAUSE"; return $rc
}
rd(){ local v; v=$(stellar contract invoke --id "$1" --source-account "$MAKER" "${NET[@]}" --send=no -- "${@:2}" 2>/dev/null | tail -1 | tr -d '"[] '); v="${v%%,*}"; case "$v" in ''|*[!0-9-]*) echo 0;; *) echo "$v";; esac; }
state_field(){ stellar contract invoke --id "$SERIES" --source-account "$MAKER" "${NET[@]}" --send=no -- state 2>/dev/null | tail -1 | python3 -c "import json,sys;d=json.load(sys.stdin);print(d['$1']['price'] if isinstance(d['$1'],dict) else d['$1'])"; }
status_field(){ stellar contract invoke --id "$SERIES" --source-account "$MAKER" "${NET[@]}" --send=no -- status 2>/dev/null | tail -1 | python3 -c "import json,sys;print(json.load(sys.stdin).get('$1'))"; }
nav(){ state_field high_water; }                                      # USD per USTRY, 8 decimals
usd2ustry(){ python3 -c "print(int(float('$1')*1e7*1e8/int('$(nav)')))"; }   # USD → USTRY base units
reserves(){ stellar contract invoke --id "$MARKET" --source-account "$MAKER" "${NET[@]}" --send=no -- reserves 2>/dev/null | tail -1 | tr -d '"[] '; }
apy(){ python3 -c "print(f'{int(\"$(rd "$MARKET" implied_apy)\")/1e10:.3f}')"; }
tvl_ustry(){ echo $(( $(rd "$ASSET" balance --id "$SERIES") + $(rd "$ASSET" balance --id "$MARKET") )); }
tvl_usd(){ python3 -c "print(f'{$(tvl_ustry)/1e7*int(\"$(nav)\")/1e8:,.2f}')"; }
account_exists(){ curl -s -o /dev/null -w '%{http_code}' "$HORIZON/accounts/$1" | grep -q 200; }
has_line(){ curl -s "$HORIZON/accounts/$1" | grep -q "\"asset_code\": \"USTRY\""; }

trade(){ # trade <day> <who> <action> <in> <quote> <before> <after> <apy-before>
  local got=$(( $7 - $6 ))
  [ -f "$TRADES" ] || printf 'day\twho\taction\tin\tquoted_out\tgot_out\tapy_before\tapy_after\ttvl_usd\tpt_res,ustry_res\n' > "$TRADES"
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$(h "$4")" "$(h "$5")" "$(h "$got")" "$8" "$(apy)" "$(tvl_usd)" "$(reserves)" >> "$TRADES"
}
buy_pt(){ local d=$1 k=$2 amt=$3 a q b0 a0; a=$(addr "$k"); a0=$(apy)
  q=$(rd "$MARKET" quote_buy_pt --asset_in "$amt"); b0=$(rd "$PT" balance --id "$a")
  inv "market.buy_pt" "$k" "$MARKET" swap_exact_asset_for_pt --trader "$a" --asset_in "$amt" --min_pt_out "$(bps "$q" -"$SLIP_BPS")" --deadline_ledger 0 \
    && trade "$d" "$k" buy_pt "$amt" "$q" "$b0" "$(rd "$PT" balance --id "$a")" "$a0"; }
buy_yt(){ local d=$1 k=$2 face=$3 a q b0 a0; a=$(addr "$k"); a0=$(apy)
  q=$(rd "$MARKET" quote_buy_yt --yt_out "$face"); b0=$(rd "$ASSET" balance --id "$a")
  [ "$q" -gt 0 ] || { echo "  ✗ buy_yt quote 0 (NAV stale? check yt_entry_open)"; FAIL=$((FAIL+1)); return 1; }
  inv "market.buy_yt" "$k" "$MARKET" buy_yt_exact_out --user "$a" --yt_out "$face" --max_asset_in "$(bps "$q" "$SLIP_BPS")" --deadline_ledger 0 \
    && trade "$d" "$k" "buy_yt(face $(h "$face"); USTRY spent)" "$q" "$q" "$(rd "$ASSET" balance --id "$a")" "$b0" "$a0"; }
sell_pt(){ local d=$1 k=$2 pt=$3 a q b0 a0; a=$(addr "$k"); a0=$(apy)
  q=$(rd "$MARKET" quote_sell_pt --pt_in "$pt"); b0=$(rd "$ASSET" balance --id "$a")
  inv "market.sell_pt" "$k" "$MARKET" swap_exact_pt_for_asset --trader "$a" --pt_in "$pt" --min_asset_out "$(bps "$q" -"$SLIP_BPS")" --deadline_ledger 0 \
    && trade "$d" "$k" sell_pt "$pt" "$q" "$b0" "$(rd "$ASSET" balance --id "$a")" "$a0"; }
sell_yt(){ local d=$1 k=$2 yt=$3 a q b0 a0; a=$(addr "$k"); a0=$(apy)
  q=$(rd "$MARKET" quote_sell_yt --yt_in "$yt"); b0=$(rd "$ASSET" balance --id "$a")
  inv "market.sell_yt" "$k" "$MARKET" sell_yt_exact_in --user "$a" --yt_in "$yt" --min_asset_out "$(bps "$q" -"$SLIP_BPS")" --deadline_ledger 0 \
    && trade "$d" "$k" sell_yt "$yt" "$q" "$b0" "$(rd "$ASSET" balance --id "$a")" "$a0"; }

open_wallet(){ local k=$1 amt=$2 ka have
  stellar keys address "$k" >/dev/null 2>&1 || stellar keys generate "$k" >/dev/null
  ka=$(addr "$k")
  if ! account_exists "$ka"; then
    if [ "$NETWORK" = "testnet" ]; then stellar keys fund "$k" --network testnet >/dev/null 2>&1
    else stellar tx new create-account --source-account "$MAKER" --destination "$ka" --starting-balance "$(( ${WALLET_XLM:-3} * 10000000 ))" "${NET[@]}" --inclusion-fee "$FEE" >/dev/null || return 1; fi
  fi
  has_line "$ka" || stellar tx new change-trust --source-account "$k" --line "$USTRY_ASSET" "${NET[@]}" --inclusion-fee "$FEE" >/dev/null || { echo "  ✗ USTRY trustline for $k"; return 1; }
  have=$(rd "$ASSET" balance --id "$ka")
  [ "$have" -lt "$amt" ] && inv "ustry.maker→${k}" "$MAKER" "$ASSET" transfer --from "$M" --to "$ka" --amount $(( amt - have ))
  return 0
}
# pair <day> <pt-buyer letter> <yt-buyer letter>: open both, buy PT with one ticket, buy the same YT face.
pair(){ local d=$1 pb; pb=$(W "$2"); local yb; yb=$(W "$3"); local t y a b0 got
  # YT buys need a fresh, non-drawdown NAV. Check before the PT half, so a stale feed never leaves a
  # PT buy without its YT pair (the pool would stay unbalanced until the feed recovers).
  stellar contract invoke --id "$MARKET" --source-account "$MAKER" "${NET[@]}" --send=no -- yt_entry_open 2>/dev/null | grep -q true \
    || { echo "  ✗ yt_entry_open is false (NAV stale or below high-water); pair $2+$3 skipped, run this day again later"; FAIL=$((FAIL+1)); return 1; }
  t=$(usd2ustry "$TICKET_USD"); y=$(usd2ustry "$YT_FUND_USD")
  open_wallet "$pb" "$t" && open_wallet "$yb" "$y" || return 1
  a=$(addr "$pb"); b0=$(rd "$PT" balance --id "$a")
  buy_pt "$d" "$pb" "$t" || return 1
  got=$(( $(rd "$PT" balance --id "$a") - b0 ))
  buy_yt "$d" "$yb" "$got"
}
# close_wallet <key>: before expiry sell PT/YT; after expiry redeem PT and claim YT yield. Then all
# USTRY to MAKER, trustline removed, account merged (its XLM goes back to MAKER).
close_wallet(){ local d=$1 k=$2 a p y c u expired=0
  a=$(addr "$k" 2>/dev/null) || { echo "   $k never opened"; return 0; }
  account_exists "$a" || { echo "   $k already closed"; return 0; }
  [ "$(date +%s)" -ge "$EXPIRY" ] && expired=1
  p=$(rd "$PT" balance --id "$a"); y=$(rd "$YT" balance --id "$a")
  if [ "$expired" = 0 ]; then
    [ "$p" -gt 0 ] && sell_pt "$d" "$k" "$p"
    [ "$y" -gt 0 ] && sell_yt "$d" "$k" "$y"
  else
    [ "$p" -gt 0 ] && inv "series.redeem" "$k" "$SERIES" redeem --owner "$a" --face "$p" --min_tokens 0
    # After finalization YT is worth only its accrued yield. Burning settles that yield into the
    # holding (claimed just below) and clears the balance, so the account can be merged.
    [ "$y" -gt 0 ] && inv "yt.burn" "$k" "$YT" burn --from "$a" --amount "$y"
  fi
  c=$(rd "$SERIES" claim_yield --owner "$a"); [ "$c" -gt 0 ] && inv "series.claim_yield" "$k" "$SERIES" claim_yield --owner "$a"
  u=$(rd "$ASSET" balance --id "$a"); [ "$u" -gt 0 ] && inv "ustry.${k}→maker" "$k" "$ASSET" transfer --from "$a" --to "$M" --amount "$u"
  if [ "$(rd "$PT" balance --id "$a")" = "0" ] && [ "$(rd "$YT" balance --id "$a")" = "0" ] && [ "$(rd "$ASSET" balance --id "$a")" = "0" ]; then
    stellar tx new change-trust --source-account "$k" --line "$USTRY_ASSET" --limit 0 "${NET[@]}" --inclusion-fee "$FEE" >/dev/null \
      && stellar tx new account-merge --source-account "$k" --account "$M" "${NET[@]}" --inclusion-fee "$FEE" >/dev/null \
      && echo "  ✓ closed $k (merged into MAKER)" || echo "  ✗ could not merge $k"
  else echo "   $k still holds PT/YT dust; not merging"; fi
}

head_line(){ echo "── $1  (NAV \$$(python3 -c "print(int('$(nav)')/1e8)"), apy $(apy)%, TVL \$$(tvl_usd), pool $(reserves))"; }
day1(){ head_line "day 1"; pair 1 a b; pair 1 c d; echo "   after: apy $(apy)%  TVL \$$(tvl_usd)"; }
day2(){ head_line "day 2"; close_wallet 2 "$(W a)"; close_wallet 2 "$(W b)"; pair 2 e f; echo "   after: apy $(apy)%  TVL \$$(tvl_usd)"; }
day3(){ head_line "day 3"; close_wallet 3 "$(W c)"; close_wallet 3 "$(W d)"; pair 3 g h; echo "   after: apy $(apy)%  TVL \$$(tvl_usd)"; }
day4(){ head_line "day 4"; close_wallet 4 "$(W e)"; close_wallet 4 "$(W f)"; pair 4 i j; echo "   after: apy $(apy)%  TVL \$$(tvl_usd)"; }
exit_all(){ head_line "exit"; local u0; u0=$(rd "$ASSET" balance --id "$M")
  # After expiry the series must be finalized before PT redeems (the keeper normally does this).
  # Finalizing needs a NAV sample from after expiry (RedStone prints every ~12 h), or the grace
  # period to pass. Until then PT cannot redeem (#3), so stop rather than half-exit.
  if [ "$(date +%s)" -ge "$EXPIRY" ] && [ "$(state_field finalized)" != "True" ]; then
    inv "series.sync" "$MAKER" "$SERIES" sync >/dev/null
    if [ "$(status_field finalizable)" = "True" ]; then inv "series.finalize" "$MAKER" "$SERIES" finalize || return 1
    else echo "   series expired but is not finalizable yet: it needs a NAV print after expiry (or the grace period to end)."
         echo "   The keeper finalizes as soon as it can. Run exit again after that; nothing was changed."; return 1; fi
  fi
  for p in a b c d e f g h i j; do close_wallet X "$(W "$p")"; done
  echo "   MAKER USTRY $(h "$u0") → $(h "$(rd "$ASSET" balance --id "$M")")   TVL now \$$(tvl_usd)"; }
report(){
  head_line "report ($NETWORK, expiry $(date -u -r "$EXPIRY" '+%F %R UTC'))"
  echo "   series USTRY $(h "$(rd "$ASSET" balance --id "$SERIES")")  market USTRY $(h "$(rd "$ASSET" balance --id "$MARKET")")  split_cap $(h "$(rd "$SERIES" split_cap)")  backing $(h "$(state_field backing)")"
  printf '   %-10s %12s %12s %12s\n' wallet USTRY PT YT
  for k in "$MAKER" $(for p in a b c d e f g h i j; do W "$p"; done); do
    local ka; ka=$(addr "$k" 2>/dev/null) || continue; account_exists "$ka" || { printf '   %-10s %s\n' "$k" "(closed)"; continue; }
    printf '   %-10s %12s %12s %12s\n' "$k" "$(h "$(rd "$ASSET" balance --id "$ka")")" "$(h "$(rd "$PT" balance --id "$ka")")" "$(h "$(rd "$YT" balance --id "$ka")")"
  done
  [ -f "$TRADES" ] && { echo "   trades:"; column -t -s $'\t' "$TRADES" | sed 's/^/     /'; }
  [ -f "$TXLOG" ] && HORIZON="$HORIZON" TXLOG="$TXLOG" python3 - <<'PY'
import os, json, urllib.request, collections
H=os.environ["HORIZON"]; rows=[l.rstrip("\n").split("\t") for l in open(os.environ["TXLOG"]) if l.strip()]
agg=collections.defaultdict(list); fails=collections.Counter(); total=0.0
for label, who, h, st in rows:
    if st!="ok" or len(h)!=64: fails[label]+=1; continue
    try: fee=int(json.load(urllib.request.urlopen(f"{H}/transactions/{h}",timeout=20))["fee_charged"])/1e7
    except Exception: fails[label+" (fee lookup)"]+=1; continue
    agg[label.split('.')[0]+'.'+label.split('.')[1].split('→')[0]].append(fee); total+=fee
print(f"   {'op':<24}{'n':>4}{'avg XLM':>11}{'sum XLM':>11}")
for k,v in sorted(agg.items()): print(f"   {k:<24}{len(v):>4}{sum(v)/len(v):>11.5f}{sum(v):>11.5f}")
print(f"   total fees {total:.5f} XLM over {sum(len(v) for v in agg.values())} txs; failures {dict(fails) or 'none'}")
PY
}

# volume: the volume1.md plan. USERS wallets (PREFIX_v1..vN) each do exactly one PT buy of TICKET_USD
# and sell all of that PT straight back, strictly one at a time. Before each buy the pool must hold at
# least MIN_POOL_PT PT (i.e. it is back near its seed), so a buy can never fail for lack of PT.
# MERGE=1 (default) sends each wallet's USTRY back to MAKER and merges it after its sell; MERGE=0
# leaves the USTRY with the user (the mainnet case, where users return it later by hand).
volume(){ local n="${USERS:-10}" minpt="${MIN_POOL_PT:-100}" i k a t b0 got u0 u1 vol=0 navv
  head_line "volume: $n users x \$$TICKET_USD"
  navv=$(nav)
  for i in $(seq 1 "$n"); do
    k=$(W "v$i"); a=$(addr "$k" 2>/dev/null || true)
    local ptres; ptres=$(reserves); ptres=${ptres%%,*}
    if [ "$ptres" -lt $(( minpt * 10000000 )) ]; then
      echo "  ✗ pool holds only $(h "$ptres") PT (< $minpt); someone still holds PT. Stopping before $k"; FAIL=$((FAIL+1)); break; fi
    t=$(usd2ustry "$TICKET_USD")
    open_wallet "$k" "$t" || { FAIL=$((FAIL+1)); continue; }
    a=$(addr "$k"); b0=$(rd "$PT" balance --id "$a"); u0=$(rd "$ASSET" balance --id "$a")
    buy_pt V "$k" "$t" || continue
    got=$(( $(rd "$PT" balance --id "$a") - b0 ))
    sell_pt V "$k" "$got" || continue
    u1=$(rd "$ASSET" balance --id "$a")
    vol=$(( vol + t + u1 - (u0 - t) ))          # buy leg (t) + sell leg (USTRY received)
    printf '   %s: bought %s PT with %s USTRY, sold back for %s USTRY; apy now %s%%\n' "$k" "$(h "$got")" "$(h "$t")" "$(h $(( u1 - (u0 - t) )))" "$(apy)"
    [ "${MERGE:-1}" = 1 ] && close_wallet V "$k"
  done
  python3 -c "v=$vol/1e7; n=int('$navv')/1e8; print(f'   volume {v:,.4f} USTRY = \${v*n:,.2f} at NAV {n}')"
  echo "   after: apy $(apy)%  pool $(reserves)"; }

case "$PHASE" in
  day1) day1 ;; day2) day2 ;; day3) day3 ;; day4) day4 ;; exit) exit_all ;; report) report ;;
  volume) volume ;;
  all) day1 && day2 && day3 && day4; report ;;
  *) echo "phase: day1 | day2 | day3 | day4 | volume | exit | report | all"; exit 1 ;;
esac
echo "── $PHASE done: ok=$OK fail=$FAIL"
