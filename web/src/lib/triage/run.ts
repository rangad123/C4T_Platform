/** Triage on request, the pure part: no Next imports, so node:test reads it. */
import { plural } from './format'
import type { BugTriageState, TriageStateView } from './types'

/** How many reports "Triage all" would take: new, failed or updated. */
export function toTriage(s: TriageStateView['summary']): number {
  return s.notTriaged + s.failed + s.changed
}

/** What triage has done in a project, one plain sentence per line. */
export function summaryLines(s: TriageStateView['summary']): string[] {
  const grouped = s.reports - s.issues
  const lines = [
    s.reports === 0
      ? 'No reports have been triaged yet.'
      : `${plural(s.reports, 'report')} triaged into ${plural(s.issues, 'issue')}` +
        (grouped > 0 ? `, ${grouped} grouped as duplicates.` : '.'),
  ]
  if (s.reports > 0) {
    lines.push(`AI analysis is done for ${s.analysed} of ${s.reports}.`)
    lines.push(
      s.possibleDuplicates > 0
        ? `${plural(s.possibleDuplicates, 'possible duplicate')} to review.`
        : 'No possible duplicates to review.',
    )
  }
  if (s.running > 0) lines.push(`${plural(s.running, 'report')} being triaged now.`)
  if (s.failed > 0) {
    lines.push(`${s.failed} failed${s.failureReason ? `: ${s.failureReason}` : '.'}`)
  }
  if (s.changed > 0) lines.push(`${s.changed} updated since being triaged.`)
  if (s.notTriaged > 0) lines.push(`${plural(s.notTriaged, 'report')} not triaged yet.`)
  return lines
}

const RANK: Record<BugTriageState['state'], number> = {
  running: 4,
  failed: 3,
  changed: 2,
  none: 1,
  done: 0,
}

/** Changes whenever a watched report (comma-separated ids; all when empty) moves on. */
export function progressSignature(bugs: readonly BugTriageState[], watched: string): string {
  const ids = new Set(watched ? watched.split(',') : [])
  return bugs
    .filter((b) => ids.size === 0 || ids.has(b.bugId))
    .map((b) => `${b.bugId}:${b.state}:${b.step}:${b.stepLabel}`)
    .join('|')
}

/** Each issue's state: the most pressing one among its reports. */
export function statesByIssue(bugs: readonly BugTriageState[]): Map<string, BugTriageState> {
  const out = new Map<string, BugTriageState>()
  for (const b of bugs) {
    if (!b.issueId) continue
    const seen = out.get(b.issueId)
    if (!seen || RANK[b.state] > RANK[seen.state]) out.set(b.issueId, b)
  }
  return out
}

export const STATE_LABELS: Record<BugTriageState['state'], string> = {
  none: 'Not triaged',
  running: 'Triaging',
  failed: 'Failed',
  changed: 'Updated since',
  done: 'Triaged',
}

/** Where the start action may send the reader back to: a project or a bug of the admin portal. */
export function safeBack(value: string): string {
  return /^\/app\/admin\/(projects|bugs)\/[a-z0-9]+(\?[\w=&%.-]*)?$/i.test(value)
    ? value
    : '/app/admin/projects'
}
