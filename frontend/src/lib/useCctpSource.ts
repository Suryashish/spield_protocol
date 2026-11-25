import { useCallback, useEffect, useMemo, useState } from 'react';
import { PublicKey } from '@solana/web3.js';

import { useBridgeWallets } from '@/context/ReownContext';
import {
  BurnPendingError,
  FAST_FINALITY_THRESHOLD,
  TxPendingError,
  STANDARD_FINALITY_THRESHOLD,
  addFeeBuffer,
  buildApprovalCalldata,
  buildBurnCalldata,
  calculateProtocolFee,
  fetchCircleFeeRate,
  formatTokenUnits,
  getActiveChainId,
  getAllowance,
  getCctpConfig,
  getUsdcBalance,
  isSolanaSource,
  isValidStellarRecipient,
  sendEvmTransaction,
  switchEvmNetwork,
  type Eip1193Provider,
  type QuoteStatus,
  type TransferMode,
} from './cctp';
import {
  createSolanaConnection,
  estimateSolanaBurnFee,
  getSolanaUsdcBalance,
  sendSolanaBurn,
  type SolanaWalletProvider,
} from './cctpSolana';
import { NETWORK_KEY } from './config';
import { activeWallet } from './stellar';

/**
 * The SOURCE side of a Circle CCTP transfer, as a hook: the chosen chain, its wallet (EVM through
 * Reown or an injected wallet, Solana through Reown), its USDC balance, Circle's live fee, and the
 * irreversible approve + burn.
 *
 * Lifted from the Bridge page's panel so other flows (the Fixed Vault's "pay with USDC on another
 * chain") burn exactly the same way, with the same protections:
 *   - the Stellar recipient is re-read from the wallet and re-verified before the burn;
 *   - Circle's fee is re-fetched just before the burn and the burn is refused if it rose past the
 *     buffered maximum the user confirmed;
 *   - the source wallet's native gas is checked before the burn is sent.
 *
 * The burn is locked to `recipient` through Circle's Stellar forwarder; never a user account as the
 * CCTP mint recipient (Circle's documented requirement on Stellar).
 */
export const useCctpSource = (chainId: number | null) => {
  const reown = useBridgeWallets();
  const environment = NETWORK_KEY;
  const config = getCctpConfig(environment);

  const [injectedAddress, setInjectedAddress] = useState<string | null>(null);
  const [mode, setMode] = useState<TransferMode>('fast');
  const [balance, setBalance] = useState<bigint | null>(null);
  const [balanceStatus, setBalanceStatus] = useState<QuoteStatus>('idle');
  const [refreshTick, setRefreshTick] = useState(0);
  const [feeRateBps, setFeeRateBps] = useState<string | null>(null);
  const [feeStatus, setFeeStatus] = useState<QuoteStatus>('idle');
  const [feeError, setFeeError] = useState('');

  const injectedProvider = (typeof window !== 'undefined' ? window.ethereum : undefined) as Eip1193Provider | undefined;
  const provider = reown.evmProvider ?? (!reown.configured ? injectedProvider : undefined);
  const evmAddress = reown.evmAddress ?? injectedAddress;

  // Testnet: Circle offers only Fast on the testnet sources this app supports.
  const sources = useMemo(
    () => (environment === 'testnet' ? config.sources.filter((s) => s.fast) : config.sources),
    [environment, config.sources],
  );
  const source = sources.find((s) => s.chainId === chainId) ?? null;
  const isSolana = source ? isSolanaSource(source) : false;
  const address = !source ? null : isSolana ? reown.solanaAddress : evmAddress;
  const activeMode: TransferMode = environment === 'testnet' ? 'fast' : source?.fast ? mode : 'standard';
  const finalityThreshold = activeMode === 'fast' ? FAST_FINALITY_THRESHOLD : STANDARD_FINALITY_THRESHOLD;

  // Restore an injected EVM session when Reown is intentionally not configured.
  useEffect(() => {
    if (reown.configured || !injectedProvider) return;
    let active = true;
    void injectedProvider.request({ method: 'eth_accounts' }).then((accounts) => {
      if (active) setInjectedAddress((accounts as string[])[0] ?? null);
    }).catch(() => undefined);
    const onAccounts = (...args: unknown[]) => {
      setInjectedAddress(((args[0] as string[] | undefined) ?? [])[0] ?? null);
      setRefreshTick((n) => n + 1);
    };
    const onChain = () => setRefreshTick((n) => n + 1);
    injectedProvider.on?.('accountsChanged', onAccounts);
    injectedProvider.on?.('chainChanged', onChain);
    return () => {
      active = false;
      injectedProvider.removeListener?.('accountsChanged', onAccounts);
      injectedProvider.removeListener?.('chainChanged', onChain);
    };
  }, [injectedProvider, reown.configured]);

  // Source-chain USDC balance.
  useEffect(() => {
    if (!source || !address || (!isSolana && !provider)) {
      queueMicrotask(() => {
        setBalance(null);
        setBalanceStatus('idle');
      });
      return;
    }
    let active = true;
    queueMicrotask(() => { if (active) setBalanceStatus('loading'); });
    void (async () => {
      try {
        let next: bigint;
        if (isSolanaSource(source)) {
          next = await getSolanaUsdcBalance(createSolanaConnection(source), address, source);
        } else {
          if (!provider || await getActiveChainId(provider) !== source.chainId) {
            throw new Error(`Switch to ${source.name} to read its USDC balance.`);
          }
          next = await getUsdcBalance(provider, address, source);
        }
        if (active) {
          setBalance(next);
          setBalanceStatus('ready');
        }
      } catch {
        if (active) {
          setBalance(null);
          setBalanceStatus('error');
        }
      }
    })();
    return () => { active = false; };
  }, [source, address, isSolana, provider, refreshTick]);

  // Circle's live fee for this source and speed, refreshed every minute.
  useEffect(() => {
    if (!source) {
      queueMicrotask(() => {
        setFeeRateBps(null);
        setFeeStatus('idle');
      });
      return;
    }
    let active = true;
    let controller = new AbortController();
    const load = async () => {
      controller.abort();
      controller = new AbortController();
      setFeeStatus('loading');
      setFeeError('');
      try {
        const bps = await fetchCircleFeeRate(config, source.domain, finalityThreshold, controller.signal);
        if (active) {
          setFeeRateBps(bps);
          setFeeStatus('ready');
        }
      } catch (error) {
        if (!active || (error instanceof DOMException && error.name === 'AbortError')) return;
        setFeeRateBps(null);
        setFeeStatus('error');
        setFeeError(error instanceof Error ? error.message : 'Circle fee quote is unavailable.');
      }
    };
    void load();
    const t = window.setInterval(() => void load(), 60_000);
    return () => {
      active = false;
      controller.abort();
      window.clearInterval(t);
    };
  }, [config, source, finalityThreshold]);

  /** Circle's fee for `amountUnits` (6-decimal) at the current rate, and the buffered maximum. */
  const feeFor = useCallback((amountUnits: bigint) => {
    const fee = feeRateBps === null ? 0n : calculateProtocolFee(amountUnits, feeRateBps);
    return { fee, maxFee: addFeeBuffer(fee) };
  }, [feeRateBps]);

  const connect = useCallback(async () => {
    if (!source) return;
    if (isSolanaSource(source)) {
      if (!reown.configured) throw new Error('A Reown project ID is required to connect a Solana wallet.');
      await reown.connectSolana();
      return;
    }
    if (reown.configured) {
      reown.connectEvm();
      return;
    }
    if (!injectedProvider) {
      throw new Error('No EVM wallet was detected. Install or unlock MetaMask, Rabby, or Coinbase Wallet.');
    }
    const accounts = await injectedProvider.request({ method: 'eth_requestAccounts' }) as string[];
    await switchEvmNetwork(injectedProvider, source);
    setInjectedAddress(accounts[0] ?? null);
    setRefreshTick((n) => n + 1);
  }, [source, reown, injectedProvider]);

  const disconnect = useCallback(() => {
    if (isSolana) void reown.disconnectSolana();
    else if (reown.configured) void reown.disconnectEvm();
    else setInjectedAddress(null);
  }, [isSolana, reown]);

  /** Bring the connected wallet onto the chosen chain (EVM) / network (Solana). */
  const activate = useCallback(async () => {
    if (!source) return;
    if (isSolanaSource(source)) {
      await reown.ensureSolanaNetwork();
    } else if (provider && evmAddress && await getActiveChainId(provider) !== source.chainId) {
      await switchEvmNetwork(provider, source);
    }
    setRefreshTick((n) => n + 1);
  }, [source, provider, evmAddress, reown]);

  /**
   * Re-read the Stellar wallet before an irreversible step: same account, valid address, and the
   * network the bridge targets. Popup wallets that cannot restore silently keep the locked address.
   */
  const verifyRecipient = useCallback(async (expected: string): Promise<string> => {
    const wallet = activeWallet();
    if (!wallet) throw new Error('Connect a Stellar wallet first.');
    const current = ((await wallet.restore()) ?? expected).trim();
    if (!isValidStellarRecipient(current)) throw new Error('The Stellar wallet returned an invalid address.');
    const network = await wallet.getNetwork();
    if (network && network !== config.stellarNetwork) {
      throw new Error(`Your Stellar wallet must be on ${config.stellarNetwork}.`);
    }
    if (current !== expected) throw new Error('The Stellar account changed. Review the new recipient before continuing.');
    return current;
  }, [config.stellarNetwork]);

  /**
   * Live checks right before the user confirms: the current source balance covers `amountUnits`,
   * and a fresh Circle fee. Returns the fee and the buffered maximum the burn will be allowed.
   */
  const prepare = useCallback(async (amountUnits: bigint) => {
    if (!source || !address) throw new Error('Connect your source wallet first.');
    let live: bigint;
    if (isSolanaSource(source)) {
      await reown.ensureSolanaNetwork();
      live = await getSolanaUsdcBalance(createSolanaConnection(source), address, source);
    } else {
      if (!provider) throw new Error('The connected EVM wallet is unavailable.');
      if (await getActiveChainId(provider) !== source.chainId) await switchEvmNetwork(provider, source);
      live = await getUsdcBalance(provider, address, source);
    }
    setBalance(live);
    setBalanceStatus('ready');
    if (amountUnits > live) throw new Error(`That is more USDC than your ${source.name} wallet holds.`);
    const bps = await fetchCircleFeeRate(config, source.domain, finalityThreshold);
    setFeeRateBps(bps);
    setFeeStatus('ready');
    const fee = calculateProtocolFee(amountUnits, bps);
    return { fee, maxFee: addFeeBuffer(fee) };
  }, [source, address, provider, reown, config, finalityThreshold]);

  /**
   * Approve (EVM, only if the allowance is short) and burn. Returns the burn transaction hash once
   * the source chain confirms it. `onStatus` narrates each wallet prompt. Throws BEFORE the burn on
   * any failed check.
   *
   * `onSubmitted(hash)` fires as soon as the burn's hash is known (EVM: returned by
   * `eth_sendTransaction`; Solana: the signature from send), BEFORE the confirmation wait: create
   * the journey / history entry there, so a slow, sped-up or multisig burn is never untracked.
   * If the confirmation is not seen in time this throws {@link BurnPendingError} (with `hash`):
   * the burn was sent and may still confirm. A revert throws a plain Error.
   */
  const burn = useCallback(async ({
    amountUnits,
    recipient,
    maxFee,
    onStatus,
    onSubmitted,
  }: {
    amountUnits: bigint;
    recipient: string;
    maxFee: bigint;
    onStatus?: (status: 'approving' | 'burning', message: string) => void;
    onSubmitted?: (hash: string) => void;
  }): Promise<string> => {
    if (!source || !address) throw new Error('Connect your source wallet first.');
    if (!isSolanaSource(source)) {
      if (!provider) throw new Error('The connected EVM wallet is unavailable.');
      if (await getActiveChainId(provider) !== source.chainId) await switchEvmNetwork(provider, source);
      const allowance = await getAllowance(provider, address, source.usdc, config.messenger);
      if (allowance < amountUnits) {
        onStatus?.('approving', `Approve ${formatTokenUnits(amountUnits, 6, 6)} USDC in your ${source.name} wallet.`);
        await sendEvmTransaction(provider, address, source.usdc, buildApprovalCalldata(config.messenger, amountUnits));
      }
    }

    await verifyRecipient(recipient);
    const latest = calculateProtocolFee(amountUnits, await fetchCircleFeeRate(config, source.domain, finalityThreshold));
    if (latest > maxFee) {
      throw new Error('Circle’s fee rose past the maximum you confirmed. Nothing was sent; review the new quote.');
    }
    await verifyRecipient(recipient);

    if (isSolanaSource(source)) {
      await reown.ensureSolanaNetwork();
      if (!reown.solanaProvider) throw new Error('The connected Solana wallet is unavailable.');
      const { burnCost, nativeBalance } = await estimateSolanaBurnFee({
        config, source, owner: new PublicKey(address), amount: amountUnits, recipient, maxFee, finalityThreshold,
      });
      if (nativeBalance < burnCost) {
        throw new Error(
          `Your Solana wallet needs at least ${formatTokenUnits(burnCost, 9, 6)} SOL: the network fee plus the rent for Circle's message account. Nothing was sent.`,
        );
      }
      onStatus?.('burning', `Confirm sending ${formatTokenUnits(amountUnits, 6, 6)} USDC from Solana.`);
      // sendSolanaBurn already throws BurnPendingError when the confirmation is not seen.
      return sendSolanaBurn({
        provider: reown.solanaProvider as SolanaWalletProvider,
        config, source, ownerAddress: address, amount: amountUnits, recipient, maxFee, finalityThreshold,
        onSubmitted,
      });
    }

    if (!provider) throw new Error('The connected EVM wallet is unavailable.');
    const data = buildBurnCalldata({ config, source, amount: amountUnits, recipient, maxFee, finalityThreshold });
    try {
      const [gasPrice, gas, native] = await Promise.all([
        provider.request({ method: 'eth_gasPrice' }) as Promise<`0x${string}`>,
        provider.request({ method: 'eth_estimateGas', params: [{ from: address, to: config.messenger, data }] }) as Promise<`0x${string}`>,
        provider.request({ method: 'eth_getBalance', params: [address, 'latest'] }) as Promise<`0x${string}`>,
      ]);
      if (BigInt(native) < BigInt(gasPrice) * BigInt(gas)) {
        throw new Error(`Your ${source.name} wallet needs more ${source.nativeSymbol} for the network fee.`);
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('needs more')) throw error;
      // An estimate that could not be made is not a reason to block: the wallet shows its own.
    }
    onStatus?.('burning', `Confirm sending ${formatTokenUnits(amountUnits, 6, 6)} USDC from ${source.name}.`);
    try {
      return await sendEvmTransaction(provider, address, config.messenger, data, { onSubmitted });
    } catch (error) {
      if (error instanceof TxPendingError) throw new BurnPendingError(error.hash, source.name);
      throw error;
    }
  },[source, address, provider, reown, config, finalityThreshold, verifyRecipient]);

  return {
    environment,
    config,
    /** Why cross-chain is off on this network (a rejected override), or null. `sources` is then empty. */
    disabled: config.disabled,
    sources,
    source,
    isSolana,
    address,
    /** The EVM wallet provider (undefined for Solana or when none is connected). */
    evmProvider: isSolana ? undefined : provider,
    mode: activeMode,
    setMode,
    canChooseSpeed: environment !== 'testnet' && Boolean(source?.fast),
    balance,
    balanceStatus,
    refreshBalance: () => setRefreshTick((n) => n + 1),
    feeRateBps,
    feeStatus,
    feeError,
    feeFor,
    connect,
    disconnect,
    activate,
    verifyRecipient,
    prepare,
    burn,
  };
};

export type CctpSourceApi = ReturnType<typeof useCctpSource>;
