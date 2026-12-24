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
