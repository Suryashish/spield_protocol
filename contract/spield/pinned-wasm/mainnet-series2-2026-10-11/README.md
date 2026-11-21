# Pinned WASMs: mainnet Series 2 (deployed 2026-10-11)

These six files were fetched back off mainnet on 2026-11-17 with `stellar contract fetch --id`
from the Series 2 contracts in `scripts/deploy_mainnet_series2.state`. Each one hashes to the
`wasmHash` its live contract instance points at (see `SHA256SUMS`).

All six code entries were live on mainnet on 2026-11-17 with about 96 days of TTL left
(so until roughly 2027-02-21, unless a contract call extends them first).

## Why they are here

A new series deployed from these bytes pays no upload fee: the CLI prints
"Skipping install because wasm already installed" and deploys by hash. Series 2 paid 214.6 XLM
in uploads on 2026-10-11; everything else in that deploy cost 1.09 XLM.

```sh
PINNED_WASM_DIR=pinned-wasm/mainnet-series2-2026-10-11 \
STATE_FILE=scripts/deploy_mainnet_series3.state \
ISSUER=<fresh issuer key> \
./scripts/deploy_mainnet.sh
```

Rebuilding from source instead produces different hashes whenever the source or the toolchain has
moved since 2026-10-11, and then all six are uploaded again.

The same bytes were deployed to testnet on 2026-11-17 as a rehearsal Series 3 and exercised with
`scripts/pol_cycle.sh`.
