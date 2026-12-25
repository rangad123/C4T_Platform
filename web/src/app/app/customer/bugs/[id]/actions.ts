'use server'

import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { closeModal } from '@/lib/navigation/close-modal'
import { actionFetch } from '@/lib/api/action-fetch'
import { ApiError } from '@/lib/api/types'
import { requireRole } from '@/lib/auth/session'
import { bugHref, listFrom } from '@/lib/admin/bug-back'
import { formString, formTrimmed } from '@/lib/form-data'
import { BUG_STATUSES } from '@/lib/domain/enums'

/**
 * Server Actions for the customer's bug detail page.
 *
 * Subset of `admin/bugs/[id]/actions.ts` — only `addBugComment` and
 * `moveBugStatus` (customer's only writable actions per policy.ts: no
 * severity/classification change, no attachment removal, no delete).
 */

const LIST_PATH = '/app/customer/bugs'

// Every status, FEATURE_REQUEST included: a hand-kept copy left it out, so
// choosing "Feature request" (which the API offers on new bugs) was refused here.
const STATUSES: readonly string[] = BUG_STATUSES

const NOTE_REQUIRED_STATUSES: readonly string[] = ['REJECTED', 'WONT_FIX']

function detailPath(id: string): string {
  return `${LIST_PATH}/${id}`
}

/**
 * The comment form lives on the Comments tab, so a refusal must land there:
 * without `section` it opened the Report tab, where neither the message nor
 * the form is shown, and the comment looked lost without a word.
 */
function commentFailurePath(id: string, from: string | undefined, reason: string): string {
  return bugHref(`${detailPath(id)}?section=comments&error=comment:${reason}`, from)
}

/** `from` is the list the bug page was opened from, kept so its breadcrumb still leads there. */
function failurePath(id: string, from: string | undefined, panel: string, reason: string): string {
  return bugHref(`${detailPath(id)}?error=${panel}:${reason}`, from)
}

function reasonFor(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return 'forbidden'
    if (error.status === 404) return 'missing'
    if (error.status === 409) return 'conflict'
    if (error.status === 422) return 'invalid'
  }
  return 'failed'
}

export async function moveBugStatus(formData: FormData): Promise<void> {
  await requireRole(['CUSTOMER'])

  const id = formTrimmed(formData, 'id')
  const from = listFrom(formTrimmed(formData, 'from'), 'customer')
  if (!id) redirect(LIST_PATH)

  const status = formTrimmed(formData, 'status')
  const note = formTrimmed(formData, 'note')
  const duplicateOfId = formTrimmed(formData, 'duplicateOfId')
  const clearDuplicate = formString(formData, 'clearDuplicate') === 'on'

  if (!status) redirect(failurePath(id, from, 'status', 'no-change'))
  if (!STATUSES.includes(status)) redirect(failurePath(id, from, 'status', 'invalid'))
  if (NOTE_REQUIRED_STATUSES.includes(status) && !note) {
    redirect(failurePath(id, from, 'status', 'note-required'))
  }
  if (status === 'DUPLICATE' && !duplicateOfId) {
    redirect(failurePath(id, from, 'status', 'duplicate-required'))
  }

  const body: Record<string, unknown> = { status }
  if (note) body.note = note
  if (status === 'DUPLICATE') body.duplicateOfId = duplicateOfId
  else if (clearDuplicate) body.duplicateOfId = null

  let reason: string | null = null
  try {
    await actionFetch(`bugs/${id}/status`, { method: 'POST', body })
  } catch (error) {
    // A 400 here is the pasted duplicate id: missing, the bug itself, or on another project.
    reason =
      status === 'DUPLICATE' && error instanceof ApiError && error.status === 400
        ? 'duplicate-target'
        : reasonFor(error)
  }
  if (reason) redirect(failurePath(id, from, 'status', reason))

  revalidatePath(LIST_PATH)
  revalidatePath(detailPath(id))
  // Drop `?edit=` so the dialog closes on the saved state, keeping the way back.
  closeModal(bugHref(detailPath(id), from))
}

export async function addBugComment(formData: FormData): Promise<void> {
  await requireRole(['CUSTOMER'])

  const id = formTrimmed(formData, 'id')
  const from = listFrom(formTrimmed(formData, 'from'), 'customer')
  if (!id) redirect(LIST_PATH)

  const body = formTrimmed(formData, 'body')
  if (!body) redirect(commentFailurePath(id, from, 'empty'))

  let reason: string | null = null
  try {
    // A customer can never post internally — the API gates `isInternal` on
    // bug.comment_internal regardless, but omitting the field entirely here
    // means this form never even offers the checkbox to begin with.
    await actionFetch(`bugs/${id}/comments`, { method: 'POST', body: { body, isInternal: false } })
  } catch (error) {
    reason = reasonFor(error)
  }
  if (reason) redirect(commentFailurePath(id, from, reason))

  revalidatePath(LIST_PATH)
  revalidatePath(detailPath(id))
  // Back to the Comments tab without the error of an earlier attempt.
  redirect(bugHref(`${detailPath(id)}?section=comments`, from))
}
