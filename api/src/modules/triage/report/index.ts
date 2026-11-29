import {
  BugSeverity,
  TriageIssueStatus,
  TriagePriority,
  TriageRecommendationKind,
  type TriageDecisionAction,
} from '@prisma/client'
import { prisma } from '../../../lib/prisma.js'
import { can } from '../../../lib/access/policy.js'
import { projectHistory } from '../history/index.js'
import { assessIssues } from '../priority/index.js'
import { OPEN_STATUSES, type TriageReport } from '../triage.types.js'
import type { ProjectAccess } from '../triage.service.js'

/**
 * Project-level triage report (PHASE_4_DESIGN §5): GET /v1/triage/report. Read-only, computed on read, nothing
 * stored. No names, emails, report text, comments or AI text: the only strings are area names and test-case
 * titles (the latter only with testcase.read). No CSV or download anywhere (memory c4t-no-csv-export).
 */

const DAY = 86_400_000

const zeros = <K extends string>(keys: readonly K[]) =>
  Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>
const rate = (n: number, d: number) => (d === 0 ? 0 : Math.round((n / d) * 100) / 100)
const round1 = (x: number) => Math.round(x * 10) / 10

export function median(xs: number[]): number | null {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}

/** Monday 00:00 UTC of d's week (the bucketStart idea of reports.routes.ts). */
export function weekStart(d: Date): Date {
  const day = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7))
  return day
}

const retestIds = (toValue: unknown): string[] => {
  const ids = (toValue as { retest?: { testCaseIds?: unknown } } | null)?.retest?.testCaseIds
  return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : []
}

/** The caller (triage.service getReport) has checked triage.read and resolved the window. */
export async function buildReport(
  access: ProjectAccess,
  window: { from: Date; to: Date },
): Promise<TriageReport> {
  const { projectId } = access
  // Test-case titles and ids only for callers who may read test cases (the Phase 2 rule).
  const testCases = can(access.user, 'testcase.read', access.relations)
  const { from, to } = window
  const inWindow = { gte: from, lte: to }

  const [memberships, issues, decisions, recurredAfterFix, recommendations, assessed, history] =
    await Promise.all([
      // shortcut: every live membership of the project, like loadSharedCauseEdges; fine to ~50k triaged reports.
      prisma.triageIssueReport.findMany({
        where: { projectId, bug: { projectId, deletedAt: null }, issue: { projectId } },
        select: {
          issueId: true,
          bugId: true,
          source: true,
          matchId: true,
          bug: {
            select: {
              createdAt: true,
              externalIssues: { select: { key: true, remoteCategory: true } },
            },
          },
        },
      }),
      prisma.triageIssue.findMany({
        where: { projectId },
        select: { id: true, status: true, createdAt: true },
      }),
      prisma.triageDecision.findMany({
        where: { projectId, issue: { projectId } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { issueId: true, action: true, source: true, toValue: true, createdAt: true },
      }),
      prisma.triageRecurrence.count({
        where: { projectId, issue: { projectId }, kind: 'RECURRED_AFTER_FIX', createdAt: inWindow },
      }),
      prisma.triageRecommendation.groupBy({
        by: ['kind', 'state'],
        where: { projectId, source: 'AI', createdAt: inWindow },
        _count: { _all: true },
      }),
      assessIssues(projectId),
      projectHistory(projectId),
    ])

  const at = (d: Date) => d.getTime() >= from.getTime() && d.getTime() <= to.getTime()
  const liveIssues = new Set(memberships.map((m) => m.issueId))

  // ── Intake: reports that arrived in the window, and how many joined an existing issue.
  const earliest = new Map<string, { bugId: string; t: number }>()
  for (const m of memberships) {
    const t = m.bug.createdAt.getTime()
    const e = earliest.get(m.issueId)
    if (!e || t < e.t || (t === e.t && m.bugId < e.bugId))
      earliest.set(m.issueId, { bugId: m.bugId, t })
  }
  const arrived = memberships.filter((m) => at(m.bug.createdAt))
  const duplicateReports = arrived.filter((m) => earliest.get(m.issueId)!.bugId !== m.bugId).length
  const windowIssues = issues.filter((i) => at(i.createdAt) && liveIssues.has(i.id))

  const byStatus = zeros(Object.values(TriageIssueStatus))
  for (const i of windowIssues) byStatus[i.status] += 1

  // ── Effective (human, else engine) priority and severity of the open issues, as of now.
  const byPriority = zeros(Object.values(TriagePriority))
  const bySeverity = zeros(Object.values(BugSeverity))
  const open = issues.filter(
    (i) => (OPEN_STATUSES as readonly string[]).includes(i.status) && liveIssues.has(i.id),
  )
  for (const i of open) {
    const a = assessed.assessments.get(i.id)
    if (!a) continue
    byPriority[a.effective.priority] += 1
    bySeverity[a.effective.severity] += 1
  }

  // ── Flow, over the issues created in the window.
  const byIssue = new Map<string, typeof decisions>()
  for (const d of decisions) byIssue.set(d.issueId, [...(byIssue.get(d.issueId) ?? []), d])
  const first = (list: typeof decisions, action: TriageDecisionAction, after = 0) =>
    list.find((d) => d.action === action && d.createdAt.getTime() >= after)
  const toConfirm: number[] = []
  const toFix: number[] = []
  const toVerify: number[] = []
  let fixedCount = 0
  let reopenedAfterFix = 0
  for (const i of windowIssues) {
    const list = byIssue.get(i.id) ?? []
    const confirm = first(list, 'CONFIRM')
    if (confirm) toConfirm.push((confirm.createdAt.getTime() - i.createdAt.getTime()) / 3_600_000)
    const fixed = first(list, 'MARK_FIXED')
    if (!fixed) continue
    fixedCount += 1
    toFix.push((fixed.createdAt.getTime() - i.createdAt.getTime()) / DAY)
    const verify = first(list, 'VERIFY', fixed.createdAt.getTime())
    if (verify) toVerify.push((verify.createdAt.getTime() - fixed.createdAt.getTime()) / DAY)
    if (first(list, 'REOPEN', fixed.createdAt.getTime())) reopenedAfterFix += 1
  }
  const med = (xs: number[]) => {
    const m = median(xs)
    return m === null ? null : round1(m)
  }

  // ── Decisions people made in the window.
  const windowDecisions = decisions.filter((d) => at(d.createdAt))
  const human = (a: TriageDecisionAction) =>
    windowDecisions.filter((d) => d.source === 'HUMAN' && d.action === a).length
  const ai = Object.values(TriageRecommendationKind)
    .map((kind) => {
      const n = (state: string) =>
        recommendations.find((r) => r.kind === kind && r.state === state)?._count._all ?? 0
      return { kind, accepted: n('ACCEPTED'), rejected: n('REJECTED'), open: n('PROPOSED') }
    })
    .filter((r) => r.accepted + r.rejected + r.open > 0)

  // ── Retest rounds sent in the window. A round ends at the next VERIFY, REOPEN or SEND_RETEST of its issue.
  const rounds = windowDecisions
    .filter((d) => d.action === 'SEND_RETEST')
    .map((d) => {
      const next = (byIssue.get(d.issueId) ?? []).find(
        (n) =>
          n.createdAt.getTime() > d.createdAt.getTime() &&
          ['VERIFY', 'REOPEN', 'SEND_RETEST'].includes(n.action),
      )
      return {
        sentAt: d.createdAt,
        end: next?.createdAt ?? null,
        outcome: next?.action ?? null,
        testCaseIds: retestIds(d.toValue),
      }
    })
  const retestCaseIds = [...new Set(rounds.flatMap((r) => r.testCaseIds))]
  const memberBugIds = memberships.map((m) => m.bugId)
  const fails = await prisma.testReport.findMany({
    where: {
      result: 'FAIL',
      createdAt: inWindow,
      build: { projectId },
      testCase: { deletedAt: null, build: { projectId } },
      OR: [{ linkedBugId: { in: memberBugIds } }, { testCaseId: { in: retestCaseIds } }],
    },
    select: {
      testCaseId: true,
      linkedBugId: true,
      createdAt: true,
      testCase: { select: { title: true } },
    },
  })
  const inRound = (f: (typeof fails)[number], r: (typeof rounds)[number]) =>
    r.testCaseIds.includes(f.testCaseId) &&
    f.createdAt.getTime() >= r.sentAt.getTime() &&
    (!r.end || f.createdAt.getTime() < r.end.getTime())
  const failedExecutions = fails.filter((f) => rounds.some((r) => inRound(f, r))).length

  const catches = new Map<string, { title: string; catches: number }>()
  for (const f of fails) {
    const tied =
      (!!f.linkedBugId && memberBugIds.includes(f.linkedBugId)) || rounds.some((r) => inRound(f, r))
    if (!tied) continue
    const c = catches.get(f.testCaseId) ?? { title: f.testCase.title, catches: 0 }
    c.catches += 1
    catches.set(f.testCaseId, c)
  }
  const repeatCatchers = testCases
    ? [...catches.entries()]
        .filter(([, c]) => c.catches >= 2)
        .map(([testCaseId, c]) => ({ testCaseId, ...c }))
        .sort((a, b) => b.catches - a.catches || a.title.localeCompare(b.title))
        .slice(0, 10)
    : []

  // ── Jira, as last checked (pull only; nothing here calls Jira).
  const inJira = new Set<string>()
  const done = new Set<string>()
  for (const m of memberships) {
    for (const e of m.bug.externalIssues) {
      if (!e.key) continue
      inJira.add(m.issueId)
      if (e.remoteCategory === 'done') done.add(m.issueId)
    }
  }
  const openIds = new Set(open.map((i) => i.id))

  // ── Weekly series, Monday-based, covering the window.
  const weeks = new Map<
    number,
    { weekStart: Date; reports: number; issues: number; fixed: number }
  >()
  for (let d = weekStart(from); d.getTime() <= to.getTime(); d = new Date(d.getTime() + 7 * DAY)) {
    weeks.set(d.getTime(), { weekStart: d, reports: 0, issues: 0, fixed: 0 })
  }
  const bump = (d: Date, k: 'reports' | 'issues' | 'fixed') => {
    const w = weeks.get(weekStart(d).getTime())
    if (w) w[k] += 1
  }
  for (const m of arrived) bump(m.bug.createdAt, 'reports')
  for (const i of windowIssues) bump(i.createdAt, 'issues')
  for (const [issueId, list] of byIssue) {
    const fixed = liveIssues.has(issueId) ? first(list, 'MARK_FIXED') : undefined
    if (fixed && at(fixed.createdAt)) bump(fixed.createdAt, 'fixed')
  }

  return {
    window: { from, to },
    intake: {
      reports: arrived.length,
      issues: windowIssues.length,
      autoAttached: arrived.filter((m) => m.source === 'SYSTEM' && m.matchId).length,
      duplicateReports,
      duplicateRate: rate(duplicateReports, arrived.length),
    },
    byStatus,
    byPriority,
    bySeverity,
    flow: {
      medianHoursToConfirm: med(toConfirm),
      medianDaysToFix: med(toFix),
      medianDaysToVerify: med(toVerify),
      reopenRate: rate(reopenedAfterFix, fixedCount),
      recurredAfterFix,
    },
    decisions: {
      severityOverrides: human('SET_SEVERITY'),
      priorityOverrides: human('SET_PRIORITY'),
      notABug: human('NOT_A_BUG'),
      ai,
    },
    retest: {
      rounds: rounds.length,
      verified: rounds.filter((r) => r.outcome === 'VERIFY').length,
      reopened: rounds.filter((r) => r.outcome === 'REOPEN').length,
      pending: rounds.filter((r) => r.outcome === null).length,
      failedExecutions,
    },
    repeatCatchers,
    areas: history.areas.slice(0, 5),
    jira: {
      issuesInJira: inJira.size,
      doneInJira: done.size,
      doneInJiraOpenHere: [...done].filter((id) => openIds.has(id)).length,
    },
    weekly: [...weeks.values()],
  }
}
