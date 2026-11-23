import { StrKey } from '@stellar/stellar-sdk';
import type { UstryContractSet } from './series';

/**
 * Who a receipt, PT or YT transfer may go to.
 *
 * Tokens sent to a contract that cannot send them back are lost for good. The series, the market,
 * the three claim tokens and the USTRY token itself cannot return them (the series has no way to
 * move them out), so those are refused outright. Any other contract address might be a smart
 * wallet or might be a dead end, so it needs an explicit confirmation.
 */
export type RecipientCheck =
  | { kind: 'empty' }
  | { kind: 'invalid'; message: string }
  /** The sender's own address: pointless, and a typo is the usual cause. */
  | { kind: 'self'; message: string }
  /** One of this series' own contracts. Never allowed. */
  | { kind: 'own-contract'; message: string }
  /** Any other `C…` address. Allowed only after an explicit confirmation. */
  | { kind: 'contract'; message: string }
  | { kind: 'account' };

export const CONTRACT_RECIPIENT_WARNING =
  'This is a contract address. Contracts usually cannot send tokens back, so anything sent here may be lost for good.';

/** The contracts a user must never send tokens to. */
export function ownContracts(c: Pick<UstryContractSet, 'series' | 'asset' | 'receipt' | 'pt' | 'yt'> &
  Partial<Pick<UstryContractSet, 'market' | 'oracle'>>): string[] {
  return [c.series, c.market, c.receipt, c.pt, c.yt, c.asset, c.oracle].filter(
    (x): x is string => typeof x === 'string' && x.length > 0,
  );
}

export function checkRecipient(
  recipient: string,
  c: Parameters<typeof ownContracts>[0],
  sender?: string | null,
): RecipientCheck {
  const to = recipient.trim();
  if (!to) return { kind: 'empty' };
  if (to.startsWith('M'))
    return { kind: 'invalid', message: 'Muxed (M…) addresses are not supported. Use the plain G… address.' };
  const isAccount = StrKey.isValidEd25519PublicKey(to);
  const isContract = StrKey.isValidContract(to);
  if (!isAccount && !isContract)
    return { kind: 'invalid', message: 'That is not a valid Stellar address. It should start with G or C.' };
  if (sender && to === sender)
    return { kind: 'self', message: 'That is your own address. Enter the address you are sending to.' };
  if (isContract && ownContracts(c).includes(to))
    return {
      kind: 'own-contract',
      message:
        'That is one of this series’ own contracts. Tokens sent there cannot be recovered, so the transfer is blocked.',
    };
  if (isContract) return { kind: 'contract', message: CONTRACT_RECIPIENT_WARNING };
  return { kind: 'account' };
}

/** Throws unless the transfer may go ahead. `confirmedContract` is the user's explicit yes. */
export function assertRecipient(
  recipient: string,
  c: Parameters<typeof ownContracts>[0],
  sender: string | null,
  confirmedContract: boolean,
) {
  const check = checkRecipient(recipient, c, sender);
  if (check.kind === 'empty') throw new Error('Enter a recipient address.');
  if (check.kind === 'invalid' || check.kind === 'self' || check.kind === 'own-contract')
    throw new Error(check.message);
  if (check.kind === 'contract' && !confirmedContract)
    throw new Error('Confirm that you want to send to a contract address, or use a G… address.');
}
