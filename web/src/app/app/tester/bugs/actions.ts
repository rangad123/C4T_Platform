'use server'

import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { actionFetch } from '@/lib/api/action-fetch'
import { ApiError } from '@/lib/api/types'
import { requireRole } from '@/lib/auth/session'
import { formTrimmed } from '@/lib/form-data'
import { failureDetail } from '@/lib/testing/workflow'
import { BUG_REPRODUCIBILITIES, BUG_SEVERITIES, BUG_TYPES, isOneOf } from '@/lib/domain/enums'

/** Where a report returns to: the project it was filed against. */
const projectPath = (projectId: string): string => `/app/tester/projects/${projectId}?section=bugs`

const SEVERITIES: readonly string[] = BUG_SEVERITIES

/** What the report form shows when a report is refused. */
const REFUSALS = {
  invalid: 'Some fields were missing or too short. Check the title, description and steps.',
  evidence:
    'Attach a screenshot or recording, or paste a video link, before filing. A report nobody can see is a report nobody can act on.',
  'occurrence-pair':
    'Give both how many times it happened and how many attempts you made, or leave both blank.',
  'occurrence-range': 'It cannot have happened more times than you tried.',
  forbidden: 'You are not assigned to that project, so you cannot report against it.',
  missing: 'That project no longer exists.',
  closed: 'That project is not currently accepting bug reports.',
  failed: 'Could not file the report. Try again.',
} as const

/**
 * The sentence for an API failure. A 4xx carries the API's own sentence, shown
 * in place of the fixed copy: "\"Platforms tested\" is required" says what to
 * fix, where the fixed copy for `invalid` pointed at the title, description and
 * steps. A 5xx stays generic, since its message describes internals.
 */
function refusalFor(error: unknown): string {
  const detail = failureDetail(error)
  if (detail) return detail
  if (error instanceof ApiError) {
    if (error.status === 403) return REFUSALS.forbidden
    if (error.status === 404) return REFUSALS.missing
    if (error.status === 409) return REFUSALS.closed
    if (error.status === 422 || error.status === 400) return REFUSALS.invalid
  }
  return REFUSALS.failed
}

/**
 * Files a defect against a project the tester is assigned to.
 *
 * The API enforces the real rule — `bug.create` requires an accepted or
 * active assignment, and the service additionally refuses projects in
 * DRAFT/COMPLETED/CANCELLED. This action does not re-implement either check;
 * it only narrows the enum fields so a tampered form cannot smuggle an
 * unknown value past the page's own `<select>` options, and turns a failure
 * into a sentence.
 *
 * A refusal is RETURNED, not redirected: the form (`TrackedForm` with
 * `keepInputOnRefusal`) shows it and keeps the title, steps and attached
 * evidence, where a redirect reloaded an empty form. Success still redirects.
 */
/** Prefix every custom-field control posts under — see `CustomFieldInput`. */
const CUSTOM_PREFIX = 'custom:'

/**
 * How several CHECKBOX choices pack into one stored value.
 *
 * Must match the API's separator (see `BugCustomValue` in the schema): a
 * newline, because an option label is capped single-line text and cannot
 * contain one, whereas a comma would collide with labels containing commas.
 */
const CUSTOM_ANSWER_SEPARATOR = String.fromCharCode(10)

export async function reportBugAction(formData: FormData): Promise<string | undefined> {
  await requireRole(['TESTER'])

  const projectId = formTrimmed(formData, 'projectId')
  const buildId = formTrimmed(formData, 'buildId')
  const featureId = formTrimmed(formData, 'featureId')
  const testCaseId = formTrimmed(formData, 'testCaseId')
  const title = formTrimmed(formData, 'title')
  const description = formTrimmed(formData, 'description')
  const stepsToReproduce = formTrimmed(formData, 'stepsToReproduce')
  const expectedResult = formTrimmed(formData, 'expectedResult')
  const actualResult = formTrimmed(formData, 'actualResult')

  const severityInput = formTrimmed(formData, 'severity')
  const severity = SEVERITIES.includes(severityInput) ? severityInput : 'MEDIUM'
  const reproInput = formTrimmed(formData, 'reproducibility')
  const reproducibility = isOneOf(BUG_REPRODUCIBILITIES, reproInput) ? reproInput : 'ALWAYS'
  const typeInput = formTrimmed(formData, 'type')
  const type = isOneOf(BUG_TYPES, typeInput) ? typeInput : undefined

  const preCondition = formTrimmed(formData, 'preCondition')
  const videoUrl = formTrimmed(formData, 'videoUrl')
  const occurrenceRaw = formTrimmed(formData, 'occurrence')
  const outOfRaw = formTrimmed(formData, 'outOf')
  const deviceModel = formTrimmed(formData, 'deviceModel')
  const osName = formTrimmed(formData, 'osName')
  const osVersion = formTrimmed(formData, 'osVersion')
  const browser = formTrimmed(formData, 'browser')
  const appVersion = formTrimmed(formData, 'appVersion')
  const networkType = formTrimmed(formData, 'networkType')

  // Contributed by <EvidenceUpload>, one hidden input per finished upload.
  // Each id already points at a completed FileObject owned by this user —
  // `createBug` re-checks both, so a forged id fails there rather than here.
  const attachmentFileIds = formData
    .getAll('attachmentFileIds')
    .map((v) => (typeof v === 'string' ? v : ''))
    .filter(Boolean)

  // The API's own minimums. Bailing here rather than posting a request we
  // know will 422 — the fields carry the same limits as native constraints,
  // so this is only reachable from a hand-built post.
  if (!projectId || title.length < 5 || description.length < 10 || stepsToReproduce.length < 5) {
    return REFUSALS.invalid
  }

  /**
   * A defect nobody can see is a defect nobody can fix. The legacy platform
   * enforced this too ("Please enter Bug Video or Screenshots"), and it is a
   * product rule rather than an API one — `createBugSchema` accepts a report
   * with no attachments, because an admin filing on a tester's behalf may
   * genuinely have none. So it is checked here, where the rule belongs.
   */
  if (attachmentFileIds.length === 0 && !videoUrl) {
    return REFUSALS.evidence
  }

  /**
   * The API refuses an occurrence without its denominator (and vice versa),
   * and refuses one larger than the other. Catching the pairing here turns
   * what would be an opaque 422 into the same inline message every other
   * validation failure on this form produces.
   */
  const occurrence = occurrenceRaw ? Number(occurrenceRaw) : undefined
  const outOf = outOfRaw ? Number(outOfRaw) : undefined
  if ((occurrence === undefined) !== (outOf === undefined)) {
    return REFUSALS['occurrence-pair']
  }
  if (occurrence !== undefined && outOf !== undefined && occurrence > outOf) {
    return REFUSALS['occurrence-range']
  }

  /**
   * The client's extra answers for this build (§72).
   *
   * Each control posts under `custom:<fieldId>`, so the field id travels with
   * its own value — no parallel list of ids, no JSON blob. `getAll` is what
   * makes CHECKBOX work: the browser sends one entry per ticked box under the
   * same name, joined here with the separator the API expects.
   *
   * Nothing is validated here. Which field is required, and whether a value is
   * one of a dropdown's options, is the API's to decide against the build's own
   * definitions — an unknown id is rejected there rather than dropped here.
   */
  const customAnswers = [
    ...new Set([...formData.keys()].filter((key) => key.startsWith(CUSTOM_PREFIX))),
  ].flatMap((key) => {
    const value = formData
      .getAll(key)
      .map(String)
      .map((v) => v.trim())
      .filter(Boolean)
      .join(CUSTOM_ANSWER_SEPARATOR)
    return value ? [{ fieldId: key.slice(CUSTOM_PREFIX.length), value }] : []
  })

  try {
    await actionFetch<{ id: string }>('bugs', {
      method: 'POST',
      body: {
        projectId,
        title,
        description,
        stepsToReproduce,
        severity,
        reproducibility,
        ...(buildId ? { buildId } : {}),
        ...(featureId ? { featureId } : {}),
        ...(preCondition ? { preCondition } : {}),
        ...(videoUrl ? { videoUrl } : {}),
        ...(occurrence !== undefined ? { occurrence } : {}),
        ...(outOf !== undefined ? { outOf } : {}),
        ...(type ? { type } : {}),
        ...(expectedResult ? { expectedResult } : {}),
        ...(actualResult ? { actualResult } : {}),
        ...(deviceModel ? { deviceModel } : {}),
        ...(osName ? { osName } : {}),
        ...(osVersion ? { osVersion } : {}),
        ...(browser ? { browser } : {}),
        ...(appVersion ? { appVersion } : {}),
        ...(networkType ? { networkType } : {}),
        ...(attachmentFileIds.length > 0 ? { attachmentFileIds } : {}),
        ...(customAnswers.length > 0 ? { customAnswers } : {}),
        ...(testCaseId ? { testCaseId } : {}),
      },
    })
  } catch (error) {
    return refusalFor(error)
  }

  revalidatePath(`/app/tester/projects/${projectId}`)
  // Outside any try/catch on purpose — `redirect` works by throwing.
  // A bug filed from a test case lands back on the cases, where its failure now shows.
  // Both carry the build: without it the project opens on the tester's first
  // live build, whose Bugs tab does not list a report filed on another one.
  const onBuild = buildId ? `&buildId=${encodeURIComponent(buildId)}` : ''
  redirect(
    testCaseId
      ? `/app/tester/projects/${projectId}?section=testing${onBuild}&notice=failure-filed`
      : `${projectPath(projectId)}${onBuild}&notice=reported`,
  )
}
