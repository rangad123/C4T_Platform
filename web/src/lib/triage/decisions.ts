/**
 * Decision workflow, pure part (lane P3X). No `server-only`, no Next imports:
 * the components, the Server Action and the node:test suites all use it.
 *
 * `controlsFor` mirrors the server's rules so the page offers only what the
 * API will accept. It does not replace them: the API re-checks every call.
 */
import { ApiError } from '@/lib/api/types'
import {
  BUG_SEVERITIES,
  CUSTOMER_DECISIONS,
  TRIAGE_PRIORITIES,
  type BugSeverity,
  type DecisionInput,
  type IssueDetail,
  type TriageAssignee,
  type TriageIssueStatus,
  type TriagePriority,
} from './types'

/** One entry of GET /v1/triage/assignees (A4). */
export type Assignee = TriageAssignee

/** The AI runs on the asker's own key, so only the platform side is offered it. */
export function canAnalyse(detail: Pick<IssueDetail, 'can' | 'issue'>): boolean {
  return detail.can.platform && detail.can.manage && detail.issue.status !== 'MERGED'
}

/** One search result in the link/merge pickers. */
export interface PickerRow {
  id: string
  reference: string
  title: string
}

/**
 * Everything a decision control needs, built once per page by P3D's
 * `load-detail.ts` from the issue read and the URL (`?edit=`, `?panel=`,
 * `?error=`, `?find=`).
 */
export interface DecisionContext {
  detail: IssueDetail
  /** `/app/admin/triage` or `/app/customer/triage`. */
  basePath: string
  edit?: string
  panel?: string
  error?: string
  /** `?notice=<action>` after a successful decision. */
  notice?: string
  /** Platform callers only (A4); customers get none. */
  assignees?: Assignee[]
  /** The GET search term of the link/merge pickers. */
  find?: string
  /** edit=link: GET /bugs?projectId&search=find rows. */
  linkCandidates?: PickerRow[]
  /** edit=merge: GET /triage/issues?projectId&q=find rows. */
  mergeCandidates?: PickerRow[]
}

// ─── Which controls show ─────────────────────────────────────────────────────

export type Control =
  | 'CONFIRM'
  | 'NOT_A_BUG'
  | 'MARK_FIXED'
  | 'SEND_RETEST'
  | 'REOPEN'
  | 'MERGE_ISSUE'
  | 'REQUEST_INFO'
  | 'LINK_REPORT'
  | 'SEPARATE_REPORT'
  | 'SET_SEVERITY'
  | 'SET_PRIORITY'
  | 'ASSIGN'
  | 'EDIT'
  | 'REVIEW_RECOMMENDATION'
  | 'REVIEW_MATCH'

/**
 * The status decisions and the statuses they are offered in (PHASE_3_DESIGN
 * §5). Each is a legal `ISSUE_TRANSITIONS` move, except REQUEST_INFO on
 * NEEDS_INFO (asking again keeps the status); the tests pin that.
 */
const SHOWN_IN: Partial<Record<Control, readonly TriageIssueStatus[]>> = {
  CONFIRM: ['NEW', 'NEEDS_INFO', 'REOPENED', 'NOT_A_BUG'],
  NOT_A_BUG: ['NEW', 'NEEDS_INFO', 'CONFIRMED'],
  MARK_FIXED: ['CONFIRMED', 'IN_PROGRESS', 'REOPENED'],
  SEND_RETEST: ['FIXED'],
  REOPEN: ['FIXED', 'RETESTING', 'VERIFIED'],
  MERGE_ISSUE: ['NEW', 'NEEDS_INFO', 'CONFIRMED'],
  REQUEST_INFO: ['NEW', 'NEEDS_INFO'],
}

/** The customer's five (`CUSTOMER_DECISIONS`, as in the API). */
const CUSTOMER_CONTROLS: readonly Control[] = CUSTOMER_DECISIONS

/** Platform controls offered in every status except MERGED. */
const ANY_STATUS: readonly Control[] = [
  'LINK_REPORT',
  'SEPARATE_REPORT',
  'SET_SEVERITY',
  'SET_PRIORITY',
  'ASSIGN',
  'EDIT',
  'REVIEW_RECOMMENDATION',
  'REVIEW_MATCH',
]

export function controlsFor(detail: Pick<IssueDetail, 'can' | 'issue'>): Set<Control> {
  const out = new Set<Control>()
  const { status } = detail.issue
  if (!detail.can.manage || status === 'MERGED') return out
  for (const [control, statuses] of Object.entries(SHOWN_IN) as [
    Control,
    readonly TriageIssueStatus[],
  ][]) {
    if (statuses.includes(status)) out.add(control)
  }
  if (!detail.can.platform) {
    for (const c of [...out]) if (!CUSTOMER_CONTROLS.includes(c)) out.delete(c)
    return out
  }
  for (const c of ANY_STATUS) out.add(c)
  return out
}

export type NextAction = 'CONFIRM' | 'ASSIGN' | 'MARK_FIXED' | 'SEND_RETEST'

/**
 * The one primary decision for the issue's state (KEEP-CUT 2e), or null when
 * nothing is waiting on the reader (RETESTING, VERIFIED, NOT_A_BUG, MERGED).
 */
export function nextAction(detail: Pick<IssueDetail, 'can' | 'issue'>): NextAction | null {
  const c = controlsFor(detail)
  const pick = (k: NextAction) => (c.has(k) ? k : null)
  switch (detail.issue.status) {
    case 'NEW':
    case 'NEEDS_INFO':
      return pick('CONFIRM')
    case 'CONFIRMED':
      return detail.issue.assignee ? pick('MARK_FIXED') : (pick('ASSIGN') ?? pick('MARK_FIXED'))
    case 'IN_PROGRESS':
    case 'REOPENED':
      return pick('MARK_FIXED')
    case 'FIXED':
      return pick('SEND_RETEST')
    default:
      return null
  }
}

const PANEL_CONTROL: Record<string, Control> = {
  confirm: 'CONFIRM',
  reopen: 'REOPEN',
  'not-a-bug': 'NOT_A_BUG',
  assign: 'ASSIGN',
  severity: 'SET_SEVERITY',
  edit: 'EDIT',
  link: 'LINK_REPORT',
  merge: 'MERGE_ISSUE',
  'request-info': 'REQUEST_INFO',
}

/**
 * Whether the control that owns `panel` is still on the page. When the issue
 * moved meanwhile (a 409 such as "cannot move to CONFIRMED"), the control
 * that failed may be gone, and its error would be lost; `DecisionNotice`
 * shows it at the top instead.
 */
export function panelShown(
  detail: Pick<IssueDetail, 'can' | 'issue' | 'reports' | 'recommendations' | 'matches'>,
  panel: string,
): boolean {
  const c = controlsFor(detail)
  // P4J: JiraPanel renders on every readable issue and shows its own ?panel=jira&error= sentence.
  if (panel === 'jira') return true
  if (panel === 'analyse') return canAnalyse(detail)
  if (panel === 'status')
    return ['CONFIRM', 'NOT_A_BUG', 'MARK_FIXED', 'SEND_RETEST', 'REOPEN'].some((k) =>
      c.has(k as Control),
    )
  const own = PANEL_CONTROL[panel]
  if (own) return c.has(own)
  const [kind, id] = [panel.slice(0, panel.indexOf('-')), panel.slice(panel.indexOf('-') + 1)]
  if (kind === 'rec') {
    const rec = detail.recommendations.latest.find((r) => r.id === id)
    return (
      c.has('REVIEW_RECOMMENDATION') &&
      rec?.state === 'PROPOSED' &&
      REJECTABLE_KINDS.includes(rec.kind)
    )
  }
  if (kind === 'match')
    return (
      c.has('REVIEW_MATCH') && detail.matches.some((m) => m.id === id && m.state === 'PROPOSED')
    )
  if (kind === 'separate') {
    return (
      c.has('SEPARATE_REPORT') &&
      detail.reports.length > 1 &&
      detail.reports.some((r) => r.bugId === id)
    )
  }
  return false
}

/** Accept is offered on these suggestion kinds; reject also on the plan kinds ("Not useful"). */
export const ACCEPTABLE_KINDS: readonly string[] = ['ROOT_CAUSE', 'SUMMARY', 'IMPACT']
export const REJECTABLE_KINDS: readonly string[] = [
  ...ACCEPTABLE_KINDS,
  'INVESTIGATION',
  'MISSING_INFO',
]

// ─── Form → DecisionInput ────────────────────────────────────────────────────

/** VERIFY is never sent from here (not built). */
export type ParsedForm = { ok: true; input: DecisionInput } | { ok: false; message: string }

const isSeverity = (v: string): v is BugSeverity =>
  (BUG_SEVERITIES as readonly string[]).includes(v)
const isPriority = (v: string): v is TriagePriority =>
  (TRIAGE_PRIORITIES as readonly string[]).includes(v)

export const NOTE_REQUIRED = 'Say why, in a sentence.'

/** The FormData surface used, so tests pass a real FormData. */
type Form = Pick<FormData, 'get' | 'getAll'>

function text(form: Form, key: string): string {
  const v = form.get(key)
  return typeof v === 'string' ? v.trim() : ''
}

/** Optional note: left out when blank. */
function withNote<T extends object>(body: T, note: string): T & { note?: string } {
  return note ? { ...body, note } : body
}

/**
 * Reads one decision form. Required notes and picks are checked here so the
 * common mistake reads well before any request; lengths, ids and legality
 * are the API's call.
 */
export function parseDecisionForm(form: Form): ParsedForm {
  const action = text(form, 'action')
  const note = text(form, 'note')
  const fail = (message: string): ParsedForm => ({ ok: false, message })
  const ok = (input: DecisionInput): ParsedForm => ({ ok: true, input })
  switch (action) {
    case 'CONFIRM':
    case 'MARK_FIXED':
    case 'SEND_RETEST':
    case 'REOPEN':
      return ok(withNote({ action }, note))
    case 'NOT_A_BUG':
      return note ? ok({ action, note }) : fail(NOTE_REQUIRED)
    case 'SEPARATE_REPORT': {
      const bugId = text(form, 'bugId')
      if (!bugId) return fail('Pick a report first.')
      return note ? ok({ action, bugId, note }) : fail(NOTE_REQUIRED)
    }
    case 'REQUEST_INFO': {
      if (!note) return fail('Write what you need from the reporters, in a sentence.')
      const bugIds = [
        ...new Set(
          form.getAll('bugIds').filter((v): v is string => typeof v === 'string' && v !== ''),
        ),
      ]
      if (bugIds.length === 0) return fail('Tick at least one report.')
      return ok({ action, note, bugIds })
    }
    case 'SET_SEVERITY': {
      const severity = text(form, 'severity')
      return isSeverity(severity)
        ? ok(withNote({ action, severity }, note))
        : fail('Pick a severity.')
    }
    case 'SET_PRIORITY': {
      const priority = text(form, 'priority')
      return isPriority(priority)
        ? ok(withNote({ action, priority }, note))
        : fail('Pick a priority.')
    }
    case 'ACCEPT_RECOMMENDATION':
    case 'REJECT_RECOMMENDATION': {
      const recommendationId = text(form, 'recommendationId')
      return recommendationId
        ? ok(withNote({ action, recommendationId }, note))
        : fail('That suggestion is missing.')
    }
    case 'ACCEPT_MATCH':
    case 'REJECT_MATCH': {
      const matchId = text(form, 'matchId')
      return matchId ? ok(withNote({ action, matchId }, note)) : fail('That match is missing.')
    }
    case 'LINK_REPORT': {
      const bugId = text(form, 'bugId')
      if (!bugId) return fail('Pick a report first.')
      return ok(
        form.get('markDuplicate') === 'on'
          ? { action, bugId, markDuplicate: true }
          : { action, bugId },
      )
    }
    case 'MERGE_ISSUE': {
      const intoIssueId = text(form, 'intoIssueId')
      return intoIssueId
        ? ok(withNote({ action, intoIssueId }, note))
        : fail('Pick an issue first.')
    }
    case 'ASSIGN':
      return ok({ action, assigneeId: text(form, 'assigneeId') || null })
    case 'EDIT': {
      const title = text(form, 'title')
      if (!title) return fail('Give the issue a title.')
      return ok({
        action,
        title,
        summary: text(form, 'summary') || null,
        rootCause: text(form, 'rootCause') || null,
      })
    }
    default:
      return fail('That decision is not available here.')
  }
}

// ─── Failures ────────────────────────────────────────────────────────────────

export const MAX_ERROR = 240
export const GENERIC_FAILURE = 'We could not save that decision. Try again in a moment.'

export function clip(message: string): string {
  return message.length > MAX_ERROR ? `${message.slice(0, MAX_ERROR - 1)}…` : message
}

/** A 4xx keeps the API's sentence (the first validation detail first); anything else is generic. */
export function failureMessage(error: unknown): string {
  if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
    const first = Array.isArray(error.details)
      ? (error.details[0] as { message?: unknown } | undefined)
      : undefined
    const message =
      typeof first?.message === 'string' && first.message ? first.message : error.message
    return clip(message)
  }
  return GENERIC_FAILURE
}

/** The decision 404 that means the issue itself is gone or out of scope (not a missing match or report). */
export function isIssueGone(error: unknown): boolean {
  return (
    error instanceof ApiError && error.status === 404 && error.message === 'Triage issue not found'
  )
}

// ─── Where an action goes next ───────────────────────────────────────────────

export interface DecisionTarget {
  basePath: string
  issueId: string
  projectId: string
  /** Which panel shows the error. */
  panel: string
  /** The modal to keep open on an error ('' for none). */
  edit: string
}

export type DecisionOutcome =
  { kind: 'saved'; action: string } | { kind: 'failed'; message: string } | { kind: 'gone' }

export function outcomeUrl(t: DecisionTarget, outcome: DecisionOutcome): string {
  const issue = `${t.basePath}/${encodeURIComponent(t.issueId)}`
  if (outcome.kind === 'saved') return `${issue}?notice=${encodeURIComponent(outcome.action)}`
  if (outcome.kind === 'gone')
    return `${t.basePath}?projectId=${encodeURIComponent(t.projectId)}&notice=gone`
  const q = new URLSearchParams({ panel: t.panel, error: outcome.message })
  if (t.edit) q.set('edit', t.edit)
  return `${issue}?${q.toString()}`
}

/**
 * The whole decision minus Next: parse, post, classify the result. The
 * Server Action passes `actionFetch`; tests pass a fake that throws.
 */
export async function runDecision(
  form: Form,
  issueId: string,
  post: (path: string, body: DecisionInput) => Promise<unknown>,
): Promise<DecisionOutcome> {
  const parsed = parseDecisionForm(form)
  if (!parsed.ok) return { kind: 'failed', message: parsed.message }
  try {
    await post(`triage/issues/${encodeURIComponent(issueId)}/decisions`, parsed.input)
  } catch (error) {
    if (isIssueGone(error)) return { kind: 'gone' }
    return { kind: 'failed', message: failureMessage(error) }
  }
  return { kind: 'saved', action: parsed.input.action }
}

export async function runAnalysis(
  issueId: string,
  post: (path: string) => Promise<unknown>,
): Promise<DecisionOutcome> {
  try {
    await post(`triage/issues/${encodeURIComponent(issueId)}/analyse`)
  } catch (error) {
    if (isIssueGone(error)) return { kind: 'gone' }
    return { kind: 'failed', message: failureMessage(error) }
  }
  return { kind: 'saved', action: 'ANALYSE' }
}

/** Portal base from the session role, never from the form. */
export function basePathFor(role: string): string | null {
  if (role === 'ADMIN' || role === 'SUB_ADMIN') return '/app/admin/triage'
  if (role === 'CUSTOMER') return '/app/customer/triage'
  return null
}

/** Fixed copy for `?notice=<action>`. */
export const DECISION_NOTICES: Readonly<Record<string, string>> = {
  CONFIRM: 'Issue confirmed.',
  NOT_A_BUG: 'Marked not a bug. Each report moved to Rejected with your reason.',
  MARK_FIXED: 'Marked fixed.',
  SEND_RETEST: 'Sent for retesting. Reporters are asked to verify the fix.',
  REOPEN: 'Issue reopened.',
  MERGE_ISSUE: 'Issue merged. Its reports moved to the issue you picked.',
  REQUEST_INFO: 'Request sent. Reporters see it as a comment on their report.',
  LINK_REPORT: 'Report linked.',
  SEPARATE_REPORT: 'Report separated into a new issue.',
  SET_SEVERITY: 'Severity saved.',
  SET_PRIORITY: 'Priority saved.',
  ASSIGN: 'Assignee saved.',
  EDIT: 'Issue updated.',
  ANALYSE: 'AI analysis started. Refresh the page in a minute.',
  ACCEPT_RECOMMENDATION: 'Suggestion accepted.',
  REJECT_RECOMMENDATION: 'Suggestion rejected.',
  ACCEPT_MATCH: 'Match accepted. The two reports are now in one issue.',
  REJECT_MATCH: 'Match rejected.',
}
