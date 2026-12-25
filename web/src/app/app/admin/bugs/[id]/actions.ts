'use server'

import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { closeModal } from '@/lib/navigation/close-modal'
import { actionFetch } from '@/lib/api/action-fetch'
import { ApiError } from '@/lib/api/types'
import { requireRole } from '@/lib/auth/session'
import { bugHref, listFrom } from '@/lib/admin/bug-back'
import { formString, formTrimmed } from '@/lib/form-data'
import { BUG_SEVERITIES, BUG_STATUSES } from '@/lib/domain/enums'

/**
 * Server Actions for bug triage.
 *
 * EVERY export here is an async function. A `const` or a `type` exported from a
 * `'use server'` module silently unregisters every action in the file, and the
 * forms then fail at runtime with an opaque UnrecognizedActionError — so the
 * enum lists and helpers below stay module-private, and the page keeps its own
 * copy of the option lists it renders.
 *
 * Every action re-authorises. Rendering a form only on a page behind
 * `requireRole` is not a security boundary: an action is a POST endpoint that
 * can be hit without going through the UI at all.
 *
 * FAILURE HANDLING. These are plain `<form action={...}>` submissions with no
 * client state, so there is no `useActionState` to carry an error back. Instead
 * a failed action redirects to the detail page with `?error=<panel>:<reason>`,
 * and the page maps the reason to fixed copy inside the panel that raised it.
 * Only the codes below are ever emitted, and the page renders its own strings
 * for them — nothing from the URL is echoed into the page.
 *
 * A SUCCEEDING action redirects to the clean detail path for the same reason.
 * `revalidatePath` alone re-renders at the *current* URL, so after one failed
 * submit the `?error=` parameter would survive every later save and leave a
 * banner contradicting what just happened.
 */

const LIST_PATH = '/app/admin/bugs'

const SEVERITIES: readonly string[] = BUG_SEVERITIES

// Every status, FEATURE_REQUEST included: a hand-kept copy left it out, so
// choosing "Feature request" (which the API offers on new bugs) was refused here.
const STATUSES: readonly string[] = BUG_STATUSES

/**
 * The two moves the API refuses without a note — `changeBugStatusSchema`'s
 * third refine. Checked here as well so the common mistake comes back as
 * readable copy in the form rather than a 422 hitting the error boundary.
 */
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

/** Maps an API failure to one of the page's known reason codes. */
function reasonFor(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return 'forbidden'
    if (error.status === 404) return 'missing'
    if (error.status === 409) return 'conflict'
    if (error.status === 422) return 'invalid'
  }
  return 'failed'
}

/**
 * Severity — the triage judgement the API reserves for platform staff.
 *
 * Severity only, deliberately. `POST /bugs/:id/triage` is an alias for
 * `/status` and accepts a `note` too, but the service records the note in
 * `bugStatusHistory` ONLY when the status also changes — a note sent with a
 * severity-only change is accepted and then dropped. Rather than offer a field
 * that silently discards what you typed, the note lives in the status form,
 * which is the only place it is persisted.
 */
export async function triageBugSeverity(formData: FormData): Promise<void> {
  await requireRole(['ADMIN', 'SUB_ADMIN'])

  const id = formTrimmed(formData, 'id')
  const from = listFrom(formTrimmed(formData, 'from'), 'admin')
  if (!id) redirect(LIST_PATH)

  const severity = formTrimmed(formData, 'severity')
  if (!SEVERITIES.includes(severity)) redirect(failurePath(id, from, 'triage', 'invalid'))

  /*
   * Skip a no-op. The service recomputes `resolvedAt` from the *resulting*
   * status on every call, so re-posting the severity a bug already has would
   * still stamp `resolvedAt` with today's date on an already-resolved bug.
   * `currentSeverity` is a client-supplied hint used only for this shortcut —
   * tampering with it costs a redundant write, nothing more.
   */
  if (severity === formTrimmed(formData, 'currentSeverity')) {
    redirect(failurePath(id, from, 'triage', 'no-change'))
  }

  let reason: string | null = null
  try {
    await actionFetch(`bugs/${id}/triage`, { method: 'POST', body: { severity } })
  } catch (error) {
    reason = reasonFor(error)
  }
  if (reason) redirect(failurePath(id, from, 'triage', reason))

  revalidatePath(LIST_PATH)
  revalidatePath(detailPath(id))
  // Drop `?edit=` so the dialog closes on the saved state, keeping the way back.
  closeModal(bugHref(detailPath(id), from))
}

/**
 * Type and Feature are independent of the lifecycle (`status`) and the
 * platform's judgement (`severity`) — they classify WHAT kind of defect this
 * is and WHICH part of the product it's in, so they go through the plain
 * `PATCH /bugs/:id` update path rather than the triage/status endpoints.
 */
export async function updateBugClassification(formData: FormData): Promise<void> {
  await requireRole(['ADMIN', 'SUB_ADMIN'])

  const id = formTrimmed(formData, 'id')
  const from = listFrom(formTrimmed(formData, 'from'), 'admin')
  if (!id) redirect(LIST_PATH)

  const type = formTrimmed(formData, 'type')
  const featureId = formTrimmed(formData, 'featureId')

  let reason: string | null = null
  try {
    await actionFetch(`bugs/${id}`, {
      method: 'PATCH',
      body: {
        type: type || null,
        featureId: featureId || null,
      },
    })
  } catch (error) {
    reason = reasonFor(error)
  }
  if (reason) redirect(failurePath(id, from, 'triage', reason))

  revalidatePath(LIST_PATH)
  revalidatePath(detailPath(id))
  // Drop `?edit=` so the dialog closes on the saved state, keeping the way back.
  closeModal(bugHref(detailPath(id), from))
}

/**
 * A lifecycle move. The page only offers the transitions the API reported in
 * `capabilities.availableTransitions`, but the value is re-checked against the
 * enum here and the API decides legality either way.
 */
export async function moveBugStatus(formData: FormData): Promise<void> {
  await requireRole(['ADMIN', 'SUB_ADMIN'])

  const id = formTrimmed(formData, 'id')
  const from = listFrom(formTrimmed(formData, 'from'), 'admin')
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
  // `duplicateOfId` is only meaningful while the status IS duplicate, so moving
  // a bug out of DUPLICATE offers an explicit opt-in to drop the stale link.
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
  await requireRole(['ADMIN', 'SUB_ADMIN'])

  const id = formTrimmed(formData, 'id')
  const from = listFrom(formTrimmed(formData, 'from'), 'admin')
  if (!id) redirect(LIST_PATH)

  const body = formTrimmed(formData, 'body')
  if (!body) redirect(commentFailurePath(id, from, 'empty'))

  // An internal note is hidden from the customer and the reporter. The API
  // gates it on bug.comment_internal regardless of what is posted here.
  const isInternal = formString(formData, 'isInternal') === 'on'

  let reason: string | null = null
  try {
    await actionFetch(`bugs/${id}/comments`, { method: 'POST', body: { body, isInternal } })
  } catch (error) {
    reason = reasonFor(error)
  }
  if (reason) redirect(commentFailurePath(id, from, reason))

  // The comment count is a column on the list, so both paths go stale.
  revalidatePath(LIST_PATH)
  revalidatePath(detailPath(id))
  // Back to the Comments tab without the error of an earlier attempt.
  redirect(bugHref(`${detailPath(id)}?section=comments`, from))
}

export async function removeBugAttachment(formData: FormData): Promise<void> {
  await requireRole(['ADMIN', 'SUB_ADMIN'])

  const id = formTrimmed(formData, 'id')
  const from = listFrom(formTrimmed(formData, 'from'), 'admin')
  if (!id) redirect(LIST_PATH)

  const attachmentId = formTrimmed(formData, 'attachmentId')
  // The message shows on the Attachments tab, like the comment one on Comments.
  const back = (reason: string) =>
    bugHref(`${detailPath(id)}?section=attachments&error=attachment:${reason}`, from)
  if (!attachmentId) redirect(back('invalid'))

  let reason: string | null = null
  try {
    await actionFetch<void>(`bugs/${id}/attachments/${attachmentId}`, { method: 'DELETE' })
  } catch (error) {
    reason = reasonFor(error)
  }
  if (reason) redirect(back(reason))

  revalidatePath(LIST_PATH)
  revalidatePath(detailPath(id))
  redirect(bugHref(`${detailPath(id)}?section=attachments`, from))
}

/**
 * Withdraws the report. A soft delete on the API — `deletedAt` is stamped and
 * the row drops out of every scope.
 *
 * The typed-reference confirmation is the whole safety mechanism: these forms
 * carry no client JavaScript, so there is no `confirm()` dialog to fall back
 * on, and a bare submit button next to a comment box is too easy to hit.
 */
export async function deleteBug(formData: FormData): Promise<void> {
  await requireRole(['ADMIN', 'SUB_ADMIN'])

  const id = formTrimmed(formData, 'id')
  const from = listFrom(formTrimmed(formData, 'from'), 'admin')
  if (!id) redirect(LIST_PATH)

  const reference = formTrimmed(formData, 'reference')
  const confirmation = formTrimmed(formData, 'confirmation')
  if (!reference || confirmation.toUpperCase() !== reference?.toUpperCase()) {
    redirect(failurePath(id, from, 'delete', 'mismatch'))
  }

  let reason: string | null = null
  try {
    await actionFetch(`bugs/${id}`, { method: 'DELETE' })
  } catch (error) {
    reason = reasonFor(error)
  }
  if (reason) redirect(failurePath(id, from, 'delete', reason))

  revalidatePath(LIST_PATH)
  revalidatePath(detailPath(id))
  // The detail page is gone, so land on the list it was opened from (or the
  // all-bugs list) rather than a 404.
  redirect(from ?? LIST_PATH)
}
