'use server'

import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { ApiError } from '@/lib/api/types'
import { actionFetch } from '@/lib/api/action-fetch'
import { requirePermission } from '@/lib/auth/session'
import { formTrimmed } from '@/lib/form-data'
import { PAYMENT_METHODS } from '@/lib/domain/enums'

/**
 * Server Actions for a single ledger entry.
 *
 * EVERY export in this module is an async function. A `'use server'` file whose
 * exports include a type, a const or a class silently unregisters every action
 * in it, and the form then fails at runtime with an opaque
 * UnrecognizedActionError.
 *
 * The API is the enforcement point (it holds the audit log and the
 * `transaction.write` gate), but a Server Action is a public POST endpoint, so
 * the permission is re-checked here rather than trusted from the render that
 * produced the form.
 *
 * PATCH transactions/:id accepts description, externalRef, plus (§21-27)
 * paymentMethod, paymentAccountId, paidAmountMinor, tdsAmountMinor,
 * buildOrContestRef. Amount, currency, type and the linked records are
 * immutable by design: correcting a wrong amount means recording an ADJUSTMENT
 * against it, which is what keeps the ledger auditable.
 */

/**
 * Major units → minor units, by string surgery rather than `amount * 100` —
 * same reasoning and same shape as `toMinorUnits` in `new/page.tsx` (IEEE 754
 * makes `19.99 * 100` come out `1998.9999999999998`). Null for empty/zero,
 * which the caller below treats as "no change" for these optional fields.
 */
function toMinorUnitsOrNull(input: string): string | null {
  const cleaned = input.replace(/[\s,]/g, '')
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null
  const [whole, fraction = ''] = cleaned.split('.')
  const minor = `${whole}${`${fraction}00`.slice(0, 2)}`.replace(/^0+(?=\d)/, '')
  if (/^0+$/.test(minor) || minor.length > 15) return null
  return minor
}

/** `0`, `0.0` or `0.00`: an explicit zero, as opposed to a blank field. */
function isZero(input: string): boolean {
  return /^0+(\.0{1,2})?$/.test(input.replace(/[\s,]/g, ''))
}

/**
 * Module-private: a `'use server'` file may only export async functions, so a
 * shared helper has to stay unexported or every action in the file silently
 * stops being registered.
 */
const BASE = '/app/admin/transactions'

function saveFailure(error: unknown): string {
  const code = error instanceof ApiError ? error.status : 0
  if (code === 403) return 'tx-forbidden'
  if (code === 404) return 'tx-missing'
  if (code === 409) return 'tx-conflict'
  if (code === 400 || code === 422) return 'tx-invalid'
  return 'tx-failed'
}

function revalidate(id: string): void {
  revalidatePath('/app/admin/transactions')
  revalidatePath(`/app/admin/transactions/${id}`)
}

/**
 * The description and the external reference — the two fields that exist so a
 * row can be matched back to an invoice or a bank statement.
 *
 * Both are sent as `''` when empty, never `null`: the patch schema types them
 * as optional strings, and a null would come back as a 422 rather than
 * clearing the field.
 */
export async function saveTransactionDetails(formData: FormData): Promise<void> {
  await requirePermission('transaction.write')

  const id = formTrimmed(formData, 'id')
  if (!id) return

  let notice = 'tx-details-saved'
  try {
    await actionFetch<{ id: string }>(`transactions/${id}`, {
      method: 'PATCH',
      body: {
        description: formTrimmed(formData, 'description').slice(0, 1000),
        externalRef: formTrimmed(formData, 'externalRef').slice(0, 120),
      },
    })
  } catch (error) {
    notice = saveFailure(error)
  }

  revalidate(id)
  redirect(`${BASE}/${id}?notice=${notice}`)
}

/**
 * §21-27's payout fields. Unlike `saveTransactionDetails`, the two amount
 * fields are OMITTED rather than sent as `''` when blank — the API types them
 * as `z.coerce.bigint()`, which throws on an empty string instead of treating
 * it as "clear this field" the way the string fields above do. Leaving a
 * money field blank here means "no change", not "set to zero".
 */
export async function savePayoutDetails(formData: FormData): Promise<void> {
  await requirePermission('transaction.write')

  const id = formTrimmed(formData, 'id')
  if (!id) return

  const paymentMethod = formTrimmed(formData, 'paymentMethod')
  const paidAmount = formTrimmed(formData, 'paidAmount')
  const tdsAmount = formTrimmed(formData, 'tdsAmount')
  const paidAmountMinor = toMinorUnitsOrNull(paidAmount)
  // "0" sets the TDS back to zero, so a TDS recorded by mistake can be taken
  // off again. It used to read as "no change" and report the save as done.
  const tdsAmountMinor = isZero(tdsAmount) ? '0' : toMinorUnitsOrNull(tdsAmount)
  const buildOrContestRef = formTrimmed(formData, 'buildOrContestRef')

  // A typed amount that is not one was dropped and reported as saved.
  if ((paidAmount && !paidAmountMinor && !isZero(paidAmount)) || (tdsAmount && !tdsAmountMinor)) {
    redirect(`${BASE}/${id}?notice=tx-invalid`)
  }

  let notice = 'tx-payout-saved'
  try {
    await actionFetch<{ id: string }>(`transactions/${id}`, {
      method: 'PATCH',
      body: {
        ...((PAYMENT_METHODS as readonly string[]).includes(paymentMethod)
          ? { paymentMethod }
          : {}),
        ...(paidAmountMinor
          ? { paidAmountMinor }
          : isZero(paidAmount)
            ? { paidAmountMinor: '0' }
            : {}),
        ...(tdsAmountMinor ? { tdsAmountMinor } : {}),
        buildOrContestRef: buildOrContestRef.slice(0, 160),
      },
    })
  } catch (error) {
    notice = saveFailure(error)
  }

  revalidate(id)
  redirect(`${BASE}/${id}?notice=${notice}`)
}

/**
 * Remove a payout or a credit recorded in error. The API refuses a payout that
 * settled the tester's request, a credit already paid out or drawn from a
 * build's locked funds, and anything else, and keeps the removed row and the
 * reason in the audit log.
 *
 * The row is gone afterwards, so this returns to the tester's Payment tab when
 * there is one to return to, and to the ledger otherwise.
 */
export async function removePayoutAction(formData: FormData): Promise<void> {
  await requirePermission('transaction.write')

  const id = formTrimmed(formData, 'id')
  const reason = formTrimmed(formData, 'reason').slice(0, 500)
  const testerProfileId = formTrimmed(formData, 'testerProfileId')
  const credit = formTrimmed(formData, 'type') === 'TESTER_EARNING'
  if (!id) return
  if (reason.length < 5) redirect(`${BASE}/${id}?notice=tx-remove-reason`)

  try {
    await actionFetch<unknown>(`transactions/${id}`, { method: 'DELETE', body: { reason } })
  } catch (error) {
    const code = error instanceof ApiError ? error.status : 0
    const message = error instanceof ApiError ? error.message : ''
    const notice =
      code === 400 && message.includes('settled')
        ? 'tx-remove-settled'
        : code === 400 && message.includes('already been paid out')
          ? 'tx-remove-paid'
          : code === 400 && message.includes('funds locked')
            ? 'tx-remove-drawn'
            : code === 400 || code === 422
              ? 'tx-remove-reason'
              : saveFailure(error)
    redirect(`${BASE}/${id}?notice=${notice}`)
  }

  revalidate(id)
  if (/^[a-z0-9]+$/i.test(testerProfileId)) {
    revalidatePath(`/app/admin/testers/${testerProfileId}`)
    redirect(
      `/app/admin/testers/${testerProfileId}?section=payment&notice=${credit ? 'credit-removed' : 'payout-removed'}`,
    )
  }
  redirect(BASE)
}
