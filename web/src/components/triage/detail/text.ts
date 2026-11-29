/**
 * Plain-language sentences for the issue page (pure; no React, no Next).
 * Everything is built from API fields; nothing here guesses.
 */
import { formatDate } from '@/lib/admin/format'
import { severityLabel, statusLabel } from '@/lib/triage/labels'
import type {
  DecisionView,
  HistoryView,
  IssueDetail,
  MissingInfoCode,
  PriorityFactor,
  RecommendationView,
  TriagePriority,
} from '@/lib/triage/types'

/** Mirrors `api/src/modules/triage/priority/model.ts` BANDS (P0 75, P1 50, P2 25, else P3). */
export const PRIORITY_BANDS: readonly { min: number; priority: TriagePriority }[] = [
  { min: 75, priority: 'P0' },
  { min: 50, priority: 'P1' },
  { min: 25, priority: 'P2' },
]

/** "P1 because the score is 50 or more" / "P3 because the score is below 25". */
export function bandSentence(score: number): string {
  const band = PRIORITY_BANDS.find((b) => score >= b.min)
  if (band) return `${band.priority} because the score is ${band.min} or more`
  return `P3 because the score is below ${PRIORITY_BANDS[PRIORITY_BANDS.length - 1]?.min ?? 25}`
}

export function factorSourceText(factor: PriorityFactor): string {
  switch (factor.source) {
    case 'report':
      return 'From the reports'
    case 'execution':
      return 'From test runs'
    case 'history':
      return 'History'
    case 'ai':
      return factor.aiState === 'ACCEPTED'
        ? 'AI suggestion, accepted'
        : 'AI suggestion, not yet confirmed'
    default:
      return String(factor.source)
  }
}

export const MISSING_INFO_TEXT: Record<MissingInfoCode, string> = {
  steps: 'No steps to reproduce',
  expected: 'No expected result',
  actual: 'No actual result',
  environment: 'No environment',
  evidence: 'No screenshot, video or log',
  reproducibility: 'No reproducibility',
}

export const KIND_WORDS: Record<string, string> = {
  SUMMARY: 'summary',
  CLASSIFICATION: 'classification',
  ROOT_CAUSE: 'likely cause',
  IMPACT: 'impact',
  SEVERITY: 'severity',
  PRIORITY: 'priority',
  MISSING_INFO: 'missing information',
  INVESTIGATION: 'investigation steps',
}

/** Who a person id is, from the people this read already names (decision actors, reporters, assignee). */
export function peopleIndex(detail: IssueDetail): Map<string, string> {
  const people = new Map<string, string>()
  for (const d of detail.decisions) if (d.actor) people.set(d.actor.id, d.actor.name)
  return people
}

/** The name of whoever accepted a recommendation (the matching ACCEPT decision), if any. */
export function acceptedBy(detail: IssueDetail, recommendationId: string): string | null {
  const d = detail.decisions.find(
    (x) => x.action === 'ACCEPT_RECOMMENDATION' && x.recommendationId === recommendationId,
  )
  return d?.actor?.name ?? null
}

/** Reads `key` from a decision value: objects ({ status: 'NEW' }) and, for status, a bare string. */
function valueOf(v: unknown, key: string): unknown {
  if (v && typeof v === 'object') return (v as Record<string, unknown>)[key]
  if (key === 'status' && typeof v === 'string') return v
  return undefined
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null
}

const STATUS_VERBS: Partial<Record<string, string>> = {
  CONFIRM: 'Confirmed the issue',
  MARK_FIXED: 'Marked fixed',
  SEND_RETEST: 'Sent for retesting',
  VERIFY: 'Verified',
  REOPEN: 'Reopened',
  NOT_A_BUG: 'Marked not a bug',
  REQUEST_INFO: 'Asked the reporters for more information',
}

const EDIT_FIELDS: Record<string, string> = {
  title: 'title',
  summary: 'summary',
  rootCause: 'likely cause',
}

function recommendedPart(to: unknown, key: 'severity' | 'priority'): string {
  const rec = valueOf(to, 'recommended')
  const value = str(valueOf(rec, key))
  const score = valueOf(rec, 'score')
  if (!value) return ''
  const label = key === 'severity' ? severityLabel(value).label : value
  return typeof score === 'number'
    ? ` (recommended ${label}, score ${score})`
    : ` (recommended ${label})`
}

/**
 * One decision as a sentence, from `action` + `fromValue`/`toValue`. The note is shown
 * separately, verbatim. `refs` resolves bug and issue ids to references; `people` person ids to names.
 */
export function decisionSentence(
  d: Pick<DecisionView, 'action' | 'fromValue' | 'toValue' | 'bugId'>,
  refs: { bugs: Map<string, string>; issues: Map<string, string> },
  people = new Map<string, string>(),
): string {
  const bug = d.bugId ? (refs.bugs.get(d.bugId) ?? 'a report') : 'a report'
  const from = d.fromValue as unknown
  const to = d.toValue as unknown
  switch (d.action) {
    case 'CREATE_ISSUE':
      return d.bugId ? `Created this issue from ${bug}` : 'Created this issue'
    case 'EDIT': {
      const fields = Object.keys((to as Record<string, unknown>) ?? {}).map(
        (k) => EDIT_FIELDS[k] ?? k,
      )
      return fields.length ? `Edited the ${fields.join(' and ')}` : 'Edited the issue'
    }
    case 'SET_SEVERITY': {
      const a = str(valueOf(from, 'severity'))
      const b = str(valueOf(to, 'severity'))
      return `Changed severity from ${a ? severityLabel(a).label : 'not set'} to ${b ? severityLabel(b).label : 'not set'}${recommendedPart(to, 'severity')}`
    }
    case 'SET_PRIORITY': {
      const a = str(valueOf(from, 'priority'))
      const b = str(valueOf(to, 'priority'))
      return `Changed priority from ${a ?? 'not set'} to ${b ?? 'not set'}${recommendedPart(to, 'priority')}`
    }
    case 'ACCEPT_RECOMMENDATION':
    case 'REJECT_RECOMMENDATION': {
      const kind = str(valueOf(to, 'kind'))
      const what = kind ? (KIND_WORDS[kind] ?? kind.toLowerCase()) : 'a topic'
      return `${d.action === 'ACCEPT_RECOMMENDATION' ? 'Accepted' : 'Rejected'} the AI suggestion for the ${what}`
    }
    case 'ACCEPT_MATCH':
      return `Accepted ${bug} as a duplicate`
    case 'REJECT_MATCH':
      return `Rejected the suggested match with ${bug}`
    case 'LINK_REPORT':
      return `Linked ${bug} to this issue`
    case 'SEPARATE_REPORT':
      return `Separated ${bug} into its own issue`
    case 'MERGE_ISSUE': {
      const into = str(valueOf(to, 'mergedIntoId'))
      if (into) return `Merged into ${refs.issues.get(into) ?? 'another issue'}`
      return 'Took in the reports of a merged issue'
    }
    case 'EXTERNAL_ISSUE': {
      const key = str(valueOf(to, 'key')) ?? 'the Jira issue'
      const event = str(valueOf(to, 'event'))
      const remote = str(valueOf(to, 'remoteStatus'))
      if (event === 'created') return `Created ${key} in Jira`
      if (event === 'linked') return `Linked ${key} in Jira`
      if (event === 'resolved') return `Jira marked ${key} done${remote ? ` (${remote})` : ''}`
      if (event === 'reopened') return `Jira shows ${key} open again${remote ? ` (${remote})` : ''}`
      return `Updated the Jira link (${key})`
    }
    case 'ASSIGN': {
      const who = str(valueOf(to, 'assigneeId'))
      if (!who) return 'Removed the assignee'
      const name = people.get(who)
      return name ? `Assigned to ${name}` : 'Assigned the issue'
    }
    default: {
      const verb = STATUS_VERBS[d.action] ?? d.action
      const a = str(valueOf(from, 'status'))
      const b = str(valueOf(to, 'status'))
      return a && b ? `${verb} (${statusLabel(a).label} to ${statusLabel(b).label})` : verb
    }
  }
}

/** Plain sentences for the historical occurrences block. */
export function historySentences(
  h: HistoryView,
  refs: { bugs: Map<string, string> },
  people: Map<string, string>,
): string[] {
  const out: string[] = []
  for (const r of h.returnedAfterFix) {
    const on = refs.bugs.get(r.bugId)
    const tail = on ? ` (${on})` : ''
    if (r.daysToReturn === null) out.push(`Came back after it was marked fixed${tail}.`)
    else if (r.daysToReturn === 0) out.push(`Came back the same day it was marked fixed${tail}.`)
    else
      out.push(
        `Came back ${r.daysToReturn} ${r.daysToReturn === 1 ? 'day' : 'days'} after it was marked fixed${tail}.`,
      )
  }
  for (const r of h.reopened) {
    const by = r.byId ? people.get(r.byId) : undefined
    const how =
      r.via === 'bugHistory'
        ? 'a report on it was reopened'
        : by
          ? `by ${by}`
          : r.byId
            ? 'by a person'
            : 'automatically, when it was reported again'
    out.push(`Reopened on ${formatDate(r.at)}, ${how}.`)
  }
  for (const r of h.recurrences) {
    const times = r.count === 1 ? 'once' : `${r.count} times`
    out.push(
      r.kind === 'RECURRED_AFTER_FIX'
        ? `Reported again after a fix ${times}.`
        : `Reopened ${times} in total.`,
    )
  }
  return out
}

/** "Chrome / Windows", leaving out what the report did not give. */
export function environmentText(v: {
  browser: string | null
  os: string | null
  device: string | null
}): string {
  return [v.browser, v.os, v.device].filter(Boolean).join(' / ') || 'Environment not given'
}

/** The current text of a summary or likely cause, and whether it came from the AI. */
export function currentText(
  human: string | null,
  rec: RecommendationView | undefined,
  pick: (rec: RecommendationView) => string | null,
): { text: string; rec: RecommendationView | null } | null {
  const recText = rec ? pick(rec) : null
  // An accepted suggestion is copied into the human field; it stays marked as AI, "accepted".
  if (rec?.source === 'AI' && rec.state === 'ACCEPTED' && human !== null && human === recText) {
    return { text: human, rec }
  }
  if (human) return { text: human, rec: null }
  if (rec && recText) return { text: recText, rec }
  return null
}

/** Reads a string field of a recommendation value (SUMMARY.text, ROOT_CAUSE.hypothesis ...). */
export function recField(rec: RecommendationView, key: string): string | null {
  return str(valueOf(rec.value, key))
}

export function recList(rec: RecommendationView, key: string): string[] {
  const v = valueOf(rec.value, key)
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

/** "Asked on 3 Dec 2026; no reply yet" / "... reply received". */
export function requestInfoText(state: IssueDetail['plan']['requestInfo']): string | null {
  if (!state) return null
  return `Asked on ${formatDate(state.askedAt)}; ${state.answered ? 'reply received' : 'no reply yet'}.`
}

/** The latest note on a decision of this kind (the reason behind the current state). */
function latestNote(detail: IssueDetail, action: string): string | null {
  const rows = detail.decisions.filter((d) => d.action === action && d.note)
  rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return rows[0]?.note ?? null
}

/** The plain line beside the next-action bar: where the issue stands and who it waits on. */
export function statusLine(detail: IssueDetail): string {
  const { issue } = detail
  const why = (s: string, note: string | null) => (note ? `${s}: ${note}` : `${s}.`)
  switch (issue.status) {
    case 'NEW':
      return 'Waiting for a decision.'
    case 'NEEDS_INFO': {
      const asked = requestInfoText(detail.plan.requestInfo)
      return `Waiting for the reporter's answer.${asked ? ` ${asked}` : ''}`
    }
    case 'CONFIRMED':
      return 'Confirmed, waiting for a fix.'
    case 'IN_PROGRESS':
      return issue.assignee ? `Being fixed by ${issue.assignee.name}.` : 'Being fixed.'
    case 'FIXED':
      return 'Fixed, not yet retested.'
    case 'RETESTING': {
      const reports = detail.regression.rounds[0]?.reports ?? []
      const verified = reports.filter((r) => r.outcome === 'VERIFIED').length
      return reports.length
        ? `Waiting for the retest: ${verified} of ${reports.length} reports verified.`
        : 'Waiting for the retest.'
    }
    case 'VERIFIED':
      return 'Verified. Nothing to do.'
    case 'REOPENED':
      return why('Reopened', latestNote(detail, 'REOPEN'))
    case 'NOT_A_BUG':
      return why('Closed as not a bug', latestNote(detail, 'NOT_A_BUG'))
    default:
      return statusLabel(issue.status).label
  }
}
