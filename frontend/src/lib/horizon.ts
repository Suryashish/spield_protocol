import {
  Asset,
  BASE_FEE,
  Horizon,
  Operation,
  TransactionBuilder,
} from '@stellar/stellar-sdk';

import { NETWORK, SR_CONTRACTS } from './config';
import { signWithWallet } from './stellar';

/**
 * Classic (non-Soroban) Stellar operations: trustline checks and `change_trust`.
 *
 * PT and YT are classic assets, so a holder needs a trustline to each before the
 * wrapper can mint them. Trustlines are a classic operation submitted through
 * Horizon, not the Soroban RPC.
 */

// Horizon endpoint for the active network (testnet vs mainnet), from config.
export const horizon = new Horizon.Server(NETWORK.horizonUrl);

/**
 * Trustline readiness for receiving protocol tokens.
 *
 * Produced by `v2adapters.getTrustlines`, which is the only implementation left: v2's YT is a
 * *contract* token with no classic asset, so it reports `yt: true` unconditionally and `ready`
 * simply means "this wallet can receive what it is about to be sent".
 */
export type TrustlineStatus = {
  /** True if the account trusts the PT classic asset. */
  pt: boolean;
  /** Always true on v2 — YT is a contract token, so there is nothing to trust. */
  yt: boolean;
  /** True when the wallet can receive what it is about to be sent. */
  ready: boolean;
};

/**
 * Establish the **v2 (SR stack) PT** trustline for `address`.
 *
 * Deliberately separate from {@link setupTrustlines}, which adds v1's PT *and* YT. The v2 stack
 * needs neither of those:
 *
 * * Its PT is a different classic asset (a different code AND a different issuer), so v1's
 *   trustline does not help.
 * * Its **YT is a contract, not a classic asset** — there is nothing to trust, and asking a user to
 *   trust a non-existent asset would simply fail.
 *
 * The asset is read from `SR_CONTRACTS.ptAsset` as a `CODE:ISSUER` pair recorded at deploy time.
 * Never rebuild it from parts: getting the issuer wrong produces a trustline to a *different* asset
 * that silently never receives anything.
 *
 * Returns `null` when the trustline already exists.
 */
export const setupSrPtTrustline = async (
  address: string,
): Promise<{ hash: string } | null> => {
  if (!SR_CONTRACTS) throw new Error('Spield v2 is not deployed on this network.');
  const [code, issuer] = SR_CONTRACTS.ptAsset.split(':');
  if (!code || !issuer) throw new Error(`Malformed PT asset: ${SR_CONTRACTS.ptAsset}`);

  const account = await horizon.loadAccount(address);
  const already = account.balances.some(
    (b) =>
      'asset_code' in b && b.asset_code === code && 'asset_issuer' in b && b.asset_issuer === issuer,
  );
  if (already) return null;

  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK.passphrase,
  })
    .addOperation(Operation.changeTrust({ asset: new Asset(code, issuer) }))
    .setTimeout(120)
    .build();

  const { signedTxXdr, error } = await signWithWallet(tx.toXDR(), {
    networkPassphrase: NETWORK.passphrase,
    address,
  });
  if (error) {
    throw new Error(error.message || 'Trustline setup was rejected in the wallet.');
  }

  const signed = TransactionBuilder.fromXDR(signedTxXdr, NETWORK.passphrase);
  const result = await horizon.submitTransaction(signed as Parameters<typeof horizon.submitTransaction>[0]);
  return { hash: result.hash };
};

/**
 * Whether a Stellar account can receive a bridged asset and pay for what follows: it exists, trusts
 * `CODE:ISSUER`, and has XLM above its reserve for the Soroban fees of the next steps.
 *
 * `spendableXlm` subtracts the base reserve (2 + subentries, half an XLM each) from the balance,
 * which is what Stellar will refuse to let the account spend below.
 */
export type ReceiveReadiness = {
  exists: boolean;
  hasTrustline: boolean;
  spendableXlm: number;
};

export const receiveReadiness = async (
  address: string,
  asset: { code: string; issuer: string },
): Promise<ReceiveReadiness> => {
  let account: Awaited<ReturnType<typeof horizon.loadAccount>>;
  try {
    account = await horizon.loadAccount(address);
  } catch (e) {
    // Only a 404 means "no account"; anything else is a failed read and must not pass as one.
    if ((e as { response?: { status?: number } })?.response?.status === 404) {
      return { exists: false, hasTrustline: false, spendableXlm: 0 };
    }
    throw e;
  }
  const hasTrustline = account.balances.some(
    (b) => 'asset_code' in b && b.asset_code === asset.code && 'asset_issuer' in b && b.asset_issuer === asset.issuer,
  );
  const native = account.balances.find((b) => b.asset_type === 'native');
  const reserve = (2 + Number(account.subentry_count ?? 0)) * 0.5;
  const spendableXlm = Math.max(0, Number(native?.balance ?? 0) - reserve);
  return { exists: true, hasTrustline, spendableXlm };
};

/** XLM a USTRY route keeps spendable for its Soroban signatures. A deposit_split costs ~0.08 XLM on
 *  mainnet and a market trade can follow a sync, so this leaves headroom for two or three calls. */
export const MIN_SOROBAN_XLM = 0.25;

/**
 * Refuse to start a route whose later Soroban step the wallet cannot pay for. Without this, the
 * classic swap (0.00001 XLM) goes through and the mint then fails, leaving USTRY stranded mid-route.
 * Call it after any trustline is added: each one locks another 0.5 XLM of reserve.
 */
export async function assertSorobanFeeXlm(address: string): Promise<void> {
  const { spendableXlm } = await receiveReadiness(address, { code: 'XLM', issuer: '' });
  if (spendableXlm < MIN_SOROBAN_XLM)
    throw new Error(
      `Your wallet has ${spendableXlm.toFixed(4)} XLM above its reserve. Add at least ${(MIN_SOROBAN_XLM - spendableXlm).toFixed(2)} XLM so it can pay the network fees, then try again. Nothing has moved.`,
    );
}

/** Add a trustline to `CODE:ISSUER` for `address`. Returns `null` when it already exists. */
export const addAssetTrustline = async (
  address: string,
  asset: { code: string; issuer: string },
): Promise<{ hash: string } | null> => {
  const account = await horizon.loadAccount(address);
  const already = account.balances.some(
    (b) => 'asset_code' in b && b.asset_code === asset.code && 'asset_issuer' in b && b.asset_issuer === asset.issuer,
  );
  if (already) return null;
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK.passphrase })
    .addOperation(Operation.changeTrust({ asset: new Asset(asset.code, asset.issuer) }))
    .setTimeout(120)
    .build();
  const { signedTxXdr, error } = await signWithWallet(tx.toXDR(), {
    networkPassphrase: NETWORK.passphrase,
    address,
  });
  if (error) throw new Error(error.message || 'The trustline was rejected in the wallet.');
  const signed = TransactionBuilder.fromXDR(signedTxXdr, NETWORK.passphrase);
  const result = await horizon.submitTransaction(signed as Parameters<typeof horizon.submitTransaction>[0]);
  return { hash: result.hash };
};

/** 7-decimal base units ⇄ Horizon's decimal strings, without floating point. */
const toAmount = (units: bigint): string => {
  const whole = units / 10_000_000n;
  const frac = (units % 10_000_000n).toString().padStart(7, '0');
  return `${whole}.${frac}`;
};
const fromAmount = (amount: string): bigint => {
  const [whole, frac = ''] = amount.split('.');
  return BigInt(whole || '0') * 10_000_000n + BigInt((frac + '0000000').slice(0, 7));
};

/**
 * The best DIRECT Stellar-exchange route (order book or pool, no intermediate asset) for selling
 * exactly `amount` (7-decimal) of `from` for `to`: what it would deliver, and the (empty) path.
 * Null when there is none.
 *
 * Direct only, on purpose: this converts one USDC into another, and a hop through XLM or anything
 * else only adds slippage and depends on unrelated pools being sanely priced (on testnet some are
 * wildly off, which made a multi-hop route quote 3x the input).
 */
export const quoteStrictSend = async (
  from: { code: string; issuer: string },
  to: { code: string; issuer: string },
  amount: bigint,
): Promise<{ output: bigint; path: Asset[] } | null> => {
  const src = new Asset(from.code, from.issuer);
  const dst = new Asset(to.code, to.issuer);
  const res = await horizon.strictSendPaths(src, toAmount(amount), [dst]).call();
  const routes = res.records
    .filter((r) =>
      r.destination_asset_code === to.code &&
      r.destination_asset_issuer === to.issuer &&
      fromAmount(r.source_amount) === amount &&
      r.path.length === 0,
    )
    .map((r) => ({
      output: fromAmount(r.destination_amount),
      path: r.path.map((p) => (p.asset_type === 'native' ? Asset.native() : new Asset(p.asset_code!, p.asset_issuer!))),
    }))
    .sort((a, b) => (a.output > b.output ? -1 : a.output < b.output ? 1 : 0));
  return routes[0] ?? null;
};

/**
 * Sell exactly `amount` of `from` for at least `minOut` of `to`, into the same wallet, through
 * `path`. The network rejects the whole swap if it would deliver less than `minOut`.
 */
export const swapStrictSend = async (
  wallet: string,
  from: { code: string; issuer: string },
  to: { code: string; issuer: string },
  amount: bigint,
  minOut: bigint,
  path: Asset[],
): Promise<string> => {
  const account = await horizon.loadAccount(wallet);
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK.passphrase })
    .addOperation(Operation.pathPaymentStrictSend({
      sendAsset: new Asset(from.code, from.issuer),
      sendAmount: toAmount(amount),
      destination: wallet,
      destAsset: new Asset(to.code, to.issuer),
      destMin: toAmount(minOut),
      path,
    }))
    .setTimeout(120)
    .build();
  const { signedTxXdr, error } = await signWithWallet(tx.toXDR(), { networkPassphrase: NETWORK.passphrase, address: wallet });
  if (error) throw new Error(error.message || 'The swap was rejected in the wallet.');
  const signed = TransactionBuilder.fromXDR(signedTxXdr, NETWORK.passphrase);
  const result = await horizon.submitTransaction(signed as Parameters<typeof horizon.submitTransaction>[0]);
  return result.hash;
};
