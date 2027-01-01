'use server'

import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { actionFetch } from '@/lib/api/action-fetch'
import { closeModal } from '@/lib/navigation/close-modal'
import { ApiError } from '@/lib/api/types'
import { requireRole } from '@/lib/auth/session'
import { bugHref, listFrom } from '@/lib/admin/bug-back'
import { formTrimmed } from '@/lib/form-data'
import { BUG_REPRODUCIBILITIES, BUG_SEVERITIES, BUG_TYPES, isOneOf } from '@/lib/domain/enums'
import { failureDetail } from '@/lib/testing/workflow'

/**
 * Server Actions for a tester's own bug.
 *
 * What a tester may do to a bug is narrow, and the API decides it — not this
 * file. `GET /bugs/:id` returns a `capabilities` block plus
 * `availableTransitions`, and the page renders controls strictly from those.
 * These actions re-post what the page offered; the API re-checks everything.
 *
 * Deliberately NOT here: severity changes (platform-only), classification
 * (`bug.triage`), and internal comments (`bug.comment_internal`). A tester
 * holds none of those, so no action exists to attempt them.
 */

const DETAIL_BASE = '/app/tester/bugs'
const PROJECTS_PATH = '/app/tester/projects'

const SEVERITIES: readonly string[] = BUG_SEVERITIES

function detailPath(id: string): string {
  return `${DETAIL_BASE}/${id}`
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

/** The edit form's fields, by the name the API uses, so a rejection can name one. */
const FIELD_LABELS: Record<string, string> = {
  title: 'Title',
  description: 'Description',
  preCondition: 'Pre-condition',
  stepsToReproduce: 'Steps to reproduce',
  expectedResult: 'Expected result',
  actualResult: 'Actual result',
  severity: 'Severity',
  reproducibility: 'Reproducibility',
  occurrence: 'Occurrence',
  outOf: 'Out of',
  type: 'Type',
  featureId: 'Feature',
  videoUrl: 'Video URL',
  deviceModel: 'Device model',
  osName: 'OS name',
  osVersion: 'OS version',
  browser: 'Browser',
  appVersion: 'App version',
  networkType: 'Network type',
}

/**
 * Which field the API rejected, if it named one this form has.
 *
 * Nothing read `error.details` before, so a rejected save said only "The API
 * rejected that. Check the values and try again." on a form with nineteen
 * fields — leaving the reader to hunt. The API knows exactly which field, and
 * now the page can say so in its own words.
 */
function rejectedField(error: unknown): string | null {
  if (!(error instanceof ApiError) || !Array.isArray(error.details)) return null
  for (const d of error.details) {
    if (d && typeof d === 'object' && 'field' in d) {
      const field = String((d as { field: unknown }).field)
      if (field in FIELD_LABELS) return field
    }
  }
  return null
}

/** What the edit and status forms say when nothing better is known. */
const NOT_ACCEPTED = 'The bugs service did not accept the change. Try again in a moment.'

/**
 * The sentence the edit and status forms show for a refusal.
 *
 * These forms RETURN it (`TrackedForm` with `keepInputOnRefusal`), so it is
 * shown in the open dialog with everything the tester typed still there. They
 * used to redirect with a code, which reopened the dialog with the stored
 * values, or did not reopen it at all: once the team had triaged the report
 * (or moved its status) the page no longer offered the dialog, so the edit
 * vanished without a word. A returned sentence never travels in the URL, so
 * the API's own words are safe to show. A 422 names its field in this page's
 * words; another 4xx is the API's sentence ("This report has already been
 * triaged…"); a 5xx stays generic.
 */
function refusalSentence(error: unknown): string {
  const field = rejectedField(error)
  if (error instanceof ApiError && error.status === 422 && field) {
    return `That was not accepted. Check the ${FIELD_LABELS[field]} field.`
  }
  return failureDetail(error) ?? NOT_ACCEPTED
}

const OCCURRENCE_PAIR =
  'Give both how many times it happened and how many attempts you made, or leave both blank.'
const OCCURRENCE_RANGE = 'It cannot have happened more times than you tried.'

function reasonFor(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return 'forbidden'
    if (error.status === 404) return 'missing'
    if (error.status === 409) return 'conflict'
    if (error.status === 422 || error.status === 400) return 'invalid'
  }
  return 'failed'
}

/**
 * The upload widget's finished uploads, from `attachmentFileIds` — one hidden
 * input per file. Each id already names a completed file this tester owns; the
 * API checks both again when it is attached.
 */
function uploadedFileIds(formData: FormData): string[] {
  return formData
    .getAll('attachmentFileIds')
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter(Boolean)
}

/** Attaches each file to the bug. Returns how many the API refused. */
async function attachFiles(bugId: string, fileIds: readonly string[]): Promise<number> {
  let failed = 0
  for (const fileId of fileIds) {
    try {
      await actionFetch(`bugs/${bugId}/attachments`, { method: 'POST', body: { fileId } })
    } catch {
      failed += 1
    }
  }
  return failed
}

/** Post a comment. Never internal — a tester cannot post one, and the API refuses. */
export async function addBugComment(formData: FormData): Promise<void> {
  await requireRole(['TESTER'])

  const id = formTrimmed(formData, 'id')
  const from = listFrom(formTrimmed(formData, 'from'), 'tester')
  if (!id) redirect(PROJECTS_PATH)

  const body = formTrimmed(formData, 'body')
  if (!body) redirect(commentFailurePath(id, from, 'empty'))

  let reason: string | null = null
  try {
    await actionFetch(`bugs/${id}/comments`, { method: 'POST', body: { body, isInternal: false } })
  } catch (error) {
    reason = reasonFor(error)
  }
  if (reason) redirect(commentFailurePath(id, from, reason))

  revalidatePath(`${DETAIL_BASE}/${id}`)
  revalidatePath(detailPath(id))
  redirect(bugHref(`${detailPath(id)}?section=comments`, from))
}

/**
 * Move the bug's status.
 *
 * The transitions a tester actually holds are narrow — the API grants a
 * reporter `FIXED → VERIFIED | REOPENED` and `VERIFIED → REOPENED`, i.e.
 * confirming or rejecting a fix on their own report. The page builds its
 * `<Select>` from `capabilities.availableTransitions` verbatim, so anything
 * reaching here was offered by the API in the first place.
 */
export async function moveBugStatus(formData: FormData): Promise<string | undefined> {
  await requireRole(['TESTER'])

  const id = formTrimmed(formData, 'id')
  const from = listFrom(formTrimmed(formData, 'from'), 'tester')
  if (!id) redirect(PROJECTS_PATH)

  const status = formTrimmed(formData, 'status')
  if (!status) return 'Choose a status before saving.'

  const note = formTrimmed(formData, 'note')

  try {
    await actionFetch(`bugs/${id}/status`, {
      method: 'POST',
      body: { status, ...(note ? { note } : {}) },
    })
  } catch (error) {
    return refusalSentence(error)
  }

  revalidatePath(`${DETAIL_BASE}/${id}`)
  revalidatePath(detailPath(id))
  redirect(bugHref(detailPath(id), from))
}

/**
 * Correct the report itself — everything `updateBugSchema` allows a
 * reporter to touch. The API is what actually enforces the "still NEW"
 * window (`canReporterEdit`); the page only shows the "Edit" button when
 * `capabilities.canEdit` said so, and this action re-posts whatever the
 * modal held, exactly like `moveBugStatus` above.
 *
 * Every field is sent, blank or not — same reasoning as
 * `updateBasicInfoAction` on the tester profile: omitting a cleared field
 * would silently leave the old value in place instead of erasing it. The
 * exception is `occurrence`/`outOf`, which the schema has no way to null out
 * (`z.coerce.number().optional()`, not nullable) — so, as on creation, they
 * are sent only as a matched pair and otherwise left untouched.
 */
export async function updateBugAction(formData: FormData): Promise<string | undefined> {
  await requireRole(['TESTER'])

  const id = formTrimmed(formData, 'id')
  const from = listFrom(formTrimmed(formData, 'from'), 'tester')
  if (!id) redirect(PROJECTS_PATH)

  const title = formTrimmed(formData, 'title')
  const description = formTrimmed(formData, 'description')
  const stepsToReproduce = formTrimmed(formData, 'stepsToReproduce')
  const expectedResult = formTrimmed(formData, 'expectedResult')
  const actualResult = formTrimmed(formData, 'actualResult')
  const preCondition = formTrimmed(formData, 'preCondition')
  const videoUrl = formTrimmed(formData, 'videoUrl')
  const featureId = formTrimmed(formData, 'featureId')
  const deviceModel = formTrimmed(formData, 'deviceModel')
  const osName = formTrimmed(formData, 'osName')
  const osVersion = formTrimmed(formData, 'osVersion')
  const browser = formTrimmed(formData, 'browser')
  const appVersion = formTrimmed(formData, 'appVersion')
  const networkType = formTrimmed(formData, 'networkType')

  const severityInput = formTrimmed(formData, 'severity')
  const severity = SEVERITIES.includes(severityInput) ? severityInput : undefined
  const reproInput = formTrimmed(formData, 'reproducibility')
  const reproducibility = isOneOf(BUG_REPRODUCIBILITIES, reproInput) ? reproInput : undefined
  const typeInput = formTrimmed(formData, 'type')
  const type = typeInput && isOneOf(BUG_TYPES, typeInput) ? typeInput : null

  const occurrenceRaw = formTrimmed(formData, 'occurrence')
  const outOfRaw = formTrimmed(formData, 'outOf')
  if (Boolean(occurrenceRaw) !== Boolean(outOfRaw)) return OCCURRENCE_PAIR
  const occurrence = occurrenceRaw ? Number(occurrenceRaw) : undefined
  const outOf = outOfRaw ? Number(outOfRaw) : undefined
  if (occurrence !== undefined && outOf !== undefined && occurrence > outOf) {
    return OCCURRENCE_RANGE
  }

  try {
    await actionFetch(`bugs/${id}`, {
      method: 'PATCH',
      body: {
        title,
        description,
        stepsToReproduce,
        expectedResult,
        actualResult,
        preCondition,
        videoUrl,
        featureId: featureId || null,
        type,
        deviceModel,
        osName,
        osVersion,
        browser,
        appVersion,
        networkType,
        ...(severity ? { severity } : {}),
        ...(reproducibility ? { reproducibility } : {}),
        ...(occurrence !== undefined && outOf !== undefined ? { occurrence, outOf } : {}),
      },
    })
  } catch (error) {
    return refusalSentence(error)
  }

  /*
    The report is saved; now the files picked in the same form. A refused file
    does not undo the save — the tester is told, on the Evidence tab where they
    can add it again.
  */
  const unattached = await attachFiles(id, uploadedFileIds(formData))
  if (unattached > 0) {
    revalidatePath(detailPath(id))
    closeModal(`${failurePath(id, from, 'evidence', 'attach')}&section=attachments`)
  }

  revalidatePath(detailPath(id))
  /*
    `closeModal`, not `redirect`: this save was submitted from the Edit report
    modal, whose open state IS the URL. A pushed redirect left that URL in
    history, so Back reopened the modal on changes already saved.
  */
  closeModal(bugHref(detailPath(id), from))
}

/**
 * Add evidence to a report that already exists: files, and — while the report
 * can still be edited — a changed recording link.
 *
 * Files can be added at any status (the API allows it); the link is a field of
 * the report, so it follows the same "still NEW" rule as the rest and the form
 * only offers it then. `currentVideoUrl` lets this tell a changed link from
 * one that was simply left alone.
 */
export async function addBugEvidenceAction(formData: FormData): Promise<void> {
  await requireRole(['TESTER'])

  const id = formTrimmed(formData, 'id')
  const from = listFrom(formTrimmed(formData, 'from'), 'tester')
  if (!id) redirect(PROJECTS_PATH)

  const fileIds = uploadedFileIds(formData)
  const offeredLink = formData.has('videoUrl')
  const videoUrl = formTrimmed(formData, 'videoUrl')
  const linkChanged = offeredLink && videoUrl !== formTrimmed(formData, 'currentVideoUrl')

  const back = (reason: string, extra = ''): string =>
    `${failurePath(id, from, 'evidence', reason)}&section=attachments${extra}`

  if (fileIds.length === 0 && !linkChanged) redirect(back('no-evidence'))

  if (linkChanged) {
    let caught: unknown = null
    try {
      await actionFetch(`bugs/${id}`, { method: 'PATCH', body: { videoUrl } })
    } catch (error) {
      caught = error
    }
    if (caught) redirect(back(reasonFor(caught), '&field=videoUrl'))
  }

  if (fileIds.length > 0 && (await attachFiles(id, fileIds)) > 0) {
    revalidatePath(detailPath(id))
    redirect(back('attach'))
  }

  revalidatePath(detailPath(id))
  redirect(bugHref(`${detailPath(id)}?section=attachments`, from))
}
