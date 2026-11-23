# Pinned WASM hashes: USTRY v2 release build

`SHA256SUMS` lists the sha256 of the three WASMs that make up a mainnet USTRY deployment:

| File | Contract |
|---|---|
| `spield_ustry_series.wasm` | the series |
| `spield_rwa_token.wasm` | the receipt, PT and YT claim tokens (one binary, three instances) |
| `spield_ustry_market.wasm` | the PT/USTRY market |

## Why it exists

The deploy scripts used to hash whatever WASM was in `target/` and then compare the chain with that
same file, so any local build passed, including one made with the wrong compiler or from a modified
tree. This manifest is the fixed reference. `deploy_ustry_v2.mjs` and `deploy_ustry_market.mjs`
refuse a mainnet deploy unless every local WASM hashes to a line in this file. They also check each
deployed contract's on-chain code hash right after it is created, before any irreversible step
(`bind_tokens`, `initialize`, the seed).

The deploy machine's compiler does not matter at deploy time: the sha256 pin already proves which
build goes on chain, so a deploy only prints the local `rustc` and `stellar` versions for
information. The compiler matters in exactly one place, when the pin is written, because it decides
the bytes that get pinned.

## Status: placeholder

The hashes are deliberately not filled in. The contracts were still changing when this file was
added, so any value written now would be wrong. Until every line holds a real hash, the scripts
refuse to deploy to mainnet (and to testnet unless `--allow-unpinned` is passed).

## How to fill it in (owner, after the contract fixes land)

There is no `rust-toolchain` file in the workspace, so a plain `stellar contract build` uses rustup's
default compiler (today 1.99.1, which gives different bytes). Select 1.96.1 explicitly. The helper
below refuses to run on any other compiler and explains how to fix that.

1. Install the pinned pair once. `rustc 1.96.1` can sit beside your default:
   `rustup toolchain install 1.96.1 --target wasm32v1-none`, and `stellar` CLI `27.0.0`
   (`stellar version` must print 27.0.0).
2. From the repository root, build and fill in one step:
   `RUSTUP_TOOLCHAIN=1.96.1 node contract/spield/scripts/ustry_release.mjs fill --build`
   This runs `RUSTUP_TOOLCHAIN=1.96.1 stellar contract build` (it writes
   `target/wasm32v1-none/release/*.wasm`), hashes the three files and writes them into `SHA256SUMS`.
   Drop `--build` to hash WASMs you already built the same way (`RUSTUP_TOOLCHAIN=1.96.1 stellar
   contract build`; `cargo +1.96.1` also selects the compiler, but the pin is meant to come from
   `stellar contract build`). `fill` refuses to change a line that already holds a real hash unless
   you pass `--force`.
3. Build a second time from a clean checkout and confirm the pin reproduces:
   `RUSTUP_TOOLCHAIN=1.96.1 node contract/spield/scripts/ustry_release.mjs verify-build --build`
   exits 0 only if all three hashes equal `SHA256SUMS`. Commit the file only once it does.

`verify-build` also works as a drift check at any later time (without `--build` it only reads the
existing `target/` WASMs).

This is the same idea as `../mainnet-series2-2026-10-11/` for the Blend stack, where the hashes are
those of bytes already live on mainnet. For USTRY nothing is deployed yet, so the manifest comes
from the release build instead, and the scripts deploy from `target/` and compare against it.
