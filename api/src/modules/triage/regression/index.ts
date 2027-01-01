import { AssignmentStatus, BugStatus, type TriageDecisionAction } from '@prisma/client'
import { prisma } from '../../../lib/prisma.js'
import { logger } from '../../../lib/logger.js'
import { createNotifications } from '../../notifications/notifications.service.js'
import { loadImpact } from '../impact/index.js'
import { notifyTriage } from '../notify/index.js'
import { FIXED_SIDE, type ImpactView, type RegressionView, type Tx } from '../triage.types.js'

/**
 * Regression intelligence (P4R, PHASE_4_DESIGN §3). Built on the existing
 * execution records (TestCase, TestCaseAssignment, TestReport) and the bug
 * workflow's own FIXED -> VERIFIED/REOPENED re-test. No new runner, no new
 * assignment, and nothing here ever moves a status: a person decides.
 */

export const RETEST_LIMIT = 10

/** The investigation plan's order (recommend/index.ts RELATION_RANK): the set is "the first 10 of plan.retest". */
const PLAN_RANK: Record<ImpactView['testCases'][number]['relation'], number> = {
  linked: 0,
  profile: 1,
  sameScenario: 2,
  sameFeature: 3,
}

const ELIGIBLE = [AssignmentStatus.ACCEPTED, AssignmentStatus.ACTIVE]
/** A retest round ends at the next of these decisions. */
const ROUND_END: TriageDecisionAction[] = ['VERIFY', 'REOPEN', 'SEND_RETEST']

function detach(what: string, ids: Record<string, string>, fn: () => Promise<unknown>): void {
  try {
    void fn().catch((err: unknown) => logger.error({ err, ...ids }, `Triage ${what} failed`))
  } catch (err) {
    logger.error({ err, ...ids }, `Triage ${what} failed`)
  }
}

const retestIdsOf = (toValue: unknown): string[] => {
  const ids = (toValue as { retest?: { testCaseIds?: unknown } } | null)?.retest?.testCaseIds
  return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : []
}

// ─── The retest set (inside applyDecision's transaction) ─────────────────────

/** Up to 10 related, live test cases of the issue's own project, in the plan's order. The client never sends ids. */
export async function retestSetFor(
  tx: Tx,
  projectId: string,
  issueId: string,
): Promise<{ testCaseIds: string[] }> {
  const issue = await tx.triageIssue.findUnique({
    where: { id: issueId },
    select: { projectId: true },
  })
  if (issue?.projectId !== projectId) return { testCaseIds: [] }
  const impact = await loadImpact(issueId, tx)
  // loadImpact already keeps only live cases on the issue's own project's builds.
  const ranked = [...impact.testCases]
    .sort((a, b) => PLAN_RANK[a.relation] - PLAN_RANK[b.relation])
    .map((t) => t.id)
  return { testCaseIds: [...new Set(ranked)].slice(0, RETEST_LIMIT) }
}

/** Test cases the team is waiting on: the latest retest set of every issue still being retested. */
export async function casesAwaitingRetest(projectId: string): Promise<Set<string>> {
  const issues = await prisma.triageIssue.findMany({
    where: { projectId, status: 'RETESTING' },
    select: {
      decisions: {
        where: { action: 'SEND_RETEST' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 1,
        select: { toValue: true },
      },
    },
  })
  return new Set(issues.flatMap((i) => i.decisions.flatMap((d) => retestIdsOf(d.toValue))))
}

// ─── Asking the testers already on those cases (after commit) ────────────────

/** Eligible = the case's assigned tester holds an ACCEPTED/ACTIVE roster row on the case's build (as assignTesters). */
async function eligibleTesters(projectId: string, testCaseIds: string[]) {
  if (testCaseIds.length === 0) return { cases: [], byCase: new Map<string, string[]>() }
  const cases = await prisma.testCase.findMany({
    where: { id: { in: testCaseIds }, deletedAt: null, build: { projectId } },
    select: { id: true, title: true, buildId: true, assignments: { select: { testerId: true } } },
  })
  const roster = await prisma.projectAssignment.findMany({
    where: {
      projectId,
      buildId: { in: [...new Set(cases.map((c) => c.buildId))] },
      testerId: { in: [...new Set(cases.flatMap((c) => c.assignments.map((a) => a.testerId)))] },
      status: { in: ELIGIBLE },
      tester: { deletedAt: null },
    },
    select: { buildId: true, testerId: true },
  })
  const on = new Set(roster.map((r) => `${r.buildId}:${r.testerId}`))
  const byCase = new Map(
    cases.map((c) => [
      c.id,
      c.assignments.map((a) => a.testerId).filter((t) => on.has(`${c.buildId}:${t}`)),
    ]),
  )
  return { cases, byCase }
}

/** Awaited in tests: notifies the eligible testers of the issue's latest retest set. */
export async function sendRetestAsks(issueId: string): Promise<{ sent: string[] }> {
  const sent = await prisma.triageDecision.findFirst({
    where: { issueId, action: 'SEND_RETEST' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { projectId: true, toValue: true },
  })
  if (!sent) return { sent: [] }
  const { cases, byCase } = await eligibleTesters(sent.projectId, retestIdsOf(sent.toValue))
  // One notice per tester and build, naming their cases; the link is the one assignTesters uses.
  const asks = new Map<string, { buildId: string; testerId: string; titles: string[] }>()
  for (const c of cases) {
    for (const testerId of byCase.get(c.id) ?? []) {
      const key = `${c.buildId}:${testerId}`
      const ask = asks.get(key) ?? { buildId: c.buildId, testerId, titles: [] }
      ask.titles.push(c.title)
      asks.set(key, ask)
    }
  }
  const project = await prisma.project.findUnique({
    where: { id: sent.projectId },
    select: { title: true },
  })
  for (const a of asks.values()) {
    const more = a.titles.length - 1
    await createNotifications([a.testerId], {
      type: 'PROJECT_ASSIGNED',
      title: `Retest after a fix: ${a.titles[0]}${more > 0 ? ` and ${more} more` : ''}`,
      body: `A bug was fixed in ${project?.title ?? 'your project'}. Please run these test cases again: ${a.titles.join(', ')}.`,
      link: `/app/tester/projects/${sent.projectId}?buildId=${a.buildId}&section=testing`,
      action: 'Open your test cases',
      // Owner 2026-11-29: a retest request is work, so it always shows in the app.
      alwaysInApp: true,
    })
  }
  return { sent: [...new Set([...asks.values()].map((a) => a.testerId))] }
}

/** Called by applyDecision after a SEND_RETEST commits. Detached, never throws. */
export function askRetesters(issueId: string): void {
  detach('retest ask', { issueId }, () => sendRetestAsks(issueId))
}

// ─── A test run was reported (testing.service createTestReport) ──────────────

export interface ExecutionEvent {
  issueId: string
  reason: 'failedRetest' | 'suspectedRegression'
}

/**
 * Awaited in tests. A FAIL on a case in an issue's retest set (or linked to one
 * of its reports) tells the issue's people. It never changes a status. A FAIL
 * whose linked bug is already triaged raises nothing: that bug is on its issue.
 */
export async function handleTestReportCreated(testReportId: string): Promise<ExecutionEvent[]> {
  const report = await prisma.testReport.findUnique({
    where: { id: testReportId },
    select: {
      result: true,
      linkedBug: { select: { triageMembership: { select: { issueId: true } } } },
      testCaseId: true,
      testerId: true,
      build: { select: { projectId: true } },
    },
  })
  if (report?.result !== 'FAIL' || report.linkedBug?.triageMembership) return []
  const projectId = report.build.projectId
  const caseId = report.testCaseId

  const [inSets, linked] = await Promise.all([
    prisma.triageDecision.findMany({
      where: {
        projectId,
        action: 'SEND_RETEST',
        toValue: { path: ['retest', 'testCaseIds'], array_contains: [caseId] },
      },
      select: { issueId: true },
    }),
    prisma.testReport.findMany({
      where: { testCaseId: caseId, linkedBugId: { not: null }, build: { projectId } },
      select: {
        linkedBug: { select: { deletedAt: true, triageMembership: { select: { issueId: true } } } },
      },
    }),
  ])
  const setIssues = new Set(inSets.map((d) => d.issueId))
  const linkedIssues = new Set(
    linked
      .map((l) => (l.linkedBug?.deletedAt ? null : l.linkedBug?.triageMembership?.issueId))
      .filter((x): x is string => !!x),
  )
  const ids = [...new Set([...setIssues, ...linkedIssues])]
  if (ids.length === 0) return []

  const issues = await prisma.triageIssue.findMany({
    where: { id: { in: ids }, projectId, status: { in: [...FIXED_SIDE] } },
    select: { id: true, status: true },
  })
  const events: ExecutionEvent[] = []
  for (const issue of issues) {
    if (issue.status === 'VERIFIED') {
      events.push({ issueId: issue.id, reason: 'suspectedRegression' })
      continue
    }
    // FIXED / RETESTING: only the latest round's set counts as a failed retest.
    const latest = await prisma.triageDecision.findFirst({
      where: { issueId: issue.id, action: 'SEND_RETEST' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { toValue: true },
    })
    if (latest && retestIdsOf(latest.toValue).includes(caseId))
      events.push({ issueId: issue.id, reason: 'failedRetest' })
  }
  for (const e of events) {
    notifyTriage({
      kind: 'retestFailed',
      issueId: e.issueId,
      via: 'execution',
      testCaseId: caseId,
      actorId: report.testerId,
    })
  }
  return events
}

/** The createTestReport hook. Detached, never throws, never moves a status. */
export function onTestReportCreated(testReportId: string): void {
  detach('test report hook', { testReportId }, () => handleTestReportCreated(testReportId))
}

// ─── Fix-verification history (computed on read) ─────────────────────────────

type Round = RegressionView['rounds'][number]

export async function loadRegression(
  issueId: string,
  opts: { testCases: boolean },
): Promise<RegressionView> {
  const issue = await prisma.triageIssue.findUnique({
    where: { id: issueId },
    select: { projectId: true },
  })
  if (!issue) return { rounds: [], suspectedRegressions: [], repeatCatchers: [] }
  const { projectId } = issue

  const [decisions, members] = await Promise.all([
    prisma.triageDecision.findMany({
      where: { issueId, projectId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { action: true, toValue: true, actorId: true, createdAt: true },
    }),
    prisma.triageIssueReport.findMany({
      where: { issueId, projectId, bug: { projectId, deletedAt: null } },
      select: { bugId: true },
    }),
  ])
  const memberIds = members.map((m) => m.bugId)
  const sends = decisions.filter((d) => d.action === 'SEND_RETEST')
  const allSetIds = [...new Set(sends.flatMap((s) => retestIdsOf(s.toValue)))]

  const [moves, runs, linkedRuns] = await Promise.all([
    memberIds.length && sends.length
      ? prisma.bugStatusHistory.findMany({
          where: {
            bugId: { in: memberIds },
            fromStatus: BugStatus.FIXED,
            toStatus: { in: [BugStatus.VERIFIED, BugStatus.REOPENED] },
            createdAt: { gte: sends[0]!.createdAt },
          },
          orderBy: { createdAt: 'asc' },
          select: { bugId: true, toStatus: true, createdAt: true },
        })
      : [],
    allSetIds.length
      ? prisma.testReport.findMany({
          where: { testCaseId: { in: allSetIds }, build: { projectId } },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            testCaseId: true,
            result: true,
            createdAt: true,
            reviewStatus: true,
            linkedBugId: true,
          },
        })
      : [],
    memberIds.length
      ? prisma.testReport.findMany({
          where: { linkedBugId: { in: memberIds }, build: { projectId } },
          select: { id: true, testCaseId: true, result: true, createdAt: true },
        })
      : [],
  ])
  const linkedCaseIds = [...new Set(linkedRuns.map((r) => r.testCaseId))]

  // Rounds: one per SEND_RETEST; the window ends at the next VERIFY / REOPEN / SEND_RETEST.
  const { byCase } = await eligibleTesters(projectId, allSetIds)
  const rounds: Round[] = sends.map((s, i) => {
    const end = decisions.slice(decisions.indexOf(s) + 1).find((d) => ROUND_END.includes(d.action))
    const inWindow = (at: Date) => at >= s.createdAt && (!end || at < end.createdAt)
    const testCaseIds = retestIdsOf(s.toValue)
    const reports = memberIds.map((bugId) => {
      const last = moves.filter((m) => m.bugId === bugId && inWindow(m.createdAt)).at(-1)
      return last
        ? { bugId, outcome: last.toStatus as 'VERIFIED' | 'REOPENED', at: last.createdAt }
        : { bugId, outcome: 'PENDING' as const, at: null }
    })
    const executions = runs
      .filter((r) => testCaseIds.includes(r.testCaseId) && inWindow(r.createdAt))
      .map((r) => ({
        testReportId: r.id,
        testCaseId: r.testCaseId,
        result: r.result,
        at: r.createdAt,
        reviewStatus: r.reviewStatus,
      }))
    const outcome: Round['outcome'] = !end
      ? 'PENDING'
      : end.action === 'VERIFY'
        ? 'VERIFIED'
        : end.action === 'REOPEN'
          ? 'REOPENED'
          : 'SUPERSEDED'
    return {
      round: i + 1,
      sentAt: s.createdAt,
      sentById: s.actorId,
      testCaseIds,
      reports,
      executions,
      outcome,
      failedExecutions: executions.filter((x) => x.result === 'FAIL').length,
      unassignedCaseIds: testCaseIds.filter((id) => !byCase.get(id)?.length),
    }
  })

  // Suspected regressions: a FAIL with no linked bug, on a retest-set or linked case, while the issue stood VERIFIED.
  const verified: { from: Date; to: Date | null }[] = []
  for (const d of decisions) {
    const status = (d.toValue as { status?: unknown } | null)?.status
    if (typeof status !== 'string') continue
    const open = verified.at(-1)
    if (status === 'VERIFIED' && (!open || open.to)) verified.push({ from: d.createdAt, to: null })
    else if (status !== 'VERIFIED' && open && !open.to) open.to = d.createdAt
  }
  const whileVerified = (at: Date) => verified.some((p) => at >= p.from && (!p.to || at < p.to))
  const watched = new Set([...allSetIds, ...linkedCaseIds])
  const candidates = watched.size
    ? await prisma.testReport.findMany({
        where: {
          testCaseId: { in: [...watched] },
          build: { projectId },
          result: 'FAIL',
          linkedBugId: null,
        },
        select: { id: true, testCaseId: true, createdAt: true },
      })
    : []
  const suspectedRegressions = candidates
    .filter((r) => whileVerified(r.createdAt))
    .map((r) => ({
      testReportId: r.id,
      testCaseId: r.testCaseId,
      at: r.createdAt,
      reason: allSetIds.includes(r.testCaseId) ? ('retestCase' as const) : ('linkedCase' as const),
    }))
    .sort((a, b) => b.at.getTime() - a.at.getTime())

  // Repeat catchers: >= 2 FAILs tied to this issue (linked to a report, or on a set case after it was sent).
  const firstSent = new Map<string, Date>()
  for (const s of sends)
    for (const id of retestIdsOf(s.toValue)) if (!firstSent.has(id)) firstSent.set(id, s.createdAt)
  const catches = new Map<string, { n: number; lastAt: Date; ids: Set<string> }>()
  const count = (r: { id: string; testCaseId: string; createdAt: Date }) => {
    const c = catches.get(r.testCaseId) ?? { n: 0, lastAt: r.createdAt, ids: new Set<string>() }
    if (c.ids.has(r.id)) return
    c.ids.add(r.id)
    c.n += 1
    if (r.createdAt > c.lastAt) c.lastAt = r.createdAt
    catches.set(r.testCaseId, c)
  }
  for (const r of linkedRuns) if (r.result === 'FAIL') count(r)
  for (const r of runs) {
    const since = firstSent.get(r.testCaseId)
    if (r.result === 'FAIL' && !r.linkedBugId && since && r.createdAt >= since) count(r)
  }
  const repeated = [...catches].filter(([, c]) => c.n >= 2)
  const titles = repeated.length
    ? new Map(
        (
          await prisma.testCase.findMany({
            where: { id: { in: repeated.map(([id]) => id) }, build: { projectId } },
            select: { id: true, title: true },
          })
        ).map((c) => [c.id, c.title]),
      )
    : new Map<string, string>()
  const repeatCatchers = repeated
    .filter(([id]) => titles.has(id))
    .map(([testCaseId, c]) => ({
      testCaseId,
      title: titles.get(testCaseId)!,
      catches: c.n,
      lastAt: c.lastAt,
    }))
    .sort((a, b) => b.catches - a.catches || b.lastAt.getTime() - a.lastAt.getTime())

  const view: RegressionView = { rounds: rounds.reverse(), suspectedRegressions, repeatCatchers }
  return opts.testCases ? view : withoutTestCases(view)
}

/** The testcase.read rule (as withoutTestCaseRefs): no case ids, executions or titles. */
export function withoutTestCases(v: RegressionView): RegressionView {
  return {
    rounds: v.rounds.map((r) => ({ ...r, testCaseIds: [], executions: [], unassignedCaseIds: [] })),
    suspectedRegressions: [],
    repeatCatchers: [],
  }
}
