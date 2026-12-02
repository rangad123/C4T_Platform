/** Triage on request, the pure part: no Next imports, so node:test reads it. */
import { plural } from './format'
import type { BugTriageState, TriageStateView } from './types'

/** How many reports "Triage all" takes: the new ones, the updated ones, and those whose analysis failed. */
export function toTriage(s: TriageStateView['summary']): number {
  return s.notTriaged + s.changed + s.failed
}

/** Every report Fresh triage takes: those with an issue and the new ones; a running one is left to finish. */
export function allReports(s: TriageStateView['summary']): number {
  return s.reports + s.notTriaged
}

/** What clicking Fresh triage will do: everything again, the triaged and unchanged reports too. */
export function freshTriageQuestion(s: TriageStateView['summary'], picker: boolean): string {
  const done = s.analysed - s.changed
  return (
    `Triage all ${plural(allReports(s), 'report')} again from scratch using ${picker ? 'the AI key chosen above' : 'your AI key'}?` +
    (done > 0 ? ` The ${done} already triaged will be analysed again too.` : '')
  )
}

/** What clicking Triage all will do, and what it will leave alone: reports triaged and not edited since. */
export function triageAllQuestion(s: TriageStateView['summary'], picker: boolean): string {
  const parts = [
    s.notTriaged > 0 ? plural(s.notTriaged, 'new report') : null,
    s.changed > 0 ? plural(s.changed, 'updated report') : null,
    s.failed > 0 ? plural(s.failed, 'report') + ' whose AI analysis failed' : null,
  ].filter(Boolean)
  const left = s.analysed - s.changed
  return (
    `Triage ${parts.join(', ').replace(/, ([^,]*)$/, ' and $1')} using ${picker ? 'the AI key chosen above' : 'your AI key'}?` +
    (left > 0 ? ` The ${left} already triaged will be left alone.` : '')
  )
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
  failed: 'Analysis failed',
  changed: 'Updated since',
  done: 'Triaged',
}

/** Where the start action may send the reader back to: a project or a bug of the admin portal. */
export function safeBack(value: string): string {
  return /^\/app\/admin\/(projects|bugs)\/[a-z0-9]+(\?[\w=&%.-]*)?$/i.test(value)
    ? value
    : '/app/admin/projects'
}
