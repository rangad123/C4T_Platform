/** The key changes of one triaged bug, as short points (pure: no React, no Next). */
import { categoryLabel, severityLabel } from '@/lib/triage/labels'
import type { BugSeverity, IssueDetail } from '@/lib/triage/types'
import { decisionSentence, peopleIndex } from './text'

const SEVERITY_RANK: Record<BugSeverity, number> = { LOW: 0, MEDIUM: 1, HIGH: 2, CRITICAL: 3 }
/** Decisions that are not a change worth a line: the creation, the AI suggestions' own clicks and Jira. */
const QUIET = new Set([
  'CREATE_ISSUE',
  'EDIT',
  'ACCEPT_RECOMMENDATION',
  'REJECT_RECOMMENDATION',
  'REJECT_MATCH',
  'EXTERNAL_ISSUE',
])
const MAX_POINTS = 6
const MAX_DECISIONS = 4

/** The value most reports gave; a tie goes to the higher severity. */
function mostReported<T extends string>(values: T[], rank: (v: T) => number): T | null {
  const n = new Map<T, number>()
  for (const v of values) n.set(v, (n.get(v) ?? 0) + 1)
  return [...n].sort((a, b) => b[1] - a[1] || rank(b[0]) - rank(a[0]))[0]?.[0] ?? null
}

/**
 * What triage changed against what the testers reported (severity and category), the duplicates it
 * merged, and the latest decisions people took. Empty when nothing changed.
 */
export function changePoints(
  detail: IssueDetail,
  testerTypes: readonly (string | null)[],
  refs: { bugs: Map<string, string>; issues: Map<string, string> },
): string[] {
  const points: string[] = []
  const { assessment, issue, reports } = detail

  // A severity a person set is told by their own decision below; this one is the AI's.
  const reported = mostReported(
    reports.map((r) => r.severity),
    (s) => SEVERITY_RANK[s],
  )
  const now = assessment.effective.severity
  if (issue.severity === null && reported && reported !== now) {
    const verb = SEVERITY_RANK[now] > SEVERITY_RANK[reported] ? 'raised' : 'lowered'
    points.push(
      `Severity ${verb} from ${severityLabel(reported).label} to ${severityLabel(now).label}.`,
    )
  }

  const type = mostReported(
    testerTypes.filter((t): t is string => !!t),
    () => 0,
  )
  if (assessment.category && assessment.category !== type) {
    points.push(
      type
        ? `Category changed from ${categoryLabel(type)} to ${categoryLabel(assessment.category)}.`
        : `Category set to ${categoryLabel(assessment.category)}.`,
    )
  }

  const merged = reports.length - 1
  if (merged > 0) {
    const first = [...reports].sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0]!
    points.push(
      `${merged} duplicate ${merged === 1 ? 'report' : 'reports'} merged into ${first.reference}.`,
    )
  }

  const people = peopleIndex(detail)
  const recent = detail.decisions
    .filter((d) => !QUIET.has(d.action))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, MAX_DECISIONS)
  for (const d of recent) {
    const text = decisionSentence(d, refs, people).replace(/ \(recommended[^)]*\)$/, '')
    points.push(d.actor ? `${text}, by ${d.actor.name}.` : `${text}.`)
  }
  return points.slice(0, MAX_POINTS)
}
