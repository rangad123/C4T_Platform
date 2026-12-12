import { TriageRecommendationKind, TriageReviewState, TriageSource } from '@prisma/client'
import type { BugSeverity, BugType, TriagePriority } from '@prisma/client'
import { prisma } from '../../../lib/prisma.js'
import { historySignals } from '../history/index.js'
import { loadSharedCauseEdges } from '../impact/index.js'
import { IMPACT_FLAGS, OPEN_STATUSES } from '../triage.types.js'
import type {
  EvidenceRef,
  FixOrderInput,
  ImpactFlag,
  IssueAssessments,
  MissingInfoCode,
  PriorityAssessment,
  PriorityFacts,
} from '../triage.types.js'
import { AI_CRITICAL_CONFIDENCE, assessPriority, withHistory } from './model.js'
import type { AiState } from './model.js'
import { fixOrder, groupByRootCause } from './order.js'

/** Ids per batch of grouped queries. */
export const FACTS_BATCH = 100

const LIVE_STATES = [TriageReviewState.PROPOSED, TriageReviewState.ACCEPTED]

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v : null
}

/**
 * The facts for each issue of one project, read in grouped queries of at most FACTS_BATCH ids.
 * Ids from another project are left out. Live rows only; rejected and superseded AI rows are never used.
 */
export async function loadPriorityFacts(
  projectId: string,
  issueIds: string[],
): Promise<Map<string, PriorityFacts>> {
  const out = new Map<string, PriorityFacts>()
  const ids = [...new Set(issueIds)]
  for (let i = 0; i < ids.length; i += FACTS_BATCH) {
    const batch = ids.slice(i, i + FACTS_BATCH)
    const [issues, members, recurrences, recs, confirms, history] = await Promise.all([
      prisma.triageIssue.findMany({
        where: { projectId, id: { in: batch } },
        select: { id: true, severity: true, priority: true, status: true },
      }),
      prisma.triageIssueReport.findMany({
        where: { projectId, issueId: { in: batch }, bug: { deletedAt: null, projectId } },
        select: {
          issueId: true,
          bug: {
            select: {
              id: true,
              severity: true,
              type: true,
              reproducibility: true,
              occurrence: true,
              outOf: true,
              reportedById: true,
              browser: true,
              osName: true,
              deviceModel: true,
              videoUrl: true,
              _count: { select: { attachments: true } },
              triageProfile: { select: { environment: true, missingInfo: true } },
            },
          },
        },
      }),
      prisma.triageRecurrence.groupBy({
        by: ['issueId'],
        where: { projectId, issueId: { in: batch }, bug: { deletedAt: null } },
        _count: { _all: true },
      }),
      prisma.triageRecommendation.findMany({
        where: {
          projectId,
          issueId: { in: batch },
          state: { in: LIVE_STATES },
          source: TriageSource.AI,
        },
        select: {
          id: true,
          issueId: true,
          kind: true,
          value: true,
          evidence: true,
          confidence: true,
          state: true,
          createdAt: true,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
      prisma.triageDecision.findMany({
        where: { projectId, issueId: { in: batch }, action: 'CONFIRM' },
        select: { issueId: true },
        distinct: ['issueId'],
      }),
      historySignals(projectId, batch),
    ])

    const bugIds = members.map((m) => m.bug.id)
    const executions = bugIds.length
      ? await prisma.testReport.findMany({
          where: {
            linkedBugId: { in: bugIds },
            testCase: { deletedAt: null },
            build: { deletedAt: null, projectId },
          },
          select: { id: true, result: true, linkedBugId: true },
        })
      : []

    const issueOfBug = new Map(members.map((m) => [m.bug.id, m.issueId]))
    const confirmed = new Set(confirms.map((c) => c.issueId))
    for (const issue of issues) {
      out.set(issue.id, {
        issueId: issue.id,
        members: [],
        executions: { fail: 0, blocked: 0, refs: [] },
        recurrenceCount: 0,
        aiFlags: [],
        aiSeverity: null,
        aiPriority: null,
        aiCategory: null,
        aiConfidences: [],
        human: {
          severity: issue.severity,
          priority: issue.priority,
          status: issue.status,
          confirmed: confirmed.has(issue.id),
        },
      })
    }
    for (const m of members) {
      const f = out.get(m.issueId)
      if (!f) continue
      const b = m.bug
      const env = (b.triageProfile?.environment ?? {}) as Record<string, unknown>
      f.members.push({
        bugId: b.id,
        severity: b.severity,
        type: b.type,
        reproducibility: b.reproducibility,
        occurrence: b.occurrence,
        outOf: b.outOf,
        reportedById: b.reportedById,
        environment: {
          browser: str(env.browser) ?? str(b.browser),
          os: str(env.os) ?? str(b.osName),
          device: str(env.device) ?? str(b.deviceModel),
        },
        missingInfo: (b.triageProfile?.missingInfo ?? []) as MissingInfoCode[],
        hasAttachment: b._count.attachments > 0,
        hasVideo: !!str(b.videoUrl),
      })
    }
    for (const e of executions) {
      const f = out.get(issueOfBug.get(e.linkedBugId!) ?? '')
      if (!f || (e.result !== 'FAIL' && e.result !== 'BLOCKED')) continue
      if (e.result === 'FAIL') f.executions.fail += 1
      else f.executions.blocked += 1
      f.executions.refs.push({ type: 'testReport', id: e.id, field: e.result })
    }
    for (const r of recurrences) {
      const f = out.get(r.issueId)
      if (f) f.recurrenceCount += r._count._all
    }
    const seen = new Set<string>()
    for (const r of recs) {
      const f = out.get(r.issueId ?? '')
      if (!f) continue
      f.aiConfidences.push(r.confidence)
      const key = `${r.issueId}:${r.kind}`
      if (seen.has(key)) continue // newest first: the first one per kind is the latest
      seen.add(key)
      const state = r.state as AiState
      const value = (r.value ?? {}) as Record<string, unknown>
      if (r.kind === TriageRecommendationKind.SEVERITY && typeof value.severity === 'string') {
        f.aiSeverity = {
          severity: value.severity as BugSeverity,
          confidence: r.confidence,
          state,
          recommendationId: r.id,
        }
      } else if (
        r.kind === TriageRecommendationKind.PRIORITY &&
        typeof value.priority === 'string'
      ) {
        f.aiPriority = {
          priority: value.priority as TriagePriority,
          confidence: r.confidence,
          state,
        }
      } else if (
        r.kind === TriageRecommendationKind.CLASSIFICATION &&
        typeof value.category === 'string'
      ) {
        f.aiCategory = {
          category: value.category as BugType | 'OTHER',
          confidence: r.confidence,
          state,
        }
      } else if (
        r.kind === TriageRecommendationKind.IMPACT &&
        Array.isArray(value.flags) &&
        // A flag makes the issue Critical: only a sure AI's, or one a person accepted.
        (state === 'ACCEPTED' || r.confidence >= AI_CRITICAL_CONFIDENCE)
      ) {
        for (const item of value.flags as { flag?: unknown; evidence?: unknown }[]) {
          if (!(IMPACT_FLAGS as readonly unknown[]).includes(item?.flag)) continue
          if (f.aiFlags.some((x) => x.flag === item.flag)) continue
          const quoted = item.evidence as EvidenceRef | undefined
          // A quote from a report that has left the issue (separated or deleted) no longer speaks for it.
          if (
            (quoted?.type === 'bug' || quoted?.type === 'profile') &&
            issueOfBug.get(quoted.id) !== r.issueId
          )
            continue
          f.aiFlags.push({
            flag: item.flag as ImpactFlag,
            state,
            recommendationId: r.id,
            evidence: item.evidence ? [item.evidence as EvidenceRef] : [],
          })
        }
      }
    }
    for (const [id, f] of out) if (batch.includes(id)) out.set(id, withHistory(f, history.get(id)))
  }
  return out
}

/**
 * Assessments, fix order and root-cause groups for one project. No ids = every open issue.
 * Computed when read; nothing is written.
 */
export async function assessIssues(
  projectId: string,
  issueIds?: string[],
): Promise<IssueAssessments> {
  const rows = await prisma.triageIssue.findMany({
    where: {
      projectId,
      ...(issueIds ? { id: { in: issueIds } } : { status: { in: [...OPEN_STATUSES] } }),
    },
    select: { id: true, status: true, firstReportedAt: true },
  })
  const facts = await loadPriorityFacts(
    projectId,
    rows.map((r) => r.id),
  )
  const assessments = new Map<string, PriorityAssessment>()
  for (const [id, f] of facts) assessments.set(id, assessPriority(f))
  const open = rows.filter(
    (r) => assessments.has(r.id) && (OPEN_STATUSES as readonly string[]).includes(r.status),
  )
  const edges = open.length
    ? await loadSharedCauseEdges(
        projectId,
        open.map((r) => r.id),
      )
    : []
  const groups = groupByRootCause(
    edges,
    open.map((r) => ({
      id: r.id,
      status: r.status,
      priority: assessments.get(r.id)!.effective.priority,
    })),
  )
  const groupOf = new Map(groups.flatMap((g) => g.issueIds.map((id) => [id, g] as const)))
  const rowsForOrder: FixOrderInput[] = open.map((r) => ({
    issueId: r.id,
    status: r.status,
    firstReportedAt: r.firstReportedAt,
    assessment: assessments.get(r.id)!,
    groupKey: groupOf.get(r.id)?.groupKey ?? null,
    groupSize: groupOf.get(r.id)?.issueIds.length ?? 1,
  }))
  return { assessments, fixOrder: fixOrder(rowsForOrder), groups }
}
