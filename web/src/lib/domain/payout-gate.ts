/**
 * Why a tester cannot ask to be paid right now, in the order the tester has
 * to fix it, or null when they can. Both tester pages that offer "Request a
 * payout" key off this one answer, so they cannot disagree: the dashboard used
 * to disable the button for an unverified email without saying why, and the
 * profile offered it and failed on submit.
 *
 * The flags come from `GET /transactions/payouts/mine`; the API enforces the
 * same rules on `POST /transactions/payouts/request`.
 */
export type PayoutBlocker = 'open-request' | 'no-account' | 'below-minimum' | 'email-unverified'

export function payoutBlocker(state: {
  openRequest: unknown
  hasPaymentAccount: boolean
  meetsMinimum: boolean
  emailVerified: boolean
}): PayoutBlocker | null {
  if (state.openRequest) return 'open-request'
  if (!state.hasPaymentAccount) return 'no-account'
  if (!state.meetsMinimum) return 'below-minimum'
  if (!state.emailVerified) return 'email-unverified'
  return null
}

/** A wallet in another currency than the payment details, from `otherWallets`. */
export interface OtherWallet {
  currency: string
  availableMinor: string
  requestedMinor: string
}

/**
 * The money a tester holds in other currencies, as one line, or null when
 * there is none. Each currency is its own wallet: a balance in rupees is never
 * added to one in dollars, so it is shown beside it instead of disappearing.
 */
export function otherWalletsLine(
  wallets: readonly OtherWallet[] | undefined,
  format: (amountMinor: string, currency: string) => string,
): string | null {
  const shown = (wallets ?? []).filter((w) => w.availableMinor !== '0' || w.requestedMinor !== '0')
  if (shown.length === 0) return null
  const parts = shown.map((w) =>
    w.requestedMinor === '0'
      ? `${format(w.availableMinor, w.currency)} available`
      : `${format(w.availableMinor, w.currency)} available and ${format(w.requestedMinor, w.currency)} requested`,
  )
  return `Also held in another currency: ${parts.join('; ')}.`
}

/**
 * What a tester is still owed across their wallets, as "₹1,500.00 and
 * $20.00", or null when nothing: what is available plus what is in an open
 * request, which has not been sent yet. Takes the main wallet and
 * `otherWallets` from `GET /transactions/payouts/:testerId`.
 */
export function owedAmounts(
  wallets: readonly OtherWallet[],
  format: (amountMinor: string, currency: string) => string,
): string | null {
  const parts = wallets.flatMap((w) => {
    const owed = BigInt(w.availableMinor) + BigInt(w.requestedMinor)
    return owed > 0n ? [format(owed.toString(), w.currency)] : []
  })
  return parts.length > 0 ? parts.join(' and ') : null
}

/**
 * How a ledger row reads on the tester's own statement. Only a credit and a
 * payout move the wallet. Any other row that names the tester (a legacy
 * "release" imported as an adjustment, for one) changes nothing, so it is
 * neither called a credit nor given a plus sign: shown as "+₹500 Credit" it
 * read as money the wallet never received.
 */
export function ledgerMovement(type: string): { label: string | null; sign: '+' | '−' | '' } {
  if (type === 'TESTER_EARNING') return { label: 'Credit', sign: '+' }
  if (type === 'TESTER_PAYOUT') return { label: 'Debit', sign: '−' }
  return { label: null, sign: '' }
}
