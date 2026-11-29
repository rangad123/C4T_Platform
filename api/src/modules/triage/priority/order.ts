import type { TriageIssueStatus } from '@prisma/client'
import type {
  FixOrderEntry,
  FixOrderInput,
  GroupInputIssue,
  RootCauseGroup,
  SharedCauseEdge,
} from '../triage.types.js'
import { OPEN_STATUSES } from '../triage.types.js'
import { higherPriority, priorityRank } from './model.js'

const isOpen = (s: TriageIssueStatus) => (OPEN_STATUSES as readonly TriageIssueStatus[]).includes(s)

const REASON_TEXT: Record<SharedCauseEdge['reason'], string> = {
  match: 'reports matched as related',
  errorSignature: 'same error signature',
  stackTop: 'same top stack frame',
  acceptedComponent: 'same accepted root-cause component',
}

/**
 * Common-root-cause groups: union-find over open issues joined by shared-cause edges. LIKELY_DUPLICATE
 * edges (`likelySame`) are merge suggestions and never join a group. Groups of one are dropped. A group is
 * computed, not stored, and is not a merge.
 */
export function groupByRootCause(
  edges: SharedCauseEdge[],
  issues: GroupInputIssue[],
): RootCauseGroup[] {
  const open = new Map(issues.filter((i) => isOpen(i.status)).map((i) => [i.id, i]))
  const parent = new Map<string, string>()
  for (const id of open.keys()) parent.set(id, id)
  const find = (start: string): string => {
    let x = start
    let r = x
    while (parent.get(r) !== r) r = parent.get(r)!
    while (parent.get(x) !== r) {
      const next = parent.get(x)!
      parent.set(x, r)
      x = next
    }
    return r
  }
  const used: SharedCauseEdge[] = []
  for (const e of edges) {
    if (e.likelySame || e.fromIssueId === e.toIssueId) continue
    if (!open.has(e.fromIssueId) || !open.has(e.toIssueId)) continue
    used.push(e)
    const a = find(e.fromIssueId)
    const b = find(e.toIssueId)
    if (a !== b) parent.set(a < b ? b : a, a < b ? a : b)
  }
  const members = new Map<string, string[]>()
  for (const id of open.keys()) {
    const r = find(id)
    members.set(r, [...(members.get(r) ?? []), id])
  }
  const groups: RootCauseGroup[] = []
  for (const [, ids] of members) {
    if (ids.length < 2) continue
    ids.sort()
    const inGroup = new Set(ids)
    const reasons = [
      ...new Set(
        used
          .filter((e) => inGroup.has(e.fromIssueId))
          .map((e) => (e.detail ? `${REASON_TEXT[e.reason]}: ${e.detail}` : REASON_TEXT[e.reason])),
      ),
    ].sort()
    const bestPriority = ids.map((id) => open.get(id)!.priority).reduce(higherPriority)
    groups.push({ groupKey: `rc:${ids[0]}`, issueIds: ids, reasons, bestPriority })
  }
  return groups.sort(
    (a, b) => b.issueIds.length - a.issueIds.length || a.groupKey.localeCompare(b.groupKey),
  )
}

/**
 * Recommended fix order over open issues only (FIXED and RETESTING wait for verification): effective
 * priority, then score (high first), then root-cause group size (large first), then first reported (old first).
 */
export function fixOrder(rows: FixOrderInput[]): FixOrderEntry[] {
  return rows
    .filter((r) => isOpen(r.status))
    .sort(
      (a, b) =>
        priorityRank(a.assessment.effective.priority) -
          priorityRank(b.assessment.effective.priority) ||
        b.assessment.recommended.score - a.assessment.recommended.score ||
        b.groupSize - a.groupSize ||
        a.firstReportedAt.getTime() - b.firstReportedAt.getTime() ||
        a.issueId.localeCompare(b.issueId),
    )
    .map((r, n) => ({
      issueId: r.issueId,
      rank: n + 1,
      priority: r.assessment.effective.priority,
      score: r.assessment.recommended.score,
      groupKey: r.groupKey,
    }))
}
