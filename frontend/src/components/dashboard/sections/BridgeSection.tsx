import { useCallback, useEffect, useMemo, useState } from 'react';
import { Dialog as DialogPrimitive } from 'radix-ui';
import { PublicKey } from '@solana/web3.js';
import {
  AlertTriangle,
  ArrowDown,
  ArrowRightLeft,
  CheckCircle2,
  CircleGauge,
  ExternalLink,
  History,
  Loader2,
  RotateCcw,
  ShieldCheck,
  Wallet,
  X,
  Zap,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { InfoTooltip } from '@/components/ui/tooltip';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useBridgeWallets } from '@/context/ReownContext';
import { useToast } from '@/context/ToastContext';
import { useWallet } from '@/context/WalletContext';
import { useBridgeHistory, type BridgeTransfer } from '@/lib/bridgeHistory';
import {
  BurnPendingError,
  FAST_FINALITY_THRESHOLD,
  MAX_BURN_UNITS,
  STANDARD_FINALITY_THRESHOLD,
  TxPendingError,
  addFeeBuffer,
  buildApprovalCalldata,
  buildBurnCalldata,
  calculateProtocolFee,
  cctpMessageNonce,
  decodeForwarderMessage,
  estimateSourceGas,
  findCctpSource,
  knownCctpSources,
  stellarNonceUsed,
  type CctpConfig,
  type Hex,
  fetchCircleFeeRate,
  formatTokenUnits,
  getActiveChainId,
  getAllowance,
  getAttestation,
  getCctpConfig,
  getStellarInclusionFee,
  getUsdcBalance,
  isSolanaSource,
  isValidStellarRecipient,
  mintAndForward,
  parseUsdcUnits,
  sendEvmTransaction,
  switchEvmNetwork,
  type CctpStep,
  type Eip1193Provider,
  type QuoteStatus,
  type SourceGasQuote,
  type TransferMode,
} from '@/lib/cctp';
import {
  createSolanaConnection,
  estimateSolanaBurnFee,
  getSolanaUsdcBalance,
  getSourceBurnStatus,
  sendSolanaBurn,
  type SolanaWalletProvider,
} from '@/lib/cctpSolana';
import { NETWORK_KEY, explorerTx, type NetworkKey } from '@/lib/config';
import { receiveReadiness } from '@/lib/horizon';
import { CCTP_USDC } from '@/lib/bridgeJourney';
import { activeWallet, shortenAddress, signWithWallet } from '@/lib/stellar';
import AmountField from './AmountField';
import { NetworkIcon } from './networkIcons';

const EMPTY_GAS_QUOTE: SourceGasQuote = {
  status: 'idle',
  approvalRequired: true,
  approvalCost: null,
  burnCost: null,
  nativeBalance: null,
};

const formatXlmStroops = (stroops: bigint | string): string =>
  formatTokenUnits(BigInt(stroops), 7, 7);

const stepLabel = (step: CctpStep): string => {
  switch (step) {
    case 'approving': return 'Approving USDC…';
    case 'burning': return 'Burning on source…';
    case 'attesting': return 'Waiting for Circle attestation…';
    case 'forwarding': return 'Minting on Stellar…';
    case 'complete': return 'Transfer complete';
    case 'error': return 'Verify details & try again';
    default: return 'Bridge USDC';
  }
};

type BridgeHistoryApi = ReturnType<typeof useBridgeHistory>;

const BridgePanel = ({
  onTracked,
  onTransferUpdate,
}: {
  onTracked: BridgeHistoryApi['track'];
  onTransferUpdate: BridgeHistoryApi['update'];
}) => {
  const stellarWallet = useWallet();
  const reown = useBridgeWallets();
  const toast = useToast();

  const [injectedAddress, setInjectedAddress] = useState<string | null>(null);
  const [sourceChainId, setSourceChainId] = useState<number | null>(null);
  const [amount, setAmount] = useState('');
  const [balance, setBalance] = useState<bigint | null>(null);
  const [balanceStatus, setBalanceStatus] = useState<QuoteStatus>('idle');
  const [balanceRefresh, setBalanceRefresh] = useState(0);
  const [mode, setMode] = useState<TransferMode>('standard');
  const [step, setStep] = useState<CctpStep>('idle');
  const [notice, setNotice] = useState('');
  const [burnHash, setBurnHash] = useState('');
  const [feeStatus, setFeeStatus] = useState<QuoteStatus>('idle');
  const [feeRateBps, setFeeRateBps] = useState<string | null>(null);
  const [feeFetchedAt, setFeeFetchedAt] = useState<number | null>(null);
  const [feeError, setFeeError] = useState('');
  const [confirmedRecipient, setConfirmedRecipient] = useState('');
  const [confirmedMaxFee, setConfirmedMaxFee] = useState<bigint | null>(null);
  const [sourceGas, setSourceGas] = useState<SourceGasQuote>(EMPTY_GAS_QUOTE);
  const [stellarInclusionFee, setStellarInclusionFee] = useState<string | null>(null);
  const [stellarPreparedFee, setStellarPreparedFee] = useState<string | null>(null);

  const injectedProvider = (
    typeof window !== 'undefined' ? window.ethereum : undefined
  ) as Eip1193Provider | undefined;
  const provider = reown.evmProvider ?? (!reown.configured ? injectedProvider : undefined);
  const evmSourceAddress = reown.evmAddress ?? injectedAddress;
  const recipient = stellarWallet.address?.trim() ?? '';
  const bridgeEnvironment = NETWORK_KEY;
  const config = getCctpConfig(bridgeEnvironment);
  const availableSources = useMemo(
    () => bridgeEnvironment === 'testnet'
      ? config.sources.filter((item) => item.fast)
      : config.sources,
    [bridgeEnvironment, config.sources],
  );
  const source = useMemo(
    () => availableSources.find((item) => item.chainId === sourceChainId) ??
      availableSources[bridgeEnvironment === 'mainnet' ? 1 : 0] ??
      availableSources[0],
    [availableSources, bridgeEnvironment, sourceChainId],
  );
  const sourceIsSolana = isSolanaSource(source);
  const sourceAddress = sourceIsSolana ? reown.solanaAddress : evmSourceAddress;

  const amountUnits = useMemo(() => parseUsdcUnits(amount), [amount]);
  const protocolFeeUnits = useMemo(
    () => feeRateBps === null ? 0n : calculateProtocolFee(amountUnits, feeRateBps),
    [amountUnits, feeRateBps],
  );
  const maxProtocolFeeUnits = useMemo(() => addFeeBuffer(protocolFeeUnits), [protocolFeeUnits]);
  const estimatedReceiveUnits = amountUnits > protocolFeeUnits ? amountUnits - protocolFeeUnits : 0n;
  const minimumReceiveUnits = amountUnits > maxProtocolFeeUnits
    ? amountUnits - maxProtocolFeeUnits
    : 0n;
  const standardDisabled = bridgeEnvironment === 'testnet';
  const activeMode: TransferMode = standardDisabled
    ? 'fast'
    : source.fast
      ? mode
      : 'standard';
  const finalityThreshold = activeMode === 'fast'
    ? FAST_FINALITY_THRESHOLD
    : STANDARD_FINALITY_THRESHOLD;
  const validRecipient = isValidStellarRecipient(recipient);
  const stellarNetworkMatches = !stellarWallet.network ||
    stellarWallet.network === config.stellarNetwork;
  const validAmount = amountUnits > 0n && amountUnits <= MAX_BURN_UNITS;
  const overBalance = balance !== null && amountUnits > balance;
  const exactKnownGasCost = (sourceGas.approvalCost ?? 0n) + (sourceGas.burnCost ?? 0n);
  const sourceGasInsufficient = sourceGas.status === 'ready' &&
    sourceGas.burnCost !== null &&
    sourceGas.nativeBalance !== null &&
    sourceGas.nativeBalance < exactKnownGasCost;
  const busy = ['approving', 'burning', 'attesting', 'forwarding'].includes(step);

  const verifyConnectedRecipient = useCallback(async (expected?: string): Promise<string> => {
    const wallet = activeWallet();
    if (!wallet) throw new Error('Connect a Stellar wallet before bridging.');
    // Extension wallets that support silent reads are re-queried before every
    // irreversible step. Stateless/popup wallets (Albedo, Rabet) cannot restore
    // without prompting, so their already-connected context address is locked and
    // then supplied explicitly to the signing request.
    const restoredAddress = await wallet.restore();
    const currentAddress = (restoredAddress ?? recipient).trim();
    if (!isValidStellarRecipient(currentAddress)) {
      throw new Error('The connected Stellar wallet returned an invalid recipient.');
    }
    const currentNetwork = await wallet.getNetwork();
    if (currentNetwork && currentNetwork !== config.stellarNetwork) {
      throw new Error('The Stellar wallet network changed. Review the refreshed bridge route.');
    }
    if (expected && currentAddress !== expected) {
      throw new Error('The Stellar account changed. Review the new recipient before burning.');
    }
    if (recipient && currentAddress !== recipient) {
      throw new Error('The connected Stellar account changed. Reconnect it before bridging.');
    }
    return currentAddress;
  }, [config.stellarNetwork, recipient]);

  // Restore an injected EVM session when Reown is intentionally not configured.
  useEffect(() => {
    if (reown.configured || !injectedProvider) return;
    let active = true;
    void injectedProvider.request({ method: 'eth_accounts' }).then((accounts) => {
      if (active) setInjectedAddress((accounts as string[])[0] ?? null);
    }).catch(() => undefined);
    const onAccountsChanged = (...args: unknown[]) => {
      setInjectedAddress(((args[0] as string[] | undefined) ?? [])[0] ?? null);
      setBalanceRefresh((current) => current + 1);
    };
    const onChainChanged = () => setBalanceRefresh((current) => current + 1);
    injectedProvider.on?.('accountsChanged', onAccountsChanged);
    injectedProvider.on?.('chainChanged', onChainChanged);
    return () => {
      active = false;
      injectedProvider.removeListener?.('accountsChanged', onAccountsChanged);
      injectedProvider.removeListener?.('chainChanged', onChainChanged);
    };
  }, [injectedProvider, reown.configured]);

  useEffect(() => {
    if (!sourceAddress || (!sourceIsSolana && !provider)) {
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
        if (isSolanaSource(source)) {
          const nextBalance = await getSolanaUsdcBalance(
            createSolanaConnection(source),
            sourceAddress,
            source,
          );
          if (active) {
            setBalance(nextBalance);
            setBalanceStatus('ready');
          }
          return;
        }
        if (!provider || await getActiveChainId(provider) !== source.chainId) {
          throw new Error(`Switch to ${source.name} to view its USDC balance.`);
        }
        const nextBalance = await getUsdcBalance(provider, sourceAddress, source);
        if (active) {
          setBalance(nextBalance);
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
  }, [provider, sourceAddress, source, sourceIsSolana, balanceRefresh]);

  useEffect(() => {
    let active = true;
    let controller = new AbortController();
    const loadFee = async () => {
      controller.abort();
      controller = new AbortController();
      setFeeStatus('loading');
      setFeeError('');
      try {
        const bps = await fetchCircleFeeRate(
          config,
          source.domain,
          finalityThreshold,
          controller.signal,
        );
        if (active) {
          setFeeRateBps(bps);
          setFeeFetchedAt(Date.now());
          setFeeStatus('ready');
        }
      } catch (error) {
        if (!active || (error instanceof DOMException && error.name === 'AbortError')) return;
        setFeeRateBps(null);
        setFeeStatus('error');
        setFeeError(error instanceof Error ? error.message : 'Circle fee quote is unavailable.');
      }
    };
    void loadFee();
    const refresh = window.setInterval(() => void loadFee(), 60_000);
    return () => {
      active = false;
      controller.abort();
      window.clearInterval(refresh);
    };
  }, [config, source.domain, finalityThreshold]);

  useEffect(() => {
    let active = true;
    void getStellarInclusionFee(config)
      .then((fee) => { if (active) setStellarInclusionFee(fee); })
      .catch(() => { if (active) setStellarInclusionFee(null); });
    return () => { active = false; };
  }, [config]);

  useEffect(() => {
    if (
      !sourceAddress || (!sourceIsSolana && !provider) || !validAmount || overBalance ||
      !validRecipient || feeStatus !== 'ready'
    ) {
      queueMicrotask(() => setSourceGas(EMPTY_GAS_QUOTE));
      return;
    }
    let active = true;
    queueMicrotask(() => {
      if (active) setSourceGas({ ...EMPTY_GAS_QUOTE, status: 'loading' });
    });
    const quote = (async (): Promise<SourceGasQuote> => {
      if (isSolanaSource(source)) {
        const { burnCost, nativeBalance } = await estimateSolanaBurnFee({
          config,
          source,
          owner: new PublicKey(sourceAddress),
          amount: amountUnits,
          recipient,
          maxFee: maxProtocolFeeUnits,
          finalityThreshold,
        });
        return {
          status: 'ready',
          approvalRequired: false,
          approvalCost: null,
          burnCost,
          nativeBalance,
        };
      }
      return estimateSourceGas({
        provider: provider!,
        address: sourceAddress,
        config,
        source,
        amount: amountUnits,
        recipient,
        maxFee: maxProtocolFeeUnits,
        finalityThreshold,
      });
    })();
    void quote.then((nextQuote) => {
      if (active) setSourceGas(nextQuote);
    }).catch((error) => {
      if (active) {
        setSourceGas({
          ...EMPTY_GAS_QUOTE,
          status: 'error',
          error: error instanceof Error ? error.message : 'Source gas estimate unavailable.',
        });
      }
    });
    return () => { active = false; };
  }, [
    provider,
    sourceAddress,
    source,
    sourceIsSolana,
    amountUnits,
    validAmount,
    overBalance,
    validRecipient,
    recipient,
    feeStatus,
    maxProtocolFeeUnits,
    finalityThreshold,
    config,
  ]);

  const connectSource = useCallback(async () => {
    if (sourceIsSolana) {
      if (!reown.configured) {
        setNotice('A Reown project ID is required to connect a Solana wallet.');
        return;
      }
      await reown.connectSolana();
      return;
    }
    if (reown.configured) {
      reown.connectEvm();
      return;
    }
    if (!injectedProvider) {
      setNotice('No EVM wallet was detected. Install or unlock MetaMask, Rabby, or Coinbase Wallet.');
      return;
    }
    try {
      const accounts = await injectedProvider.request({ method: 'eth_requestAccounts' }) as string[];
      await switchEvmNetwork(injectedProvider, source);
      setInjectedAddress(accounts[0] ?? null);
      setBalanceRefresh((current) => current + 1);
      setNotice('');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'EVM wallet connection was cancelled.');
    }
  }, [injectedProvider, reown, source, sourceIsSolana]);

  const disconnectSource = useCallback(() => {
    if (sourceIsSolana) void reown.disconnectSolana();
    else if (reown.configured) void reown.disconnectEvm();
    else setInjectedAddress(null);
  }, [reown, sourceIsSolana]);

  const selectSource = useCallback(async (chainId: string) => {
    const next = config.sources.find((item) => String(item.chainId) === chainId);
    if (!next || (bridgeEnvironment === 'testnet' && !next.fast)) return;
    setSourceChainId(next.chainId);
    setBalance(null);
    setBalanceStatus('idle');
    setSourceGas(EMPTY_GAS_QUOTE);
    setNotice('');
    if (!next.fast) setMode('standard');
    if (isSolanaSource(next)) {
      try {
        await reown.ensureSolanaNetwork();
      } catch {
        setNotice(`Could not activate ${next.name} in the connected wallet.`);
      }
      return;
    }
    if (!provider || !evmSourceAddress) return;
    try {
      await switchEvmNetwork(provider, next);
      setBalanceRefresh((current) => current + 1);
    } catch {
      setNotice(`The automatic network change to ${next.name} was cancelled.`);
    }
  }, [bridgeEnvironment, config.sources, provider, evmSourceAddress, reown]);

  const prepareBridge = async () => {
    try {
      if (!sourceAddress) {
        await connectSource();
        return;
      }
      if (!stellarWallet.address) {
        stellarWallet.openWalletPicker();
        return;
      }
      if (!validAmount || overBalance) throw new Error('Enter a valid USDC amount before continuing.');
      let liveBalance: bigint;
      if (isSolanaSource(source)) {
        await reown.ensureSolanaNetwork();
        if (!reown.solanaProvider) {
          throw new Error('The connected Solana wallet provider is unavailable.');
        }
        liveBalance = await getSolanaUsdcBalance(
          createSolanaConnection(source),
          sourceAddress,
          source,
        );
      } else {
        if (!provider) throw new Error('The connected EVM wallet provider is unavailable.');
        if (await getActiveChainId(provider) !== source.chainId) {
          await switchEvmNetwork(provider, source);
          setBalanceRefresh((current) => current + 1);
        }
        liveBalance = await getUsdcBalance(provider, sourceAddress, source);
      }
      setBalance(liveBalance);
      setBalanceStatus('ready');
      if (amountUnits > liveBalance) throw new Error('The amount exceeds your source-wallet USDC balance.');
      const liveBps = await fetchCircleFeeRate(config, source.domain, finalityThreshold);
      const liveFee = calculateProtocolFee(amountUnits, liveBps);
      setFeeRateBps(liveBps);
      setFeeFetchedAt(Date.now());
      setFeeStatus('ready');
      setConfirmedMaxFee(addFeeBuffer(liveFee));
      const currentRecipient = await verifyConnectedRecipient();
      await assertCanReceive(currentRecipient, bridgeEnvironment);
      setConfirmedRecipient(currentRecipient);
      setNotice('Review the exact Stellar recipient before creating the irreversible CCTP burn.');
      if (step === 'error' || step === 'complete') setStep('idle');
    } catch (error) {
      setStep('error');
      setNotice(error instanceof Error ? error.message : 'Could not verify the bridge details.');
    }
  };

  const executeBridge = async (lockedRecipient: string) => {
    let submittedBurnHash = '';
    let burnConfirmed = false;
    const toastId = toast.push({
      kind: 'pending',
      title: 'Bridge USDC',
      message: `Verify the CCTP burn in your ${sourceIsSolana ? 'Solana' : 'EVM'} wallet.`,
    });
    // Tracked the moment the burn hash is known, BEFORE its confirmation: a slow, sped-up or
    // multisig burn is never left untracked, and can always be resumed by this hash.
    const trackSubmitted = (hash: string) => {
      submittedBurnHash = hash;
      setBurnHash(hash);
      onTracked({
        hash,
        sourceChainShort: source.short,
        sourceChainName: source.name,
        amount,
        recipient: lockedRecipient,
        environment: bridgeEnvironment,
        mode: activeMode,
        startedAt: Date.now(),
        status: 'attesting',
      });
      setNotice(`Your send was submitted on ${source.name}. Waiting for it to confirm…`);
    };
    try {
      if (!sourceAddress) throw new Error('Connect a source wallet first.');
      if (confirmedMaxFee === null) {
        throw new Error('The Circle fee quote expired. Review a fresh quote before bridging.');
      }
      if (!isSolanaSource(source)) {
        if (!provider) throw new Error('The connected EVM wallet provider is unavailable.');
        if (await getActiveChainId(provider) !== source.chainId) {
          await switchEvmNetwork(provider, source);
        }
        const allowance = await getAllowance(
          provider,
          sourceAddress,
          source.usdc,
          config.messenger,
        );
        if (allowance < amountUnits) {
          setStep('approving');
          setNotice('Approve the exact USDC transfer amount in your EVM wallet.');
          await sendEvmTransaction(
            provider,
            sourceAddress,
            source.usdc,
            buildApprovalCalldata(config.messenger, amountUnits),
          );
        }
      }

      await verifyConnectedRecipient(lockedRecipient);
      const latestBps = await fetchCircleFeeRate(config, source.domain, finalityThreshold);
      const latestFee = calculateProtocolFee(amountUnits, latestBps);
      if (latestFee > confirmedMaxFee) {
        throw new Error(
          'Circle’s fee increased beyond the amount you reviewed. No USDC was burned; review the new quote.',
        );
      }
      setFeeRateBps(latestBps);
      setFeeFetchedAt(Date.now());
      setFeeStatus('ready');
      await verifyConnectedRecipient(lockedRecipient);
      await assertCanReceive(lockedRecipient, bridgeEnvironment);

      if (isSolanaSource(source)) {
        await reown.ensureSolanaNetwork();
        if (!reown.solanaProvider) {
          throw new Error('The connected Solana wallet provider is unavailable.');
        }
        const { burnCost, nativeBalance } = await estimateSolanaBurnFee({
          config,
          source,
          owner: new PublicKey(sourceAddress),
          amount: amountUnits,
          recipient: lockedRecipient,
          maxFee: confirmedMaxFee,
          finalityThreshold,
        });
        setSourceGas({
          status: 'ready',
          approvalRequired: false,
          approvalCost: null,
          burnCost,
          nativeBalance,
        });
        if (nativeBalance < burnCost) {
          throw new Error(
            `Your Solana wallet needs at least ${formatTokenUnits(burnCost, 9, 6)} SOL: the network fee plus the rent for Circle's message account. No USDC was burned.`,
          );
        }
        setNotice(
          `Recipient and fee verified. Estimated burn cost: ${formatTokenUnits(burnCost, 9, 9)} SOL (network fee + message-account rent).`,
        );
        setStep('burning');
        await sendSolanaBurn({
          provider: reown.solanaProvider as SolanaWalletProvider,
          config,
          source,
          ownerAddress: sourceAddress,
          amount: amountUnits,
          recipient: lockedRecipient,
          maxFee: confirmedMaxFee,
          finalityThreshold,
          onSubmitted: trackSubmitted,
        });
      } else {
        if (!provider) throw new Error('The connected EVM wallet provider is unavailable.');
        const burnCalldata = buildBurnCalldata({
          config,
          source,
          amount: amountUnits,
          recipient: lockedRecipient,
          maxFee: confirmedMaxFee,
          finalityThreshold,
        });
        try {
          const [gasPriceHex, burnGasHex, nativeBalanceHex] = await Promise.all([
            provider.request({ method: 'eth_gasPrice' }) as Promise<`0x${string}`>,
            provider.request({
              method: 'eth_estimateGas',
              params: [{ from: sourceAddress, to: config.messenger, data: burnCalldata }],
            }) as Promise<`0x${string}`>,
            provider.request({
              method: 'eth_getBalance',
              params: [sourceAddress, 'latest'],
            }) as Promise<`0x${string}`>,
          ]);
          const burnCost = BigInt(gasPriceHex) * BigInt(burnGasHex);
          const nativeBalance = BigInt(nativeBalanceHex);
          setSourceGas({
            status: 'ready', approvalRequired: false, approvalCost: null, burnCost, nativeBalance,
          });
          if (nativeBalance < burnCost) {
            throw new Error(`Your EVM wallet needs more ${source.nativeSymbol} for the CCTP burn gas.`);
          }
          setNotice(
            `Recipient and fee verified. Estimated burn gas: ${formatTokenUnits(burnCost, source.nativeDecimals, 8)} ${source.nativeSymbol}.`,
          );
        } catch (error) {
          if (error instanceof Error && error.message.includes('needs more')) throw error;
          setNotice('Recipient and fee verified. Review the wallet’s live gas quote before confirming the burn.');
        }
        setStep('burning');
        try {
          await sendEvmTransaction(
            provider,
            sourceAddress,
            config.messenger,
            burnCalldata,
            { onSubmitted: trackSubmitted },
          );
        } catch (error) {
          if (error instanceof TxPendingError) throw new BurnPendingError(error.hash, source.name);
          throw error;
        }
      }
      burnConfirmed = true;
      setStep('attesting');
      setNotice('Circle is producing the CCTP attestation. This can take a few minutes.');

      const attestation = await getAttestation(config, source, submittedBurnHash);
      setStep('forwarding');
      setNotice('Circle attested the burn. Sign the Stellar mint-and-forward transaction.');
      onTransferUpdate(submittedBurnHash, { status: 'forwarding' });
      await verifyConnectedRecipient(lockedRecipient);
      let stellarHash: string | null;
      try {
        stellarHash = await mintAndForward({
          config,
          message: attestation.message,
          attestation: attestation.attestation,
          recipient: lockedRecipient,
          signTransaction: signWithWallet,
          onPreparedFee: (fee) => {
            setStellarPreparedFee(fee);
            setNotice(
              `Review the Stellar mint transaction. Maximum network fee: ${formatXlmStroops(fee)} XLM.`,
            );
          },
        });
      } catch (error) {
        // It may have been received anyway (a relayer, or the mint landed despite the error).
        if (!(await receivedOnStellar(config, attestation.message))) throw error;
        stellarHash = null;
      }
      setStep('complete');
      setNotice('Native USDC has been minted and forwarded to your Stellar wallet.');
      onTransferUpdate(submittedBurnHash, {
        status: 'complete',
        stellarHash,
        error: null,
      });
      toast.update(toastId, {
        kind: 'success',
        title: 'CCTP transfer complete',
        message: 'Native USDC was minted on Stellar.',
        ...(stellarHash ? { hash: stellarHash } : {}),
      });
      setBalanceRefresh((current) => current + 1);
      setAmount('');
      setConfirmedMaxFee(null);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Bridge could not be completed.';
      if (error instanceof BurnPendingError) {
        // Sent, not confirmed yet: tracked below, never "failed" or "not started".
        setStep('idle');
        setNotice(`${message} Press Resume in Recent transfers once it confirms.`);
        if (submittedBurnHash) onTransferUpdate(submittedBurnHash, { status: 'attesting', error: null });
        toast.dismiss(toastId);
        return;
      }
      setStep('error');
      setNotice(message);
      if (submittedBurnHash) {
        const reverted = !burnConfirmed;
        const recorded = reverted
          ? `The send on ${source.name} did not go through (${message}). Nothing left your wallet there.`
          : message;
        onTransferUpdate(submittedBurnHash, { status: 'error', error: recorded });
        toast.update(toastId, {
          kind: 'error',
          title: reverted ? 'Send did not go through' : 'Transfer needs attention',
          message: reverted ? recorded : `${message} Your burn is tracked: resume it from Recent transfers.`,
        });
        return;
      }
      toast.update(toastId, { kind: 'error', title: 'Bridge not started', message });
    }
  };

  const canSubmit = Boolean(
    sourceAddress &&
    (sourceIsSolana ? reown.solanaProvider : provider) &&
    validRecipient &&
    stellarNetworkMatches &&
    validAmount &&
    !overBalance &&
    feeStatus === 'ready' &&
    !sourceGasInsufficient &&
    !busy,
  );

  const ctaLabel = !sourceAddress
    ? 'Connect a source wallet to bridge'
    : !stellarWallet.address
      ? 'Connect a Stellar wallet to bridge'
      : !stellarNetworkMatches
        ? `Stellar wallet must use ${config.stellarNetwork}`
        : amountUnits > MAX_BURN_UNITS
          ? 'Maximum transfer is 10,000,000 USDC'
          : sourceGasInsufficient
            ? `Add ${source.nativeSymbol} for gas`
            : feeStatus === 'loading'
              ? 'Loading live Circle fee…'
              : feeStatus === 'error'
                ? 'Circle fee quote unavailable'
                : stepLabel(step);

  const sourceGasLabel = sourceGas.status === 'loading'
    ? 'Calculating…'
    : sourceGas.status === 'error'
      ? 'Unavailable'
      : sourceGas.status === 'ready' && sourceGas.approvalRequired
        ? `${formatTokenUnits(sourceGas.approvalCost ?? 0n, source.nativeDecimals, 8)} ${source.nativeSymbol} + burn gas`
        : sourceGas.status === 'ready'
          ? `${formatTokenUnits(exactKnownGasCost, source.nativeDecimals, 8)} ${source.nativeSymbol}`
          : '—';
  const stellarFeeLabel = stellarPreparedFee
    ? `${formatXlmStroops(stellarPreparedFee)} XLM max`
    : stellarInclusionFee
      ? `from ${formatXlmStroops(stellarInclusionFee)} XLM + resources`
      : 'Simulated before mint';

  return (
    <Card className="h-full rounded-xl">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ArrowRightLeft size={16} className="text-brand-text" />
          Bridge to Stellar
          <InfoTooltip
            title="Bridge to Stellar"
            content={`Bring native USDC from a supported source network via Circle CCTP V2. It is burned on the source chain, attested by Circle, and minted to your connected Stellar wallet. The destination is fixed to Stellar ${bridgeEnvironment === 'testnet' ? 'Testnet' : 'Mainnet'}.`}
          />
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-center justify-between rounded-lg border border-brand/20 bg-brand/5 px-3 py-2 text-xs">
          <span className="flex items-center gap-2 text-muted-foreground">
            <span className="size-1.5 rounded-full bg-brand" />
            Circle CCTP V2 · {bridgeEnvironment === 'testnet' ? 'Testnet' : 'Mainnet'}
          </span>
          <span className="font-medium text-brand-text">{sourceIsSolana ? 'Solana' : 'EVM'} → Stellar</span>
        </div>

        <SourceWalletPanel
          chainName={source.name}
          address={sourceAddress}
          onConnect={() => void connectSource()}
          onDisconnect={disconnectSource}
        />

        <div className="space-y-3">
          <Label className="eyebrow">From</Label>
          <div className="flex gap-2">
            <Select value={String(source.chainId)} onValueChange={(value) => void selectSource(value)}>
              <SelectTrigger className="h-11 min-w-0 flex-1">
                <span className="flex min-w-0 items-center gap-2">
                  <NetworkIcon chainSymbol={source.short} size={20} />
                  <span className="truncate text-sm font-medium">{source.name}</span>
                </span>
              </SelectTrigger>
              <SelectContent position="popper" sideOffset={4}>
                {config.sources.map((item) => {
                  const unavailableOnTestnet = bridgeEnvironment === 'testnet' && !item.fast;
                  return (
                  <SelectItem
                    key={item.chainId}
                    value={String(item.chainId)}
                    disabled={unavailableOnTestnet}
                    className="py-2"
                  >
                    <span className="flex items-center gap-2.5">
                      <NetworkIcon chainSymbol={item.short} size={22} />
                      <span className="flex flex-col leading-tight">
                        <span className="text-sm font-medium">{item.name}</span>
                        <span className="eyebrow">
                          {unavailableOnTestnet
                            ? 'Standard unavailable on Testnet'
                            : bridgeEnvironment === 'testnet'
                              ? 'Fast only'
                              : item.fast
                                ? 'Standard + Fast'
                                : 'Standard'} · Domain {item.domain}
                        </span>
                      </span>
                    </span>
                  </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
            <Select value="USDC" disabled>
              <SelectTrigger className="h-11 w-[118px] shrink-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent><SelectItem value="USDC">USDC</SelectItem></SelectContent>
            </Select>
          </div>
          <AmountField
            label="Amount to bridge"
            token="USDC"
            value={amount}
            onChange={setAmount}
            loading={balanceStatus === 'loading'}
            balance={balance !== null
              ? `${formatTokenUnits(balance, 6, 6)} USDC`
              : undefined}
            onMax={balance !== null ? () => setAmount(formatTokenUnits(balance, 6, 6).replaceAll(',', '')) : undefined}
            invalid={overBalance || amountUnits > MAX_BURN_UNITS}
            hint={overBalance
              ? 'Amount exceeds your source-wallet balance.'
              : amountUnits > MAX_BURN_UNITS
                ? 'Circle limits a single burn to 10,000,000 USDC.'
                : balanceStatus === 'error' && sourceAddress
                  ? `${source.name} balance is unavailable from the connected wallet.`
                  : undefined}
            hintTone={overBalance || amountUnits > MAX_BURN_UNITS ? 'ember' : 'muted'}
          />
        </div>

        <div className="flex items-center gap-3 py-0.5">
          <span className="rule-soft flex-1" aria-hidden="true" />
          <span className="grid size-7 shrink-0 place-items-center rounded-full border border-border bg-card text-subtle shadow-float-sm">
            <ArrowDown size={12} />
          </span>
          <span className="rule-soft flex-1" aria-hidden="true" />
        </div>

        <div className="space-y-3">
          <Label className="eyebrow">To</Label>
          <AmountField
            label="You receive"
            token={(
              <>
                <span className="relative inline-flex">
                  <span className="inline-flex size-5 items-center justify-center rounded-full bg-brand/10 text-[8px] font-bold text-brand-text">US</span>
                  <span className="absolute -bottom-0.5 -right-0.5 rounded-full ring-2 ring-card">
                    <NetworkIcon chainSymbol="SRB" size={11} />
                  </span>
                </span>
                USDC
              </>
            )}
            value={feeStatus === 'ready' && amountUnits > 0n
              ? formatTokenUnits(estimatedReceiveUnits, 6, 6)
              : ''}
            loading={feeStatus === 'loading'}
          />
        </div>

        <div className="space-y-1.5">
          <Label className="eyebrow">Recipient (Stellar)</Label>
          <div className="flex items-center justify-between gap-2 well rounded-xl px-4 py-3">
            {recipient ? (
              <div className="min-w-0 leading-tight">
                <div className="truncate font-mono text-sm">{shortenAddress(recipient, 6, 6)}</div>
                <div className="text-[10px] text-muted-foreground">
                  Connected wallet · {stellarWallet.network ?? config.stellarNetwork}
                </div>
              </div>
            ) : (
              <span className="text-sm text-muted-foreground">No Stellar wallet connected</span>
            )}
            {!recipient && (
              <Button variant="ghost" size="sm" className="h-7 shrink-0 gap-1 px-2 text-xs" onClick={stellarWallet.openWalletPicker}>
                <Wallet size={12} /> Connect
              </Button>
            )}
          </div>
        </div>

        <fieldset className="grid grid-cols-2 gap-2">
          <legend className="eyebrow mb-2 flex items-center gap-1.5">
            Transfer speed
            <InfoTooltip
              size={11}
              content="Standard waits for finalized confirmations on the source chain. Fast settles sooner using Circle's faster attestation; its fee is shown below."
            />
          </legend>
          <button
            type="button"
            disabled={standardDisabled}
            aria-pressed={activeMode === 'standard'}
            onClick={() => !standardDisabled && setMode('standard')}
            className={`rounded-lg border p-3 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${activeMode === 'standard' ? 'border-brand/50 bg-brand/10' : 'border-border bg-muted/30 hover:bg-muted'}`}
          >
            <span className="flex items-center gap-1.5 text-xs font-semibold"><CircleGauge size={13} /> Standard</span>
            {/* Only an unavailable mode needs a second line: it says why the button is dead. */}
            {standardDisabled && (
              <span className="mt-1 block text-[10px] text-muted-foreground">Unavailable on Testnet</span>
            )}
          </button>
          <button
            type="button"
            disabled={!source.fast}
            aria-pressed={activeMode === 'fast'}
            onClick={() => source.fast && setMode('fast')}
            className={`rounded-lg border p-3 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${activeMode === 'fast' ? 'border-brand/50 bg-brand/10' : 'border-border bg-muted/30 hover:bg-muted'}`}
          >
            <span className="flex items-center gap-1.5 text-xs font-semibold"><Zap size={13} /> Fast</span>
            {!source.fast && (
              <span className="mt-1 block text-[10px] text-muted-foreground">Unavailable on {source.name}</span>
            )}
          </button>
        </fieldset>

        <div className="space-y-2 well rounded-lg p-3.5">
          <div className="flex justify-between gap-4 text-[12.5px]">
            <span className="text-muted-foreground">Circle {activeMode} fee</span>
            <span className="text-right text-foreground">
              {feeStatus === 'ready' ? `${formatTokenUnits(protocolFeeUnits, 6, 6)} USDC` : '—'}
            </span>
          </div>
          <div className="flex justify-between gap-4 text-[12.5px]">
            <span className="text-muted-foreground">{source.name} gas</span>
            <span className="text-right text-foreground">{sourceGasLabel}</span>
          </div>
          <div className="flex justify-between gap-4 text-[12.5px]">
            <span className="text-muted-foreground">Stellar execution</span>
            <span className="text-right text-foreground">{stellarFeeLabel}</span>
          </div>
          {feeStatus === 'ready' && maxProtocolFeeUnits > protocolFeeUnits && amountUnits > 0n && (
            <div className="border-t border-border/60 pt-2 text-[11px] text-muted-foreground">
              Fee-protected minimum: <span className="font-medium text-foreground">{formatTokenUnits(minimumReceiveUnits, 6, 6)} USDC</span>
            </div>
          )}
          {feeFetchedAt && feeStatus === 'ready' && (
            <div className="text-[10px] text-muted-foreground">
              Live Circle quote refreshed {new Date(feeFetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
            </div>
          )}
        </div>

        {sourceGasInsufficient && (
          <InlineNotice tone="error">Your source wallet does not have enough {source.nativeSymbol} for the complete network-fee estimate.</InlineNotice>
        )}
        {feeStatus === 'error' && (
          <InlineNotice tone="error">{feeError} Transfers pause until a verified quote is available.</InlineNotice>
        )}
        {sourceGas.status === 'error' && sourceGas.error && (
          <InlineNotice tone="muted">{sourceGas.error}</InlineNotice>
        )}
        {notice && (
          <InlineNotice tone={step === 'error' ? 'error' : step === 'complete' ? 'success' : 'muted'}>
            {notice}
            {burnHash && (
              <a href={`${source.explorer}${burnHash}${source.explorerSuffix ?? ''}`} target="_blank" rel="noreferrer" className="ml-1 inline-flex items-center gap-1 font-medium underline underline-offset-2">
                View burn <ExternalLink size={10} />
              </a>
            )}
          </InlineNotice>
        )}

        <Button
          onClick={() => void prepareBridge()}
          disabled={(Boolean(sourceAddress) && !canSubmit) || busy}
          className="h-11 w-full text-[14px] font-medium"
        >
          {busy && <Loader2 size={15} className="mr-2 animate-spin" />}
          {ctaLabel}
        </Button>
      </CardContent>

      <RecipientConfirmation
        recipient={confirmedRecipient}
        estimatedReceive={estimatedReceiveUnits}
        currentFee={protocolFeeUnits}
        maximumFee={confirmedMaxFee ?? maxProtocolFeeUnits}
        onCancel={() => {
          setConfirmedRecipient('');
          setConfirmedMaxFee(null);
        }}
        onConfirm={() => {
          const locked = confirmedRecipient;
          setConfirmedRecipient('');
          void executeBridge(locked);
        }}
      />
    </Card>
  );
};

const InlineNotice = ({
  children,
  tone,
}: {
  children: React.ReactNode;
  tone: 'error' | 'success' | 'muted';
}) => (
  <div className={`flex items-start gap-2 rounded-lg border p-2.5 text-xs ${
    tone === 'error'
      ? 'border-ember/20 bg-ember/5 text-ember-text'
      : tone === 'success'
        ? 'border-brand/25 bg-brand/10 text-brand-text'
        : 'border-border bg-muted/30 text-muted-foreground'
  }`}>
    {tone === 'error'
      ? <AlertTriangle size={14} className="mt-0.5 shrink-0" />
      : tone === 'success'
        ? <CheckCircle2 size={14} className="mt-0.5 shrink-0" />
        : <ShieldCheck size={14} className="mt-0.5 shrink-0" />}
    <span>{children}</span>
  </div>
);

const SourceWalletPanel = ({
  chainName,
  address,
  onConnect,
  onDisconnect,
}: {
  chainName: string;
  address: string | null;
  onConnect: () => void;
  onDisconnect: () => void;
}) => address ? (
  <div className="flex items-center justify-between gap-2 rounded-lg border border-brand/30 bg-brand/5 px-3 py-2.5">
    <div className="flex min-w-0 items-center gap-2">
      <span className="relative flex size-2 shrink-0">
        <span className="absolute inline-flex size-full animate-ping rounded-full bg-brand opacity-60" />
        <span className="relative inline-flex size-2 rounded-full bg-brand" />
      </span>
      <div className="min-w-0 leading-tight">
        <div className="truncate font-mono text-sm font-medium">{shortenAddress(address, 6, 6)}</div>
        <div className="text-[10px] text-muted-foreground">Connected · {chainName}</div>
      </div>
    </div>
    <Button variant="ghost" size="sm" className="h-7 shrink-0 px-2 text-xs text-muted-foreground hover:text-foreground" onClick={onDisconnect}>
      Disconnect
    </Button>
  </div>
) : (
  <Button variant="outline" className="h-11 w-full gap-2 text-sm font-semibold" onClick={onConnect}>
    <Wallet size={16} /> Connect Source Wallet
  </Button>
);

const RecipientConfirmation = ({
  recipient,
  estimatedReceive,
  currentFee,
  maximumFee,
  onCancel,
  onConfirm,
}: {
  recipient: string;
  estimatedReceive: bigint;
  currentFee: bigint;
  maximumFee: bigint;
  onCancel: () => void;
  onConfirm: () => void;
}) => (
  <DialogPrimitive.Root open={Boolean(recipient)} onOpenChange={(open) => { if (!open) onCancel(); }}>
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm data-[state=open]:animate-in data-[state=open]:fade-in-0" />
      <DialogPrimitive.Content className="app-shell fixed left-1/2 top-1/2 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-card p-5 shadow-xl data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95">
        <div className="flex items-start justify-between gap-3">
          <div>
            <DialogPrimitive.Title className="text-base font-semibold">Confirm final recipient</DialogPrimitive.Title>
            <DialogPrimitive.Description className="mt-1 text-xs leading-relaxed text-muted-foreground">
              This address is permanently encoded in the CCTP burn. Confirm it before USDC leaves the source chain.
            </DialogPrimitive.Description>
          </div>
          <DialogPrimitive.Close className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"><X size={16} /></DialogPrimitive.Close>
        </div>
        <div className="mt-4 well rounded-lg p-3.5">
          <Label className="eyebrow">Connected Stellar address</Label>
          <code className="mt-2 block break-all text-xs leading-relaxed">{recipient}</code>
        </div>
        <div className="mt-3 space-y-2 well rounded-lg p-3 text-xs">
          <div className="flex justify-between gap-4"><span className="text-muted-foreground">Estimated receive</span><b>{formatTokenUnits(estimatedReceive, 6, 6)} USDC</b></div>
          <div className="flex justify-between gap-4"><span className="text-muted-foreground">Current Circle fee</span><b>{formatTokenUnits(currentFee, 6, 6)} USDC</b></div>
          <div className="flex justify-between gap-4"><span className="text-muted-foreground">Buffered maximum fee</span><b>{formatTokenUnits(maximumFee, 6, 6)} USDC</b></div>
        </div>
        <div className="mt-4 flex gap-2">
          <Button variant="outline" className="flex-1" onClick={onCancel}>Cancel</Button>
          <Button className="flex-1" onClick={onConfirm}>Confirm & bridge</Button>
        </div>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  </DialogPrimitive.Root>
);

/**
 * The Stellar mint fails for an account that does not exist or has no USDC trustline. Checked
 * before the irreversible burn, so the user fixes it first instead of stranding a burn.
 */
const assertCanReceive = async (recipient: string, environment: NetworkKey) => {
  const ready = await receiveReadiness(recipient, CCTP_USDC[environment]);
  if (!ready.exists) throw new Error('Your Stellar account is not activated. Fund it with XLM before bridging.');
  if (!ready.hasTrustline) throw new Error('Add a USDC trustline to your Stellar wallet before bridging, or the mint on Stellar will fail.');
};

/**
 * Was this attested message already received on Stellar (by this app, a relayer, or another
 * device)? Circle's Stellar MessageTransmitter knows; a failed read counts as "not known".
 */
const receivedOnStellar = async (config: CctpConfig, message: Hex): Promise<boolean> => {
  try {
    return await stellarNonceUsed(config, cctpMessageNonce(message));
  } catch {
    return false;
  }
};

const fmtTime = (ms: number): string => new Date(ms).toLocaleTimeString(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

const TransferRow = ({ transfer, onUpdate }: { transfer: BridgeTransfer; onUpdate: BridgeHistoryApi['update'] }) => {
  const transferConfig = getCctpConfig(transfer.environment);
  // Any known source: a transfer started on a build that offered a chain this one does not can
  // still be finished (only Circle's domain is needed).
  const source = findCctpSource(transfer.environment, transfer.sourceChainShort);
  const stellarWallet = useWallet();
  const [resuming, setResuming] = useState(false);
  // A burn that never got its Stellar mint (tab closed, attestation slow, signature rejected) can
  // always be finished: Circle's attestation is fetched again and the mint is signed by the
  // connected wallet. The forwarder delivers to the recipient locked in the burn, whoever signs,
  // and a message that was already received is detected first (never minted twice).
  const canResume = !transfer.stellarHash && transfer.status !== 'complete' && transfer.environment === NETWORK_KEY &&
    Boolean(source) && !transferConfig.disabled;
  const resume = async () => {
    if (!source) return;
    const signer = stellarWallet.address?.trim() ?? '';
    if (!signer) {
      stellarWallet.openWalletPicker();
      onUpdate(transfer.hash, { error: 'Connect a Stellar wallet to finish this transfer.' });
      return;
    }
    setResuming(true);
    try {
      // A burn that reverted, or was never mined, will never be attested: say so instead of waiting.
      const burn = await getSourceBurnStatus(source, transfer.hash, transfer.startedAt);
      if (burn === 'failed' || burn === 'dropped') {
        onUpdate(transfer.hash, {
          status: 'error',
          error: burn === 'failed'
            ? `The send on ${source.name} did not go through (it reverted). Nothing left your wallet there.`
            : `The send on ${source.name} was never confirmed (dropped or replaced). Nothing left your wallet with it; if it was sped up, resume the new transaction hash instead.`,
        });
        return;
      }
      onUpdate(transfer.hash, { status: 'attesting', error: null });
      const attestation = await getAttestation(transferConfig, source, transfer.hash);
      // The attested message is the source of truth for what arrives and where.
      let decoded: ReturnType<typeof decodeForwarderMessage> | null = null;
      try {
        decoded = decodeForwarderMessage(attestation.message);
      } catch {
        decoded = null;
      }
      if (decoded) {
        onUpdate(transfer.hash, {
          recipient: decoded.recipient,
          amount: formatTokenUnits(decoded.amount, 6, 6).replaceAll(',', ''),
        });
      }
      if (await receivedOnStellar(transferConfig, attestation.message)) {
        onUpdate(transfer.hash, { status: 'complete', error: null });
        return;
      }
      onUpdate(transfer.hash, { status: 'forwarding' });
      let stellarHash: string | null;
      try {
        stellarHash = await mintAndForward({
          config: transferConfig,
          message: attestation.message,
          attestation: attestation.attestation,
          recipient: signer,
          signTransaction: signWithWallet,
        });
      } catch (error) {
        if (!(await receivedOnStellar(transferConfig, attestation.message))) throw error;
        stellarHash = null;
      }
      onUpdate(transfer.hash, { status: 'complete', stellarHash, error: null });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not finish the transfer.';
      onUpdate(transfer.hash, {
        status: 'error',
        error: error instanceof TxPendingError
          ? message
          : `${message} Your burn is safe; press Resume to try again.`,
      });
    } finally {
      setResuming(false);
    }
  };
  const amountText = /^\d+(\.\d+)?$/.test(transfer.amount)
    ? Number(transfer.amount).toLocaleString(undefined, { maximumFractionDigits: 6 })
    : '—';
  return (
    <div className="flex items-start gap-3 well rounded-lg p-3.5">
      <div className="mt-0.5 shrink-0">
        {transfer.status === 'complete'
          ? <CheckCircle2 size={16} className="text-brand-text" />
          : transfer.status === 'error'
            ? <AlertTriangle size={16} className="text-ember-text" />
            : <Loader2 size={16} className={`${resuming ? 'animate-spin' : ''} text-brand-text`} />}
      </div>
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex items-center gap-1.5 text-sm font-medium">
          <span className="tabular-nums">{amountText}</span>
          <span>USDC</span><span className="text-muted-foreground">·</span>
          <span className="truncate text-muted-foreground">{transfer.sourceChainName} → Stellar</span>
        </div>
        <div className={`flex flex-wrap items-center gap-x-2 text-xs ${transfer.status === 'error' ? 'text-ember-text' : transfer.status === 'complete' ? 'text-brand-text' : 'text-muted-foreground'}`}>
          {transfer.status === 'complete'
            ? <span>Completed {fmtTime(transfer.updatedAt)}</span>
            : transfer.status === 'forwarding'
              ? <span>Circle attested · awaiting Stellar signature</span>
              : transfer.status === 'attesting'
                ? <span>{transfer.error ?? 'Sent · waiting for the source chain and Circle'}</span>
                : <span>{transfer.error ?? 'Transfer needs attention'}</span>}
          <span className="capitalize">· {transfer.mode}</span>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {source && (
          <a href={`${source.explorer}${transfer.hash}${source.explorerSuffix ?? ''}`} target="_blank" rel="noreferrer" className="text-muted-foreground hover:text-foreground" title="View CCTP burn"><ExternalLink size={14} /></a>
        )}
        {canResume && (
          <Button size="sm" variant="outline" className="h-7 gap-1 px-2 text-xs" disabled={resuming} onClick={() => void resume()} title="Fetch Circle's attestation again and finish the Stellar mint">
            {resuming ? <Loader2 size={12} className="animate-spin" /> : <RotateCcw size={12} />} Resume
          </Button>
        )}
        {transfer.stellarHash && (
          <a href={transfer.environment === NETWORK_KEY ? explorerTx(transfer.stellarHash) : `${transfer.environment === 'testnet' ? 'https://stellar.expert/explorer/testnet/tx/' : 'https://stellar.expert/explorer/public/tx/'}${transfer.stellarHash}`} target="_blank" rel="noreferrer" className="text-brand-text hover:text-foreground" title="View Stellar transaction"><CheckCircle2 size={14} /></a>
        )}
      </div>
    </div>
  );
};

/** Wall-clock time for event handlers (kept out of render). */
const nowMs = () => Date.now();

const EVM_TX_HASH = /^0x[0-9a-fA-F]{64}$/;
/** A base58 Solana signature (64 bytes encode to 87–88 characters). */
const SOLANA_SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{86,88}$/;

/**
 * Track a burn this browser does not know about (sent from another device, a sped-up copy with a
 * new hash, a record lost from storage) by its source chain and burn transaction hash. It then
 * appears in Recent transfers, where Resume fetches Circle's attestation and finishes the mint.
 */
const ResumeByHash = ({
  transfers,
  onTracked,
}: {
  transfers: BridgeTransfer[];
  onTracked: BridgeHistoryApi['track'];
}) => {
  const stellarWallet = useWallet();
  const sources = knownCctpSources(NETWORK_KEY);
  const [short, setShort] = useState(sources[0]?.short ?? '');
  const [hash, setHash] = useState('');
  const [note, setNote] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);
  const source = sources.find((s) => s.short === short);
  const trimmed = hash.trim();
  const validHash = source ? (isSolanaSource(source) ? SOLANA_SIGNATURE.test(trimmed) : EVM_TX_HASH.test(trimmed)) : false;
  const add = () => {
    if (!source || !validHash) {
      setNote({ tone: 'error', text: source && isSolanaSource(source) ? 'Enter the Solana transaction signature of the burn.' : 'Enter the 0x… transaction hash of the burn (66 characters).' });
      return;
    }
    const key = isSolanaSource(source) ? trimmed : trimmed.toLowerCase();
    if (transfers.some((t) => t.hash.toLowerCase() === key.toLowerCase())) {
      setNote({ tone: 'error', text: 'That transfer is already in Recent transfers.' });
      return;
    }
    onTracked({
      hash: key,
      sourceChainShort: source.short,
      sourceChainName: source.name,
      // Read from Circle's attested message on Resume.
      amount: '',
      recipient: stellarWallet.address?.trim() ?? '',
      environment: NETWORK_KEY,
      mode: 'standard',
      startedAt: nowMs(),
      status: 'attesting',
    });
    setHash('');
    setNote({ tone: 'success', text: 'Tracked. Press Resume on it in Recent transfers to finish it on Stellar.' });
  };
  return (
    <div className="panel rounded-xl p-5">
      <h3 className="flex items-center gap-2 font-display text-[15px] font-medium tracking-[-0.015em]">
        <RotateCcw size={16} className="text-brand-text" /> Resume a transfer by its burn transaction hash
        <InfoTooltip content="For a burn this browser is not tracking: sent from another device, sped up in your wallet (a new hash), or cleared from this list. The USDC always goes to the Stellar address locked in the burn." />
      </h3>
      <div className="mt-3 flex flex-col gap-2 sm:flex-row">
        <Select value={short} onValueChange={(value) => { setShort(value); setNote(null); }}>
          <SelectTrigger className="h-10 sm:w-[170px]" aria-label="Source chain of the burn">
            <span className="flex min-w-0 items-center gap-2">
              {source && <NetworkIcon chainSymbol={source.short} size={18} />}
              <span className="truncate text-sm">{source?.name ?? 'Source chain'}</span>
            </span>
          </SelectTrigger>
          <SelectContent position="popper" sideOffset={4}>
            {sources.map((item) => (
              <SelectItem key={item.short} value={item.short} className="py-1.5">
                <span className="flex items-center gap-2"><NetworkIcon chainSymbol={item.short} size={18} />{item.name}</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input
          value={hash}
          onChange={(event) => { setHash(event.target.value); setNote(null); }}
          placeholder={source && isSolanaSource(source) ? 'Solana signature' : '0x… burn transaction hash'}
          className="h-10 min-w-0 flex-1 font-mono text-xs"
          spellCheck={false}
          autoComplete="off"
          aria-label="Burn transaction hash"
        />
        <Button variant="outline" className="h-10 shrink-0" onClick={add} disabled={!trimmed}>Track</Button>
      </div>
      {note && (
        <div className="mt-2">
          <InlineNotice tone={note.tone}>{note.text}</InlineNotice>
        </div>
      )}
    </div>
  );
};

const TransferHistory = ({ transfers, onClear, onUpdate }: { transfers: BridgeTransfer[]; onClear: () => void; onUpdate: BridgeHistoryApi['update'] }) => {
  if (transfers.length === 0) return null;
  return (
    <div className="panel rounded-xl p-5">
      <div className="flex items-center justify-between">
        <h3 className="flex items-center gap-2 font-display text-[15px] font-medium tracking-[-0.015em]">
          <History size={17} className="text-brand-text" /> Recent transfers
          <InfoTooltip content="Each CCTP burn is tracked from the moment it is sent, through Circle's attestation and the Stellar mint." />
        </h3>
        <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground" onClick={onClear} title="Clear finished and failed transfers (ones still in progress stay)">Clear</Button>
      </div>
      <div className="mt-4 space-y-2">{transfers.map((transfer) => <TransferRow key={transfer.hash} transfer={transfer} onUpdate={onUpdate} />)}</div>
    </div>
  );
};

const BridgeSection = () => {
  const { transfers, track, update, clear } = useBridgeHistory();
  const activeTransfers = transfers.filter((transfer) => transfer.environment === NETWORK_KEY);
  const config = getCctpConfig(NETWORK_KEY);
  const unavailable = config.disabled ?? (config.sources.length === 0 ? 'No source chain is configured for this build.' : null);
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-12">
        <div className="lg:col-span-6">
          {unavailable ? (
            <Card className="h-full rounded-xl">
              <CardHeader>
                <CardTitle className="flex items-center gap-2"><ArrowRightLeft size={16} className="text-brand-text" /> Bridge to Stellar</CardTitle>
              </CardHeader>
              <CardContent><InlineNotice tone="error">{unavailable}</InlineNotice></CardContent>
            </Card>
          ) : (
            <BridgePanel onTracked={track} onTransferUpdate={update} />
          )}
        </div>
        <div className="space-y-6 lg:col-span-6">
          <div className="panel rounded-xl p-5">
            <h3 className="flex items-center gap-2 font-display text-[15px] font-medium tracking-[-0.015em]">
              <ShieldCheck size={17} className="text-brand-text" /> Powered by Circle CCTP V2
              <InfoTooltip
                title="Circle CCTP V2"
                content="Native USDC is burned on the source chain, attested by Circle, and minted through the protected Stellar Forwarder. Native USDC end to end, Standard and Fast modes, live Circle fee protection, and the recipient is confirmed before the irreversible burn."
              />
            </h3>
            <a href="https://developers.circle.com/cctp/references/stellar" target="_blank" rel="noreferrer" className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-brand-text hover:underline">
              Circle CCTP on Stellar <ExternalLink size={11} />
            </a>
          </div>
          {!config.disabled && <ResumeByHash transfers={activeTransfers} onTracked={track} />}
          <TransferHistory
            transfers={activeTransfers}
            onClear={() => clear(NETWORK_KEY)}
            onUpdate={update}
          />
        </div>
      </div>
    </div>
  );
};

export default BridgeSection;
