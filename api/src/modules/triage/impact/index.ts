import {
  TriageMatchKind,
  TriageRecommendationKind,
  TriageReviewState,
  type Prisma,
} from '@prisma/client'
import { prisma } from '../../../lib/prisma.js'
import { NotFoundError } from '../../../lib/errors.js'
import { BARE_STATUS } from '../match/score.js'
import {
  recommendationValueSchemas,
  type EvidenceRef,
  type ImpactView,
  type SharedCauseEdge,
  type Sourced,
  type Tx,
} from '../triage.types.js'

/**
 * Impact of one issue, from this project's rows only (PHASE_2_DESIGN.md §1). Computed on read; nothing is
 * stored. Every item names the rows that support it; with no supporting row there is no item, never a guess.
 */

export const IMPACT_LIMITS = { testCases: 20, executions: 50 } as const

type TestCaseRelation = ImpactView['testCases'][number]['relation']

const key = (s: string) => s.trim().toLowerCase()

/** Adds `value` (with `source`) to a list of distinct values; the first basis seen names the item. */
function collect<T>(
  list: Map<string, Sourced<T>>,
  k: string,
  value: T,
  basis: string,
  source: EvidenceRef,
) {
  const at = list.get(k) ?? { value, basis, count: 0, sources: [] }
  at.sources.push(source)
  // Counts reports (or executions), not mentions: a feature also listed in the profile is one report.
  at.count = new Set(at.sources.map((s) => s.id)).size
  list.set(k, at)
}

/** The non-rejected IMPACT row the issue shows (the newest PROPOSED or ACCEPTED one), or null. */
async function impactRow(db: Tx, issueId: string, projectId: string) {
  const row = await db.triageRecommendation.findFirst({
    where: {
      issueId,
      projectId,
      kind: TriageRecommendationKind.IMPACT,
      state: { in: [TriageReviewState.PROPOSED, TriageReviewState.ACCEPTED] },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, value: true, evidence: true },
  })
  if (!row) return null
  const value = recommendationValueSchemas.IMPACT.safeParse(row.value)
  return value.success
    ? { ...row, value: value.data, evidence: row.evidence as EvidenceRef[] }
    : null
}

export async function loadImpact(issueId: string, db: Tx = prisma): Promise<ImpactView> {
  const issue = await db.triageIssue.findUnique({
    where: { id: issueId },
    select: { id: true, projectId: true },
  })
  if (!issue) throw new NotFoundError('Triage issue')
  const projectId = issue.projectId

  const members = await db.triageIssueReport.findMany({
    where: { issueId, projectId, bug: { projectId, deletedAt: null } },
    select: {
      bug: {
        select: {
          id: true,
          buildId: true,
          feature: { select: { name: true } },
          triageProfile: {
            select: {
              urls: true,
              endpoints: true,
              components: true,
              environment: true,
              testCaseId: true,
            },
          },
        },
      },
    },
  })
  const bugs = members.map((m) => m.bug)
  const bugIds = bugs.map((b) => b.id)

  // Functionality, pages and endpoints: what the reports themselves state.
  const functionality = new Map<string, Sourced<string>>()
  const pages = new Map<string, Sourced<string>>()
  const endpoints = new Map<string, Sourced<string>>()
  const reportedOn = new Map<
    string,
    Sourced<{ browser: string | null; os: string | null; device: string | null }>
  >()
  for (const b of bugs) {
    if (b.feature?.name.trim())
      collect(functionality, key(b.feature.name), b.feature.name, 'feature', {
        type: 'bug',
        id: b.id,
        field: 'featureName',
      })
    const p = b.triageProfile
    if (!p) continue
    const ref = (field: string): EvidenceRef => ({ type: 'profile', id: b.id, field })
    for (const c of new Set(p.components))
      collect(functionality, key(c), c, 'profile', ref('components'))
    for (const u of new Set(p.urls)) collect(pages, key(u), u, 'profile', ref('urls'))
    for (const e of new Set(p.endpoints)) collect(endpoints, key(e), e, 'profile', ref('endpoints'))
    const env = (p.environment ?? {}) as {
      browser?: string | null
      os?: string | null
      device?: string | null
    }
    const triple = { browser: env.browser ?? null, os: env.os ?? null, device: env.device ?? null }
    if (triple.browser || triple.os || triple.device)
      collect(
        reportedOn,
        `report:${JSON.stringify(triple).toLowerCase()}`,
        triple,
        'report',
        ref('environment'),
      )
  }

  const impact = await impactRow(db, issueId, projectId)
  if (impact) {
    for (const a of impact.value.areas)
      if (a.trim()) collect(functionality, `ai:${key(a)}`, a, 'ai', impact.evidence[0]!)
  }
  // Roles only from the AI, each with the quote it was kept for (checked when stored).
  const roles = new Map<string, Sourced<string>>()
  for (const r of impact?.value.roles ?? []) collect(roles, key(r.role), r.role, 'ai', r.evidence)

  // Test cases: linked executions and the profile first, then same build + feature, then same scenario.
  const liveCase = {
    deletedAt: null,
    build: { projectId, deletedAt: null },
  } satisfies Prisma.TestCaseWhereInput
  const caseSelect = {
    id: true,
    title: true,
    feature: true,
    scenarioId: true,
    scenario: { select: { title: true } },
  } as const
  const linkedReports = bugIds.length
    ? await db.testReport.findMany({
        where: { linkedBugId: { in: bugIds }, testCase: liveCase },
        select: { testCaseId: true },
      })
    : []
  const direct = new Map<string, TestCaseRelation>()
  for (const t of linkedReports) direct.set(t.testCaseId, 'linked')
  for (const b of bugs) {
    const id = b.triageProfile?.testCaseId
    if (id && !direct.has(id)) direct.set(id, 'profile')
  }
  const directCases = direct.size
    ? await db.testCase.findMany({
        where: { id: { in: [...direct.keys()] }, ...liveCase },
        select: caseSelect,
      })
    : []

  const featureOr = bugs
    .filter((b) => b.feature?.name.trim())
    .map((b) => ({ buildId: b.buildId, feature: key(b.feature!.name) }))
  const scenarioIds = [
    ...new Set(directCases.map((c) => c.scenarioId).filter((s): s is string => !!s)),
  ]
  const directIds = directCases.map((c) => c.id)
  const nearby = await db.testCase.findMany({
    where: {
      ...liveCase,
      id: { notIn: directIds },
      OR: [
        ...(scenarioIds.length ? [{ scenarioId: { in: scenarioIds } }] : []),
        ...(featureOr.length
          ? [{ buildId: { in: [...new Set(featureOr.map((f) => f.buildId))] } }]
          : []),
      ],
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { ...caseSelect, buildId: true },
  })
  const sameFeature = nearby.filter((c) =>
    featureOr.some(
      (f) => f.buildId === c.buildId && c.feature != null && key(c.feature) === f.feature,
    ),
  )
  const sameScenario = nearby.filter(
    (c) => c.scenarioId && scenarioIds.includes(c.scenarioId) && !sameFeature.includes(c),
  )
  const order: Record<TestCaseRelation, number> = {
    linked: 0,
    profile: 1,
    sameFeature: 2,
    sameScenario: 3,
  }
  const testCases = [
    ...directCases.map((c) => ({ c, relation: direct.get(c.id)! })),
    ...sameFeature.map((c) => ({ c, relation: 'sameFeature' as const })),
    ...sameScenario.map((c) => ({ c, relation: 'sameScenario' as const })),
  ]
    .sort((a, b) => order[a.relation] - order[b.relation])
    .slice(0, IMPACT_LIMITS.testCases)
    .map(({ c, relation }) => ({ id: c.id, title: c.title, feature: c.feature, relation }))

  // Workflows: the scenarios of the cases linked to a member, never from text.
  const workflows = new Map<string, Sourced<string>>()
  for (const c of directCases)
    if (c.scenario)
      collect(workflows, c.scenarioId!, c.scenario.title, 'testScenario', {
        type: 'testCase',
        id: c.id,
      })

  // Executions: those that produced a member report, plus the other runs of the directly linked cases.
  const executionRows =
    bugIds.length || directIds.length
      ? await db.testReport.findMany({
          where: {
            testCase: liveCase,
            OR: [
              ...(bugIds.length ? [{ linkedBugId: { in: bugIds } }] : []),
              ...(directIds.length ? [{ testCaseId: { in: directIds } }] : []),
            ],
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: IMPACT_LIMITS.executions,
          select: {
            id: true,
            testCaseId: true,
            result: true,
            browsers: true,
            devices: true,
            reviewStatus: true,
            createdAt: true,
            linkedBugId: true,
          },
        })
      : []
  const members_ = new Set(bugIds)
  const executions = executionRows.map(({ linkedBugId, ...t }) => ({
    ...t,
    linked: !!linkedBugId && members_.has(linkedBugId),
  }))
  // Execution environments are free text: shown as written, never parsed.
  for (const t of executionRows) {
    if (!t.linkedBugId || !members_.has(t.linkedBugId) || !(t.browsers || t.devices)) continue
    const v = { browser: t.browsers, os: null, device: t.devices }
    collect(reportedOn, `execution:${JSON.stringify(v).toLowerCase()}`, v, 'execution', {
      type: 'testReport',
      id: t.id,
    })
  }

  // Build targets no report mentions: still to be tried, never "unaffected".
  const builds = await db.build.findMany({
    where: { id: { in: [...new Set(bugs.map((b) => b.buildId))] }, projectId, deletedAt: null },
    select: { targetBrowsers: true, targetDevices: true, targetOperatingSystems: true },
  })
  const seen = [...reportedOn.values()]
    .flatMap((r) => [r.value.browser, r.value.os, r.value.device])
    .filter(Boolean)
  const mentioned = (target: string) =>
    seen.some((s) => key(s!).includes(key(target)) || key(target).includes(key(s!)))
  const targets = [
    ...new Set(
      builds.flatMap((b) => [...b.targetBrowsers, ...b.targetOperatingSystems, ...b.targetDevices]),
    ),
  ]
  const notYetReportedOn = targets.filter((t) => t.trim() && !mentioned(t))

  const edges = await loadSharedCauseEdges(projectId, [issueId])
  const others = await db.triageIssue.findMany({
    where: { id: { in: edges.map((e) => e.toIssueId) }, projectId },
    select: { id: true, reference: true, title: true, status: true },
  })
  const otherOf = new Map(others.map((o) => [o.id, o]))
  const sharedCause = edges
    .filter((e) => otherOf.has(e.toIssueId))
    .map((e) => ({ ...e, other: otherOf.get(e.toIssueId)! }))

  return {
    functionality: [...functionality.values()],
    pages: [...pages.values()],
    endpoints: [...endpoints.values()],
    workflows: [...workflows.values()],
    environments: { reportedOn: [...reportedOn.values()], notYetReportedOn },
    roles: [...roles.values()],
    testCases,
    executions,
    sharedCause,
  }
}

/**
 * Edges between issues of one project that may share a cause. Only these count: a non-rejected RELATED or
 * LIKELY_DUPLICATE match between reports of two issues, an equal error signature, an equal top stack frame,
 * or an equal human-accepted root-cause component. A title, feature or URL alone never makes an edge.
 * With `issueIds`, only edges touching those issues, oriented from them.
 */
export async function loadSharedCauseEdges(
  projectId: string,
  issueIds?: string[],
): Promise<SharedCauseEdge[]> {
  const db = prisma
  if (issueIds && !issueIds.length) return []
  // shortcut: reads every live membership + profile of the project; batch by signature if projects reach ~50k triaged reports.
  const memberships = await db.triageIssueReport.findMany({
    where: {
      projectId,
      bug: { projectId, deletedAt: null },
      issue: { projectId, status: { not: 'MERGED' } },
    },
    select: {
      issueId: true,
      bugId: true,
      bug: {
        select: {
          reference: true,
          triageProfile: { select: { errorSignature: true, stackFrames: true } },
        },
      },
    },
  })
  const issueOf = new Map(memberships.map((m) => [m.bugId, m.issueId]))
  const wanted = issueIds ? new Set(issueIds) : null

  const edges = new Map<string, SharedCauseEdge>()
  const add = (a: string, b: string, e: Omit<SharedCauseEdge, 'fromIssueId' | 'toIssueId'>) => {
    if (a === b) return
    if (wanted && !wanted.has(a) && !wanted.has(b)) return
    // From a wanted issue when one side is; otherwise a stable order.
    let [from, to] = a < b ? [a, b] : [b, a]
    if (wanted && !wanted.has(from)) [from, to] = [to, from]
    const k = `${from}|${to}|${e.reason}`
    if (!edges.has(k)) edges.set(k, { fromIssueId: from, toIssueId: to, ...e })
  }

  const matches = await db.triageMatch.findMany({
    where: {
      projectId,
      kind: { in: [TriageMatchKind.RELATED, TriageMatchKind.LIKELY_DUPLICATE] },
      state: { not: TriageReviewState.REJECTED },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, bugId: true, candidateBugId: true, kind: true, explanation: true },
  })
  for (const m of matches) {
    const a = issueOf.get(m.bugId)
    const b = issueOf.get(m.candidateBugId)
    if (!a || !b) continue
    const likelySame = m.kind === TriageMatchKind.LIKELY_DUPLICATE
    add(a, b, { reason: 'match', detail: m.explanation, matchId: m.id, likelySame })
  }

  /** Issues grouped by an equal (trimmed, lower-case) value; each pair of different issues is an edge. */
  const pairUp = (
    values: { issueId: string; value: string | null | undefined }[],
    reason: SharedCauseEdge['reason'],
  ) => {
    const groups = new Map<string, { shown: string; issues: Set<string> }>()
    for (const v of values) {
      if (!v.value?.trim()) continue
      const g = groups.get(key(v.value)) ?? { shown: v.value, issues: new Set<string>() }
      g.issues.add(v.issueId)
      groups.set(key(v.value), g)
    }
    for (const g of groups.values()) {
      const list = [...g.issues]
      for (let i = 0; i < list.length; i++)
        for (let j = i + 1; j < list.length; j++)
          add(list[i]!, list[j]!, { reason, detail: g.shown, likelySame: false })
    }
  }
  // A bare HTTP status ("http 500") is shared by unrelated bugs, so it is no shared cause.
  pairUp(
    memberships
      .map((m) => ({ issueId: m.issueId, value: m.bug.triageProfile?.errorSignature }))
      .filter((v) => !BARE_STATUS.test(v.value ?? '')),
    'errorSignature',
  )
  pairUp(
    memberships.map((m) => ({ issueId: m.issueId, value: m.bug.triageProfile?.stackFrames[0] })),
    'stackTop',
  )

  const accepted = await db.triageRecommendation.findMany({
    where: {
      projectId,
      kind: TriageRecommendationKind.ROOT_CAUSE,
      state: TriageReviewState.ACCEPTED,
      issue: { projectId, status: { not: 'MERGED' } },
    },
    select: { issueId: true, value: true },
  })
  pairUp(
    accepted.map((r) => ({
      issueId: r.issueId!,
      value: recommendationValueSchemas.ROOT_CAUSE.safeParse(r.value).data?.component,
    })),
    'acceptedComponent',
  )

  return [...edges.values()]
}
