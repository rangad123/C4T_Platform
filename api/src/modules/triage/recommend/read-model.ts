import type { BugType } from '@prisma/client'
import { prisma } from '../../../lib/prisma.js'
import { loadImpact } from '../impact/index.js'
import { loadHistory } from '../history/index.js'
import { assessIssues, assessPriority, loadPriorityFacts } from '../priority/index.js'
import { buildPlan } from './index.js'
import { seenElsewhere } from '../crossproject/index.js'
import { loadRegression } from '../regression/index.js'
import { maybeRefreshJira, triageJiraBlock } from '../../bug-tracker/triage-jira.js'
import type { ProjectAccess } from '../triage.service.js'
import {
  type IssueDetail,
  type IssueDetailCore,
  type IssueListRow,
  type IssueRow,
  type PlanBugFacts,
  type PriorityAssessment,
  type RequestInfoState,
} from '../triage.types.js'

/**
 * Phase 2 read model (P2D): wires the other lanes' functions into the
 * existing reads. Everything is computed when read; nothing is stored here.
 * Callers have already checked access (project + role).
 */

type Phase2Blocks = Pick<
  IssueDetail,
  'impact' | 'history' | 'assessment' | 'plan' | 'group' | 'elsewhere' | 'regression' | 'jira'
>

/** One issue's assessment (used by the detail and by the decision snapshot). */
export async function assessOne(projectId: string, issueId: string): Promise<PriorityAssessment> {
  const facts = (await loadPriorityFacts(projectId, [issueId])).get(issueId)
  if (!facts) throw new Error(`No priority facts for issue ${issueId}`)
  return assessPriority(facts)
}

/** What a SET_SEVERITY / SET_PRIORITY decision records as "what the person saw" (server side). */
export async function recommendedSnapshot(projectId: string, issueId: string) {
  const a = await assessOne(projectId, issueId)
  return { ...a.recommended, factorCodes: a.factors.map((f) => f.code) }
}

async function planBugFacts(bugIds: string[]): Promise<PlanBugFacts[]> {
  if (bugIds.length === 0) return []
  const rows = await prisma.bug.findMany({
    where: { id: { in: bugIds }, deletedAt: null },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      reference: true,
      videoUrl: true,
      feature: { select: { name: true } },
      attachments: {
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          file: { select: { originalName: true, mimeType: true, sizeBytes: true } },
        },
      },
    },
  })
  return rows.map((b) => ({
    bugId: b.id,
    reference: b.reference,
    featureName: b.feature?.name ?? null,
    videoUrl: b.videoUrl,
    attachments: b.attachments.map((a) => ({
      id: a.id,
      name: a.file.originalName,
      mime: a.file.mimeType,
      sizeBytes: a.file.sizeBytes,
    })),
  }))
}

/** The last human REQUEST_INFO; answered once a member's own reporter adds a non-internal comment after it. */
async function requestInfoState(core: IssueDetailCore): Promise<RequestInfoState> {
  const asked = core.decisions
    .filter((d) => d.action === 'REQUEST_INFO' && d.source === 'HUMAN')
    .at(-1)
  if (!asked) return null
  const replies = await prisma.bugComment.findMany({
    where: {
      bugId: { in: core.reports.map((r) => r.bugId) },
      isInternal: false,
      createdAt: { gt: asked.createdAt },
    },
    select: { authorId: true, bug: { select: { reportedById: true } } },
  })
  return {
    askedAt: asked.createdAt,
    answered: replies.some((c) => c.authorId === c.bug.reportedById),
  }
}

const isTestCaseRef = (x: unknown): boolean =>
  typeof x === 'object' && x !== null && (x as { type?: unknown }).type === 'testCase'

/**
 * Drops every `testCase` evidence ref, and every list item that only stands on
 * one (`{ ref }`, `{ evidence }`), anywhere in a detail: AI recommendations,
 * impact sources, plan evidence. For a caller without testcase.read.
 */
export function withoutTestCaseRefs<T>(v: T): T {
  if (Array.isArray(v)) {
    return v
      .filter((x) => !isTestCaseRef(x) && !isTestCaseRef(x?.ref) && !isTestCaseRef(x?.evidence))
      .map(withoutTestCaseRefs) as T
  }
  if (typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === Object.prototype) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, withoutTestCaseRefs(x)])) as T
  }
  return v
}

/**
 * The Phase 2 blocks of one issue. `testCases: false` strips test-case,
 * execution and workflow (scenario) data for a caller without testcase.read.
 */
export async function phase2Blocks(
  core: IssueDetailCore,
  opts: { testCases: boolean; access: ProjectAccess },
): Promise<Phase2Blocks> {
  const { id, projectId } = core.issue
  // Phase 4: a manage caller's read may start the detached Jira status check (P4J; returns at once).
  if (opts.access.manage) maybeRefreshJira(opts.access, core)
  const [impactRaw, history, assessed, all, bugs, requestInfo, elsewhere, regression, jira] =
    await Promise.all([
      loadImpact(id),
      loadHistory(id),
      assessOne(projectId, id),
      assessIssues(projectId),
      planBugFacts(core.reports.map((r) => r.bugId)),
      requestInfoState(core),
      seenElsewhere(opts.access, id),
      loadRegression(id, { testCases: opts.testCases }),
      triageJiraBlock(opts.access, core),
    ])
  // A human value always wins over the engine's (the engine never writes the issue).
  const { severity, priority } = core.issue
  const assessment: PriorityAssessment = {
    ...assessed,
    effective: {
      severity: severity ?? assessed.recommended.severity,
      priority: priority ?? assessed.recommended.priority,
      source: severity || priority ? 'human' : 'engine',
    },
  }
  const impact = opts.testCases
    ? impactRaw
    : { ...impactRaw, testCases: [], executions: [], workflows: [] }
  const group = all.groups.find((g) => g.issueIds.includes(id)) ?? null
  const groupRefs = group
    ? await prisma.triageIssue.findMany({
        where: { projectId, id: { in: group.issueIds.filter((i) => i !== id) } },
        select: { id: true, reference: true },
      })
    : []
  const plan = buildPlan({
    detail: core,
    impact,
    history,
    assessment,
    group,
    requestInfo,
    bugs,
    groupRefs,
  })
  return { impact, history, assessment, plan, group, elsewhere, regression, jira }
}

/** The Phase 2 list fields for one page of rows. */
export async function listRowExtras(
  projectId: string,
  rows: IssueRow[],
  ranks: Map<string, number> | null,
  assessments?: Map<string, PriorityAssessment>,
): Promise<IssueListRow[]> {
  if (rows.length === 0) return []
  const ids = rows.map((r) => r.id)
  const [members, recurrences, assessed] = await Promise.all([
    prisma.triageIssueReport.findMany({
      where: { issueId: { in: ids }, bug: { deletedAt: null } },
      select: {
        issueId: true,
        bug: {
          select: {
            reportedById: true,
            reference: true,
            type: true,
            createdAt: true,
            feature: { select: { name: true } },
            triageProfile: { select: { components: true } },
          },
        },
      },
    }),
    prisma.triageRecurrence.groupBy({
      by: ['issueId'],
      where: { issueId: { in: ids } },
      _count: { _all: true },
    }),
    assessments
      ? Promise.resolve(assessments)
      : assessIssues(projectId, ids).then((r) => r.assessments),
  ])
  const missing = ids.filter((i) => !assessed.has(i))
  if (missing.length) {
    const facts = await loadPriorityFacts(projectId, missing)
    for (const [i, f] of facts) assessed.set(i, assessPriority(f))
  }
  const recCount = new Map(recurrences.map((r) => [r.issueId, r._count._all]))
  return rows.map((r) => {
    const mine = members.filter((m) => m.issueId === r.id)
    const areas = new Set<string>()
    for (const m of mine) {
      if (m.bug.feature?.name) areas.add(m.bug.feature.name)
      for (const c of m.bug.triageProfile?.components ?? []) areas.add(c)
    }
    const a = assessed.get(r.id)!
    const byAge = [...mine].sort((x, y) => x.bug.createdAt.getTime() - y.bug.createdAt.getTime())
    const types = new Map<BugType, number>()
    for (const m of mine) if (m.bug.type) types.set(m.bug.type, (types.get(m.bug.type) ?? 0) + 1)
    return {
      ...r,
      areas: [...areas],
      bugRefs: byAge.map((m) => m.bug.reference),
      category: [...types].sort((x, y) => y[1] - x[1])[0]?.[0] ?? null,
      reporterCount: new Set(mine.map((m) => m.bug.reportedById)).size,
      duplicateCount: Math.max(0, r.reportCount - 1),
      recurrenceCount: recCount.get(r.id) ?? 0,
      recommended: { ...a.recommended, confidence: a.confidence.value },
      fixRank: ranks?.get(r.id) ?? null,
    }
  })
}
