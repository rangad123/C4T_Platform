import {
  TriageRecommendationKind,
  TriageReviewState,
  type TriageIssueStatus,
  type TriagePriority,
} from '@prisma/client'
import { prisma } from '../../../lib/prisma.js'
import {
  recommendationValueSchemas,
  type CrossProjectSignal,
  type SeenElsewhere,
} from '../triage.types.js'
import { projectAccess, type ProjectAccess } from '../triage.service.js'
import { BARE_STATUS } from '../match/score.js'

/**
 * "Seen in other projects" (PHASE_4_DESIGN §1). Computed on read, nothing stored.
 *
 * Tier A, named: other issues of the SAME organisation that share an error signature, an endpoint, a top stack
 * frame or an accepted root-cause component, only in projects the caller can also triage.read. Reference, title,
 * status, project and which signal matched; never report text or evidence.
 *
 * Tier B, anonymised: platform staff only. Counts over OTHER organisations, keyed on the error signature, which is
 * compared here and never returned. Null unless >= 3 other organisations and >= 5 other issues share it; outcome
 * figures only when >= 5 of those were decided. Endpoints, frames and components are never compared across
 * organisations (they name a customer's app).
 */

type ElsewhereSignal = CrossProjectSignal

/** Owner decision 2026-11-29: the minimum group sizes for tier B. */
export const MIN_OTHER_ORGANISATIONS = 3
export const MIN_OTHER_ISSUES = 5
export const MIN_DECIDED = 5
const MAX_NAMED = 10
const DAY = 86_400_000

const LIVE_MEMBER = { bug: { deletedAt: null }, issue: { status: { not: 'MERGED' as const } } }
const norm = (s: string) => s.trim().toLowerCase()

/** The facts of one issue that may be compared: live members' profiles and its accepted root-cause component. */
async function factsOf(issueId: string) {
  const [members, accepted] = await Promise.all([
    prisma.triageIssueReport.findMany({
      where: { issueId, bug: { deletedAt: null } },
      select: {
        bug: {
          select: {
            triageProfile: { select: { errorSignature: true, endpoints: true, stackFrames: true } },
          },
        },
      },
    }),
    prisma.triageRecommendation.findMany({
      where: {
        issueId,
        kind: TriageRecommendationKind.ROOT_CAUSE,
        state: TriageReviewState.ACCEPTED,
      },
      select: { value: true },
    }),
  ])
  const profiles = members.map((m) => m.bug.triageProfile).filter((p) => p !== null)
  const uniq = (xs: (string | null | undefined)[]) => [
    ...new Set(xs.filter((x): x is string => !!x?.trim())),
  ]
  return {
    // A bare HTTP status ("http 500") is shared by unrelated bugs, so it links nothing.
    signatures: uniq(profiles.map((p) => p.errorSignature)).filter((s) => !BARE_STATUS.test(s)),
    endpoints: uniq(profiles.flatMap((p) => p.endpoints)),
    stackTops: uniq(profiles.map((p) => p.stackFrames[0])),
    components: uniq(
      accepted.map((r) => recommendationValueSchemas.ROOT_CAUSE.safeParse(r.value).data?.component),
    ).map(norm),
  }
}

type Facts = Awaited<ReturnType<typeof factsOf>>

async function sameOrganisation(
  access: ProjectAccess,
  issueId: string,
  f: Facts,
): Promise<SeenElsewhere['sameOrganisation']> {
  const projects = await prisma.project.findMany({
    where: { organisationId: access.organisationId, id: { not: access.projectId } },
    select: { id: true, title: true },
  })
  // Only projects the caller can triage.read too, by the same rule as the triage routes.
  const readable = new Map<string, string>()
  for (const p of projects) if (await projectAccess(access.user, p.id)) readable.set(p.id, p.title)
  if (!readable.size) return []
  const projectIds = [...readable.keys()]

  const signals = new Map<string, Set<ElsewhereSignal>>()
  const mark = (id: string, s: ElsewhereSignal) =>
    signals.set(id, (signals.get(id) ?? new Set()).add(s))

  const or = [
    ...(f.signatures.length ? [{ errorSignature: { in: f.signatures } }] : []),
    ...(f.endpoints.length ? [{ endpoints: { hasSome: f.endpoints } }] : []),
    ...(f.stackTops.length ? [{ stackFrames: { hasSome: f.stackTops } }] : []),
  ]
  if (or.length) {
    const rows = await prisma.triageIssueReport.findMany({
      where: {
        projectId: { in: projectIds },
        issueId: { not: issueId },
        ...LIVE_MEMBER,
        bug: { deletedAt: null, triageProfile: { is: { OR: or } } },
      },
      select: {
        issueId: true,
        bug: {
          select: {
            triageProfile: { select: { errorSignature: true, endpoints: true, stackFrames: true } },
          },
        },
      },
    })
    for (const r of rows) {
      const p = r.bug.triageProfile!
      if (p.errorSignature && f.signatures.includes(p.errorSignature))
        mark(r.issueId, 'errorSignature')
      if (p.endpoints.some((e) => f.endpoints.includes(e))) mark(r.issueId, 'endpoint')
      if (p.stackFrames[0] && f.stackTops.includes(p.stackFrames[0])) mark(r.issueId, 'stackTop')
    }
  }
  if (f.components.length) {
    const accepted = await prisma.triageRecommendation.findMany({
      where: {
        projectId: { in: projectIds },
        kind: TriageRecommendationKind.ROOT_CAUSE,
        state: TriageReviewState.ACCEPTED,
        issue: { status: { not: 'MERGED' }, reports: { some: { bug: { deletedAt: null } } } },
      },
      select: { issueId: true, value: true },
    })
    for (const r of accepted) {
      const c = recommendationValueSchemas.ROOT_CAUSE.safeParse(r.value).data?.component
      if (r.issueId && r.issueId !== issueId && c && f.components.includes(norm(c)))
        mark(r.issueId, 'component')
    }
  }
  if (!signals.size) return []

  const issues = await prisma.triageIssue.findMany({
    // projectId re-checked: a row is named only inside a readable project of this organisation.
    where: {
      id: { in: [...signals.keys()] },
      projectId: { in: projectIds },
      status: { not: 'MERGED' },
    },
    orderBy: [{ lastReportedAt: 'desc' }, { id: 'asc' }],
    take: MAX_NAMED,
    select: { id: true, reference: true, title: true, status: true, projectId: true },
  })
  const order: ElsewhereSignal[] = ['errorSignature', 'endpoint', 'stackTop', 'component']
  return issues.map((i) => ({
    issueId: i.id,
    reference: i.reference,
    title: i.title,
    status: i.status,
    projectId: i.projectId,
    projectTitle: readable.get(i.projectId)!,
    signals: order.filter((s) => signals.get(i.id)!.has(s)),
  }))
}

const PRIORITY_ORDER: TriagePriority[] = ['P0', 'P1', 'P2', 'P3']

/** Pure: the anonymised block from the other organisations' issues, or null under the group sizes. */
export function platformBlock(
  others: {
    issueId: string
    organisationId: string
    status: TriageIssueStatus
    priority: TriagePriority | null
    createdAt: Date
    firstFixedAt: Date | null
  }[],
): SeenElsewhere['platformWide'] {
  const orgs = new Set(others.map((o) => o.organisationId)).size
  if (orgs < MIN_OTHER_ORGANISATIONS || others.length < MIN_OTHER_ISSUES) return null
  const decided = others.filter((o) => o.status === 'NOT_A_BUG' || o.firstFixedAt)
  let outcomes: NonNullable<SeenElsewhere['platformWide']>['outcomes'] = null
  if (decided.length >= MIN_DECIDED) {
    const notABug = decided.filter((o) => o.status === 'NOT_A_BUG').length
    const days = decided
      .filter((o) => o.status !== 'NOT_A_BUG' && o.firstFixedAt)
      .map((o) => (o.firstFixedAt!.getTime() - o.createdAt.getTime()) / DAY)
      .sort((a, b) => a - b)
    const mid = days.length >> 1
    const median =
      days.length === 0 ? null : days.length % 2 ? days[mid]! : (days[mid - 1]! + days[mid]!) / 2
    const counts = new Map<TriagePriority, number>()
    for (const o of decided)
      if (o.priority) counts.set(o.priority, (counts.get(o.priority) ?? 0) + 1)
    const common = PRIORITY_ORDER.reduce<TriagePriority | null>(
      (best, p) => ((counts.get(p) ?? 0) > (best ? counts.get(best)! : 0) ? p : best),
      null,
    )
    outcomes = {
      decided: decided.length >= 10 ? '10+' : '5-9',
      notABugPercent: Math.round((notABug / decided.length) * 10) * 10,
      medianDaysToFix: median === null ? null : Math.round(median),
      commonPriority: common,
    }
  }
  return { organisations: orgs >= 10 ? '10+' : '3-9', outcomes }
}

async function platformWide(
  access: ProjectAccess,
  f: Facts,
): Promise<SeenElsewhere['platformWide']> {
  if (!access.platform || !f.signatures.length) return null
  // Signature only; compared here, never returned. The issue's own organisation is never counted.
  const rows = await prisma.triageIssueReport.findMany({
    where: {
      ...LIVE_MEMBER,
      bug: { deletedAt: null, triageProfile: { is: { errorSignature: { in: f.signatures } } } },
      project: { organisationId: { not: access.organisationId } },
    },
    distinct: ['issueId'],
    select: {
      issueId: true,
      issue: {
        select: {
          status: true,
          priority: true,
          createdAt: true,
          project: { select: { organisationId: true } },
        },
      },
    },
  })
  if (!rows.length) return null
  const fixed = await prisma.triageDecision.groupBy({
    by: ['issueId'],
    where: { issueId: { in: rows.map((o) => o.issueId) }, action: 'MARK_FIXED' },
    _min: { createdAt: true },
  })
  const firstFixed = new Map(fixed.map((d) => [d.issueId, d._min.createdAt]))
  return platformBlock(
    rows.map((o) => ({
      issueId: o.issueId,
      organisationId: o.issue.project.organisationId,
      status: o.issue.status,
      priority: o.issue.priority,
      createdAt: o.issue.createdAt,
      firstFixedAt: firstFixed.get(o.issueId) ?? null,
    })),
  )
}

/** The caller has already read the issue through `access` (its project, triage.read). */
export async function seenElsewhere(
  access: ProjectAccess,
  issueId: string,
): Promise<SeenElsewhere> {
  const f = await factsOf(issueId)
  const [named, anonymised] = await Promise.all([
    sameOrganisation(access, issueId, f),
    platformWide(access, f),
  ])
  return { sameOrganisation: named, platformWide: anonymised }
}
