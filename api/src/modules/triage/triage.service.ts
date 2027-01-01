import { Prisma, Role, UserStatus } from '@prisma/client'
import { prisma } from '../../lib/prisma.js'
import { nextReference } from '../../lib/reference.js'
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../lib/errors.js'
import { buildMeta, toSkipTake, type PageMeta } from '../../lib/pagination.js'
import { can, type Action } from '../../lib/access/policy.js'
import { projectRelations, type Relation, type RelationSet } from '../../lib/access/relations.js'
import { triageScope } from '../../lib/access/scopes.js'
import * as bugs from '../bugs/bugs.service.js'
import { refreshTesterAggregates } from '../testers/testers.service.js'
import {
  ISSUE_TRANSITIONS,
  type BugTriageView,
  type DecisionInput,
  type EvidenceRef,
  type ExternalIssueView,
  type IssueDetail,
  type IssueDetailCore,
  type IssueListRow,
  type IssueReportView,
  type IssueRow,
  type MatchSignal,
  type MatchView,
  type PersonRef,
  type PriorityAssessment,
  type PropagationResult,
  type TriageAssignee,
  type RecommendationView,
  type RunView,
  type TriageDecisionCreate,
  type TriageInsights,
  type TriageReport,
  type TriageIssueStatus,
  type TriageRecurrenceKind,
  type TriageSource,
  type Tx,
  OPEN_STATUSES,
  FIXED_SIDE,
} from './triage.types.js'
import type { ListIssuesQuery } from './triage.schema.js'
import { assessIssues } from './priority/index.js'
import { projectHistory } from './history/index.js'
import { retestSetFor, askRetesters } from './regression/index.js'
import { buildReport } from './report/index.js'
import { notifyTriage, type TriageEvent } from './notify/index.js'
// OPEN_STATUSES comes from triage.types (a leaf): read-model → crossproject → this file is an import cycle, and
// a re-export through read-model is still undefined when this module's top level runs `[...OPEN_STATUSES]`.
import {
  listRowExtras,
  phase2Blocks,
  recommendedSnapshot,
  withoutTestCaseRefs,
} from './recommend/read-model.js'

/**
 * Triage data core (BT1).
 *
 * - A Bug is never rewritten here. Bug moves go through bugs.service (its
 *   matrix, history and notifications), either here for LINK_REPORT
 *   markDuplicate or via the lifecycle hook for status propagation.
 * - Every read is project-scoped; testers and USERs get 404 from every route.
 * - Membership writes run under the project's advisory lock; a report is in at
 *   most one issue (TriageIssueReport.bugId is unique).
 * - Every human decision is a TriageDecision row; AI output is only ever a
 *   PROPOSED recommendation or match until a person accepts it.
 */

// ─── Lifecycle hooks (BT5 plugs in; defaults keep BT1 usable alone) ──────────

export interface TriageHooks {
  /** Runs inside the decision's transaction when the issue status moved. */
  onIssueStatusChanged(
    tx: Tx,
    issueId: string,
    from: TriageIssueStatus,
    to: TriageIssueStatus,
    actor: Express.AuthenticatedUser | null,
    note?: string,
  ): Promise<PropagationResult>
  /** Creates the QUEUED run and starts it detached. */
  scheduleRun(
    kind: 'INGEST' | 'ANALYSE',
    t: {
      projectId: string
      bugId?: string
      issueId?: string
      requestedById?: string
      payerId?: string
    },
  ): Promise<RunView>
}

const defaultHooks: TriageHooks = {
  onIssueStatusChanged() {
    return Promise.resolve({ moved: [], skipped: [] })
  },
  async scheduleRun(kind, t) {
    return prisma.triageRun.create({
      data: {
        kind,
        projectId: t.projectId,
        bugId: t.bugId ?? null,
        issueId: t.issueId ?? null,
        requestedById: t.requestedById ?? null,
        payerId: t.payerId ?? null,
      },
      select: RUN_SELECT,
    })
  },
}

let hooks: TriageHooks = defaultHooks

/** BT5's lifecycle module registers its real implementations here. */
export function setTriageHooks(next: Partial<TriageHooks> | null): void {
  hooks = next ? { ...defaultHooks, ...next } : defaultHooks
}

// ─── Access ──────────────────────────────────────────────────────────────────

const RUN_SELECT = {
  id: true,
  projectId: true,
  kind: true,
  bugId: true,
  issueId: true,
  requestedById: true,
  payerId: true,
  status: true,
  message: true,
  model: true,
  promptVersion: true,
  startedAt: true,
  finishedAt: true,
  createdAt: true,
} satisfies Prisma.TriageRunSelect

export interface ProjectAccess {
  user: Express.AuthenticatedUser
  projectId: string
  organisationId: string
  relations: RelationSet
  manage: boolean
  /** Admin, sub-admin (with bug.triage) or the project's manager. */
  platform: boolean
}

const CUSTOMER_SIDE: Relation[] = ['project:customer', 'org:member', 'org:owner', 'bug:customer']

/**
 * Same answer as `triageScope`: testers and USERs never; otherwise the policy
 * on the project's relations. Unreadable = null, so callers 404.
 */
export async function projectAccess(
  user: Express.AuthenticatedUser,
  projectId: string,
): Promise<ProjectAccess | null> {
  if (user.role === Role.TESTER || user.role === Role.USER) return null
  const resolved = await projectRelations(user, projectId)
  if (!resolved) return null
  const { relations, project } = resolved
  if (!can(user, 'triage.read', relations)) return null
  const platformOnly = new Set([...relations].filter((r) => !CUSTOMER_SIDE.includes(r)))
  const manage = can(user, 'triage.manage', relations)
  return {
    user,
    projectId,
    organisationId: project.organisationId,
    relations,
    manage,
    platform: manage && can(user, 'triage.manage', platformOnly),
  }
}

/** The issue's project access for this caller: 404 unreadable, 403 when `need` is triage.manage and they only read. */
export async function issueAccessFor(
  user: Express.AuthenticatedUser,
  issueId: string,
  need: Action,
): Promise<ProjectAccess> {
  const issue = await prisma.triageIssue.findUnique({
    where: { id: issueId },
    select: { id: true, projectId: true },
  })
  if (!issue) throw new NotFoundError('Triage issue')
  const access = await projectAccess(user, issue.projectId)
  if (!access) throw new NotFoundError('Triage issue')
  if (need === 'triage.manage' && !access.manage) {
    throw new ForbiddenError('You can read this issue but not make triage decisions on it.')
  }
  return access
}

/**
 * Owner decision 2026-11-28: customers read triage and make only the status
 * decisions their bug matrix already allows. Everything else that changes an
 * issue (its text, membership, assignee, matches, recommendations, asking
 * reporters) is the platform side's: admin, sub-admin with bug.triage, PM.
 */
const CUSTOMER_DECISIONS: ReadonlySet<DecisionInput['action']> = new Set([
  'CONFIRM',
  'NOT_A_BUG',
  'MARK_FIXED',
  'SEND_RETEST',
  'REOPEN',
])

const PLATFORM_ONLY_WHAT: Partial<Record<DecisionInput['action'], string>> = {
  EDIT: 'edit an issue',
  LINK_REPORT: 'link a report to an issue',
  SEPARATE_REPORT: 'separate a report from an issue',
  MERGE_ISSUE: 'merge issues',
  ASSIGN: 'assign an issue',
  REQUEST_INFO: 'ask reporters for more information',
  ACCEPT_MATCH: 'accept a suggested match',
  REJECT_MATCH: 'reject a suggested match',
  ACCEPT_RECOMMENDATION: 'accept a recommendation',
  REJECT_RECOMMENDATION: 'reject a recommendation',
  SET_SEVERITY: 'set severity',
  SET_PRIORITY: 'set priority',
  VERIFY: 'verify an issue',
}

export function requirePlatform(access: ProjectAccess, what: string): void {
  if (!access.platform) {
    throw new ForbiddenError(`Only an administrator or the project manager can ${what}.`)
  }
}

// ─── Mapping ─────────────────────────────────────────────────────────────────

const LIVE = { bug: { deletedAt: null } } satisfies Prisma.TriageIssueReportWhereInput

const PERSON = { select: { id: true, firstName: true, lastName: true, email: true } } as const

function person(
  u: { id: string; firstName: string | null; lastName: string | null; email: string } | null,
): PersonRef | null {
  if (!u) return null
  const name = [u.firstName, u.lastName].filter(Boolean).join(' ').trim()
  // Never the email for a name: customers must not get testers' addresses.
  return { id: u.id, name: name || 'Unnamed user' }
}

const ISSUE_ROW_SELECT = {
  id: true,
  reference: true,
  projectId: true,
  title: true,
  status: true,
  severity: true,
  priority: true,
  firstReportedAt: true,
  lastReportedAt: true,
  createdAt: true,
  updatedAt: true,
  assignee: PERSON,
  _count: { select: { reports: { where: LIVE } } },
} satisfies Prisma.TriageIssueSelect

type IssueRowRecord = Prisma.TriageIssueGetPayload<{ select: typeof ISSUE_ROW_SELECT }>

function toRow(r: IssueRowRecord): IssueRow {
  const { _count, assignee, ...rest } = r
  return { ...rest, assignee: person(assignee), reportCount: _count.reports }
}

function toRecommendation(r: Prisma.TriageRecommendationGetPayload<object>): RecommendationView {
  return {
    id: r.id,
    kind: r.kind,
    value: r.value,
    rationale: r.rationale,
    evidence: r.evidence as EvidenceRef[],
    confidence: r.confidence,
    source: r.source,
    model: r.model,
    promptVersion: r.promptVersion,
    state: r.state,
    runId: r.runId,
    bugId: r.bugId,
    decidedById: r.decidedById,
    decidedAt: r.decidedAt,
    createdAt: r.createdAt,
  }
}

const MATCH_INCLUDE = {
  bug: { select: { reference: true } },
  candidateBug: { select: { reference: true } },
} satisfies Prisma.TriageMatchInclude

function toMatch(m: Prisma.TriageMatchGetPayload<{ include: typeof MATCH_INCLUDE }>): MatchView {
  return {
    id: m.id,
    bugId: m.bugId,
    candidateBugId: m.candidateBugId,
    bugReference: m.bug.reference,
    candidateReference: m.candidateBug.reference,
    kind: m.kind,
    method: m.method,
    confidence: m.confidence,
    signals: m.signals as MatchSignal[],
    explanation: m.explanation,
    state: m.state,
    decidedById: m.decidedById,
    decidedAt: m.decidedAt,
    createdAt: m.createdAt,
  }
}

type ProfileRecord = Prisma.TriageReportProfileGetPayload<object>

function toProfile(p: ProfileRecord | null): IssueReportView['profile'] {
  if (!p) return null
  return {
    bugId: p.bugId,
    projectId: p.projectId,
    version: p.version,
    contentHash: p.contentHash,
    errorSignature: p.errorSignature,
    urls: p.urls,
    endpoints: p.endpoints,
    stackFrames: p.stackFrames,
    components: p.components,
    environment: p.environment as NonNullable<IssueReportView['profile']>['environment'],
    evidence: p.evidence as NonNullable<IssueReportView['profile']>['evidence'],
    missingInfo: p.missingInfo as NonNullable<IssueReportView['profile']>['missingInfo'],
    testCaseId: p.testCaseId,
    testReportId: p.testReportId,
  }
}

/** Matches touching any of these (live, same-project) reports. */
async function matchesFor(db: Tx | typeof prisma, projectId: string, bugIds: string[]) {
  if (bugIds.length === 0) return []
  const rows = await db.triageMatch.findMany({
    where: {
      projectId,
      OR: [{ bugId: { in: bugIds } }, { candidateBugId: { in: bugIds } }],
      bug: { deletedAt: null },
      candidateBug: { deletedAt: null },
    },
    orderBy: [{ confidence: 'desc' }, { createdAt: 'desc' }],
    include: MATCH_INCLUDE,
  })
  return rows.map(toMatch)
}

// ─── System-side helpers (no user; caller holds the project lock) ────────────

/** $transaction + pg_advisory_xact_lock(hashtext('triage:'+projectId)). */
export async function withProjectLock<T>(
  projectId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`triage:${projectId}`}))`
      return fn(tx)
    },
    { timeout: 30_000, maxWait: 30_000 },
  )
}

export async function recordSystemDecision(
  tx: Tx,
  input: Omit<TriageDecisionCreate, 'source' | 'actorId'>,
): Promise<void> {
  await tx.triageDecision.create({ data: { ...input, source: 'SYSTEM', actorId: null } })
}

/**
 * A fixed issue came back without a person deciding it (a report reopened, or an exact duplicate arrived):
 * the issue reopens, the recurrence is kept (once per issue, report and kind) and a SYSTEM REOPEN is recorded.
 */
export async function reopenAfterFix(
  tx: Tx,
  issue: { id: string; projectId: string; status: TriageIssueStatus },
  cause: { bugId: string; kind: TriageRecurrenceKind; note: string },
): Promise<void> {
  await tx.triageIssue.update({ where: { id: issue.id }, data: { status: 'REOPENED' } })
  await tx.triageRecurrence.createMany({
    data: [
      {
        projectId: issue.projectId,
        issueId: issue.id,
        bugId: cause.bugId,
        kind: cause.kind,
        previousStatus: issue.status,
      },
    ],
    skipDuplicates: true,
  })
  await recordSystemDecision(tx, {
    projectId: issue.projectId,
    issueId: issue.id,
    action: 'REOPEN',
    bugId: cause.bugId,
    fromValue: { status: issue.status },
    toValue: { status: 'REOPENED' },
    note: cause.note,
  })
}

/** first/lastReportedAt from the live members; unchanged when none are left. */
async function refreshDates(tx: Tx, issueId: string): Promise<number> {
  const agg = await tx.bug.aggregate({
    where: { triageMembership: { issueId }, deletedAt: null },
    _min: { createdAt: true },
    _max: { createdAt: true },
    _count: { _all: true },
  })
  if (agg._min.createdAt && agg._max.createdAt) {
    await tx.triageIssue.update({
      where: { id: issueId },
      data: { firstReportedAt: agg._min.createdAt, lastReportedAt: agg._max.createdAt },
    })
  }
  return agg._count._all
}

/**
 * A report left issue `fromId` for `intoId`. An issue with no reports left
 * would be an empty row in the list, so it is closed as MERGED into where its
 * last report went (visible in both issues' history).
 */
async function settleSource(tx: Tx, fromId: string, intoId: string, bugId: string): Promise<void> {
  const left = await tx.triageIssueReport.count({ where: { issueId: fromId } })
  if (left > 0) {
    await refreshDates(tx, fromId)
    return
  }
  const from = await tx.triageIssue.findUniqueOrThrow({
    where: { id: fromId },
    select: { status: true, projectId: true },
  })
  await tx.triageIssue.update({
    where: { id: fromId },
    data: { status: 'MERGED', mergedIntoId: intoId },
  })
  await recordSystemDecision(tx, {
    projectId: from.projectId,
    issueId: fromId,
    action: 'MERGE_ISSUE',
    bugId,
    fromValue: { status: from.status },
    toValue: { status: 'MERGED', mergedIntoId: intoId },
    note: 'Its last report moved to another issue.',
  })
}

async function loadBugForTriage(tx: Tx, bugId: string) {
  const bug = await tx.bug.findUnique({
    where: { id: bugId },
    select: { id: true, projectId: true, title: true, createdAt: true, deletedAt: true },
  })
  if (!bug || bug.deletedAt) throw new NotFoundError('Bug')
  return bug
}

/**
 * New issue for one report (moving it out of any issue it was in). Records
 * CREATE_ISSUE itself.
 */
export async function createIssueForReport(
  tx: Tx,
  bugId: string,
  by: { source: TriageSource; actorId?: string; note?: string },
): Promise<{ issueId: string }> {
  const bug = await loadBugForTriage(tx, bugId)
  const issue = await tx.triageIssue.create({
    data: {
      reference: await nextReference('triage'),
      projectId: bug.projectId,
      title: bug.title,
      createdById: by.source === 'HUMAN' ? (by.actorId ?? null) : null,
      firstReportedAt: bug.createdAt,
      lastReportedAt: bug.createdAt,
    },
    select: { id: true },
  })
  const existing = await tx.triageIssueReport.findUnique({
    where: { bugId },
    select: { issueId: true },
  })
  const membership = {
    issueId: issue.id,
    projectId: bug.projectId,
    source: by.source,
    matchId: null,
    addedById: by.source === 'HUMAN' ? (by.actorId ?? null) : null,
  }
  if (existing) {
    await tx.triageIssueReport.update({ where: { bugId }, data: membership })
  } else {
    await tx.triageIssueReport.create({ data: { ...membership, bugId } })
  }
  await tx.triageDecision.create({
    data: {
      projectId: bug.projectId,
      issueId: issue.id,
      action: 'CREATE_ISSUE',
      source: by.source,
      actorId: by.source === 'HUMAN' ? (by.actorId ?? null) : null,
      bugId,
      fromValue: existing ? { issueId: existing.issueId } : Prisma.JsonNull,
      note: by.note ?? null,
    },
  })
  if (existing) await settleSource(tx, existing.issueId, issue.id, bugId)
  return { issueId: issue.id }
}

/**
 * Put a report into an issue (moving it if it was elsewhere). Same project
 * only; 409 when it is already in that issue. Records LINK_REPORT itself.
 */
export async function attachReport(
  tx: Tx,
  bugId: string,
  issueId: string,
  by: { source: TriageSource; actorId?: string; matchId?: string; note?: string },
): Promise<void> {
  const bug = await loadBugForTriage(tx, bugId)
  const issue = await tx.triageIssue.findUnique({
    where: { id: issueId },
    select: { id: true, projectId: true, status: true },
  })
  if (!issue) throw new NotFoundError('Triage issue')
  if (issue.projectId !== bug.projectId) {
    throw new ConflictError('A report can only join an issue on its own project.')
  }
  if (issue.status === 'MERGED') {
    throw new ConflictError('This issue was merged into another one; add the report there instead.')
  }
  const existing = await tx.triageIssueReport.findUnique({
    where: { bugId },
    select: { issueId: true },
  })
  if (existing?.issueId === issueId)
    throw new ConflictError('That report is already in this issue.')

  const actorId = by.source === 'HUMAN' ? (by.actorId ?? null) : null
  const membership = {
    issueId,
    projectId: bug.projectId,
    source: by.source,
    matchId: by.matchId ?? null,
    addedById: actorId,
  }
  if (existing) {
    await tx.triageIssueReport.update({ where: { bugId }, data: membership })
  } else {
    await tx.triageIssueReport.create({ data: { ...membership, bugId } })
  }
  await tx.triageDecision.create({
    data: {
      projectId: bug.projectId,
      issueId,
      action: 'LINK_REPORT',
      source: by.source,
      actorId,
      bugId,
      matchId: by.matchId ?? null,
      fromValue: existing ? { issueId: existing.issueId } : Prisma.JsonNull,
      note: by.note ?? null,
    },
  })
  await refreshDates(tx, issueId)
  if (existing) await settleSource(tx, existing.issueId, issueId, bugId)
}

// ─── Reads ───────────────────────────────────────────────────────────────────

export async function listIssues(
  user: Express.AuthenticatedUser,
  q: ListIssuesQuery,
): Promise<{ items: IssueListRow[]; meta: PageMeta }> {
  if (!(await projectAccess(user, q.projectId))) throw new NotFoundError('Project')

  // severity/priority/category filter the EFFECTIVE value (human, else engine), so they are applied after assessing, not here.
  const where: Prisma.TriageIssueWhereInput = {
    AND: [
      { projectId: q.projectId, project: triageScope(user) },
      { reports: { some: LIVE } },
      q.status ? { status: { in: q.status } } : {},
      // The testers' bug references, never the issue's own.
      q.q
        ? {
            OR: [
              { title: { contains: q.q, mode: 'insensitive' } },
              {
                reports: {
                  some: {
                    bug: { deletedAt: null, reference: { contains: q.q, mode: 'insensitive' } },
                  },
                },
              },
            ],
          }
        : {},
    ],
  }
  const effectiveMatch = (a: PriorityAssessment | undefined) =>
    !!a &&
    (!q.severity || a.effective.severity === q.severity) &&
    (!q.priority || q.priority.includes(a.effective.priority)) &&
    (!q.category || a.category === q.category)
  const { skip, take } = toSkipTake(q)

  /** One page of ids (already filtered and ordered) into list rows. */
  async function pageRows(
    ids: string[],
    ranks: Map<string, number> | null,
    assessments?: Map<string, PriorityAssessment>,
  ) {
    const rows = await prisma.triageIssue.findMany({
      where: { id: { in: ids } },
      select: ISSUE_ROW_SELECT,
    })
    const byId = new Map(rows.map((r) => [r.id, toRow(r)]))
    return listRowExtras(
      q.projectId,
      ids.map((i) => byId.get(i)!).filter(Boolean),
      ranks,
      assessments,
    )
  }

  const sort = q.sort ?? 'lastReportedAt'
  if (sort === 'fixOrder') {
    // Open issues only, in rank order (the filters above still apply).
    const ranked = await assessIssues(q.projectId)
    const matching = new Set(
      (await prisma.triageIssue.findMany({ where, select: { id: true } })).map((r) => r.id),
    )
    const order = ranked.fixOrder.filter(
      (e) => matching.has(e.issueId) && effectiveMatch(ranked.assessments.get(e.issueId)),
    )
    const page = order.slice(skip, skip + take)
    const ranks = new Map(page.map((e) => [e.issueId, e.rank]))
    const items = await pageRows(
      page.map((e) => e.issueId),
      ranks,
      ranked.assessments,
    )
    return { items, meta: buildMeta(q, order.length) }
  }
  const orderBy: Prisma.TriageIssueOrderByWithRelationInput[] =
    sort === 'priority' || sort === 'severity'
      ? // Both enums are declared worst first, so descending (worst first) is ascending here.
        [
          { [sort]: { sort: q.order === 'desc' ? 'asc' : 'desc', nulls: 'last' } },
          { lastReportedAt: 'desc' },
        ]
      : [{ [sort]: q.order }]

  if (q.severity || q.priority || q.category) {
    // Same in-memory approach as fixOrder: the DB filters and orders, then the effective-value filter, then paging.
    const ids = (await prisma.triageIssue.findMany({ where, orderBy, select: { id: true } })).map(
      (r) => r.id,
    )
    const { assessments } = await assessIssues(q.projectId, ids)
    const kept = ids.filter((i) => effectiveMatch(assessments.get(i)))
    const items = await pageRows(kept.slice(skip, skip + take), null, assessments)
    return { items, meta: buildMeta(q, kept.length) }
  }

  const [rows, total] = await Promise.all([
    prisma.triageIssue.findMany({ where, orderBy, select: ISSUE_ROW_SELECT, skip, take }),
    prisma.triageIssue.count({ where }),
  ])
  return {
    items: await listRowExtras(q.projectId, rows.map(toRow), null),
    meta: buildMeta(q, total),
  }
}

async function issueDetail(issueId: string, access: ProjectAccess): Promise<IssueDetail> {
  const core = await issueDetailCore(issueId, access)
  // Test-case and execution data only for callers who may read test cases (PHASE_2_DESIGN common rules).
  const testCases = can(access.user, 'testcase.read', access.relations)
  const detail = { ...core, ...(await phase2Blocks(core, { testCases, access })) }
  return testCases
    ? detail
    : withoutTestLinks(withoutTestCaseRefs(withoutExecutionEnvironments(detail)))
}

const isTestRef = (x: unknown): boolean =>
  typeof x === 'object' &&
  x !== null &&
  ['testCase', 'testReport'].includes((x as { type?: unknown }).type as string)

/**
 * Environments seen only in test runs (execution sources) are test data: drop
 * them from impact and from the plan's retest list, for a caller without
 * testcase.read. One also seen in a report stays.
 */
function withoutExecutionEnvironments(d: IssueDetail): IssueDetail {
  const label = (e: IssueDetail['impact']['environments']['reportedOn'][number]) =>
    [e.value.browser, e.value.os, e.value.device].filter(Boolean).join(' / ')
  const reportedOn = d.impact.environments.reportedOn
  const fromTests = reportedOn.filter((e) => e.sources.length > 0 && e.sources.every(isTestRef))
  const kept = reportedOn.filter((e) => !fromTests.includes(e))
  const keep = new Set([...kept.map(label), ...d.impact.environments.notYetReportedOn])
  const drop = new Set(fromTests.map(label).filter((l) => !keep.has(l)))
  return {
    ...d,
    impact: { ...d.impact, environments: { ...d.impact.environments, reportedOn: kept } },
    plan: {
      ...d.plan,
      retest: {
        ...d.plan.retest,
        environments: d.plan.retest.environments.filter((e) => !drop.has(e)),
      },
    },
  }
}

/**
 * The id half of the testcase.read rule (Phase 3; withoutTestCaseRefs covers
 * the content): drops `testReport` (execution) refs and any item standing on
 * one, and `testCase` match signals (their detail is the case id); nulls
 * `testCaseId` / `testReportId` (report profiles).
 */
function withoutTestLinks<T>(v: T): T {
  if (Array.isArray(v)) {
    return v
      .filter(
        (x) =>
          !isTestRef(x) &&
          !isTestRef(x?.ref) &&
          !isTestRef(x?.evidence) &&
          x?.signal !== 'testCase',
      )
      .map(withoutTestLinks) as T
  }
  if (typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [
        k,
        k === 'testCaseId' || k === 'testReportId' ? null : withoutTestLinks(x),
      ]),
    ) as T
  }
  return v
}

async function issueDetailCore(issueId: string, access: ProjectAccess): Promise<IssueDetailCore> {
  const issue = await prisma.triageIssue.findUnique({
    where: { id: issueId },
    select: {
      ...ISSUE_ROW_SELECT,
      summary: true,
      rootCause: true,
      mergedIntoId: true,
      createdById: true,
    },
  })
  if (issue?.projectId !== access.projectId) throw new NotFoundError('Triage issue')

  const members = await prisma.triageIssueReport.findMany({
    where: { issueId, ...LIVE },
    orderBy: { bug: { createdAt: 'asc' } },
    select: {
      source: true,
      matchId: true,
      createdAt: true,
      bug: {
        select: {
          id: true,
          reference: true,
          title: true,
          status: true,
          severity: true,
          createdAt: true,
          reportedBy: PERSON,
          triageProfile: true,
          externalIssues: {
            select: {
              provider: true,
              key: true,
              url: true,
              status: true,
              remoteStatus: true,
              remoteCategory: true,
              remoteResolvedAt: true,
              checkedAt: true,
              checkError: true,
            },
          },
        },
      },
    },
  })
  const bugIds = members.map((m) => m.bug.id)

  const [recommendations, matches, decisions, recurrences, runs] = await Promise.all([
    prisma.triageRecommendation.findMany({
      where: {
        projectId: access.projectId,
        OR: [{ issueId }, ...(bugIds.length ? [{ bugId: { in: bugIds } }] : [])],
      },
      orderBy: { createdAt: 'desc' },
    }),
    matchesFor(prisma, access.projectId, bugIds),
    prisma.triageDecision.findMany({
      where: { issueId },
      orderBy: { createdAt: 'asc' },
      include: { actor: PERSON },
    }),
    prisma.triageRecurrence.findMany({ where: { issueId }, orderBy: { createdAt: 'asc' } }),
    prisma.triageRun.findMany({
      where: {
        projectId: access.projectId,
        OR: [{ issueId }, ...(bugIds.length ? [{ bugId: { in: bugIds } }] : [])],
      },
      orderBy: { createdAt: 'desc' },
      take: 5,
      select: RUN_SELECT,
    }),
  ])

  const history = recommendations.map(toRecommendation)
  const latest = new Map<string, RecommendationView>()
  for (const r of history) {
    if ((r.state === 'PROPOSED' || r.state === 'ACCEPTED') && !latest.has(r.kind))
      latest.set(r.kind, r)
  }

  return {
    issue: toRowWith(issue),
    reports: members.map((m) => ({
      bugId: m.bug.id,
      reference: m.bug.reference,
      title: m.bug.title,
      status: m.bug.status,
      severity: m.bug.severity,
      createdAt: m.bug.createdAt,
      reportedBy: person(m.bug.reportedBy)!,
      source: m.source,
      matchId: m.matchId,
      addedAt: m.createdAt,
      profile: toProfile(m.bug.triageProfile),
    })),
    recommendations: { latest: [...latest.values()], history },
    matches,
    decisions: decisions.map(({ actor, ...d }) => ({ ...d, actor: person(actor) })),
    recurrences,
    // A run's message can name someone's AI key problem: the platform side only.
    runs: access.platform ? runs : runs.map((r) => ({ ...r, message: null })),
    externalIssues: members.flatMap((m) =>
      m.bug.externalIssues.map((e) => ({
        bugId: m.bug.id,
        ...e,
        remoteCategory: REMOTE_CATEGORIES.has(e.remoteCategory ?? '')
          ? (e.remoteCategory as ExternalIssueView['remoteCategory'])
          : null,
      })),
    ),
    can: { manage: access.manage, platform: access.platform },
  }
}

const REMOTE_CATEGORIES = new Set(['new', 'indeterminate', 'done'])

function toRowWith(
  r: IssueRowRecord & {
    summary: string | null
    rootCause: string | null
    mergedIntoId: string | null
    createdById: string | null
  },
): IssueDetail['issue'] {
  const { summary, rootCause, mergedIntoId, createdById, ...row } = r
  return { ...toRow(row), summary, rootCause, mergedIntoId, createdById }
}

/** 404 when not readable (never 403 on read, like bugs). */
export async function getIssue(user: Express.AuthenticatedUser, id: string): Promise<IssueDetail> {
  const access = await issueAccessFor(user, id, 'triage.read')
  return issueDetail(id, access)
}

const OPEN = [...OPEN_STATUSES]

/** Project-level fix order, root-cause groups, history and counts. 404 without triage.read. */
export async function getInsights(
  user: Express.AuthenticatedUser,
  projectId: string,
): Promise<TriageInsights> {
  if (!(await projectAccess(user, projectId))) throw new NotFoundError('Project')
  const live = { reports: { some: LIVE } } satisfies Prisma.TriageIssueWhereInput
  const notMerged = {
    projectId,
    status: { not: 'MERGED' },
    ...live,
  } satisfies Prisma.TriageIssueWhereInput
  const [
    ranked,
    history,
    open,
    reopened,
    recurred,
    needsReview,
    total,
    memberReports,
    newReports,
    fixed,
  ] = await Promise.all([
    assessIssues(projectId),
    projectHistory(projectId),
    prisma.triageIssue.count({ where: { projectId, status: { in: OPEN }, ...live } }),
    prisma.triageIssue.count({ where: { projectId, status: 'REOPENED', ...live } }),
    prisma.triageIssue.count({
      where: { projectId, ...live, recurrences: { some: { kind: 'RECURRED_AFTER_FIX' } } },
    }),
    // Open issues with an AI recommendation or a match still waiting for a person.
    prisma.triageIssue.count({
      where: {
        projectId,
        status: { in: OPEN },
        ...live,
        OR: [
          { recommendations: { some: { state: 'PROPOSED' } } },
          {
            reports: {
              some: {
                bug: { deletedAt: null, triageRecommendations: { some: { state: 'PROPOSED' } } },
              },
            },
          },
          {
            reports: {
              some: { bug: { deletedAt: null, triageMatches: { some: { state: 'PROPOSED' } } } },
            },
          },
          {
            reports: {
              some: { bug: { deletedAt: null, triageMatchedBy: { some: { state: 'PROPOSED' } } } },
            },
          },
        ],
      },
    }),
    prisma.triageIssue.count({ where: notMerged }),
    prisma.triageIssueReport.count({ where: { ...LIVE, issue: notMerged } }),
    prisma.triageIssueReport.count({
      where: { bug: { deletedAt: null, status: 'NEW' }, issue: notMerged },
    }),
    prisma.triageIssue.count({ where: { projectId, status: { in: [...FIXED_SIDE] }, ...live } }),
  ])
  const urgent = ranked.fixOrder.filter((e) => e.priority === 'P0' || e.priority === 'P1').length
  return {
    fixOrder: ranked.fixOrder.slice(0, 50),
    groups: ranked.groups,
    history,
    counts: {
      open,
      reopened,
      recurredAfterFix: recurred,
      needsReview,
      total,
      newReports,
      urgent,
      duplicateReports: memberReports - total,
      fixed,
    },
  }
}

/**
 * The people an ASSIGN may pick (Phase 3, A4): the project's managers, the
 * members of its organisation, and the caller when they are ADMIN/SUB_ADMIN.
 * Each one passes assertAssignable. Platform side only (403), unreadable 404.
 */
export async function listAssignees(
  user: Express.AuthenticatedUser,
  projectId: string,
): Promise<TriageAssignee[]> {
  const access = await projectAccess(user, projectId)
  if (!access) throw new NotFoundError('Project')
  requirePlatform(access, 'assign an issue')
  const [managers, members, me] = await Promise.all([
    prisma.managerAssignment.findMany({
      where: { projectId, manager: { deletedAt: null } },
      orderBy: { assignedAt: 'asc' },
      select: { manager: PERSON },
    }),
    prisma.organisationMember.findMany({
      where: { organisationId: access.organisationId, user: { deletedAt: null } },
      select: { user: PERSON },
    }),
    user.role === Role.ADMIN || user.role === Role.SUB_ADMIN
      ? prisma.user.findFirst({ where: { id: user.id, deletedAt: null }, ...PERSON })
      : null,
  ])
  const out = new Map<string, TriageAssignee>()
  const add = (u: Parameters<typeof person>[0], kind: TriageAssignee['kind']) => {
    const p = person(u)
    if (p && !out.has(p.id)) out.set(p.id, { ...p, kind })
  }
  add(me, 'you')
  for (const m of managers) add(m.manager, 'manager')
  for (const m of members) add(m.user, 'customer')
  const people = [...out.values()]
  const ok = await Promise.all(
    people.map((p) => canBeAssigned(projectId, access.organisationId, p.id)),
  )
  return people.filter((_, i) => ok[i])
}

export async function getBugTriage(
  user: Express.AuthenticatedUser,
  bugId: string,
): Promise<BugTriageView> {
  const bug = await prisma.bug.findFirst({
    where: { id: bugId, deletedAt: null },
    select: {
      id: true,
      projectId: true,
      triageProfile: true,
      triageMembership: { select: { issue: { select: ISSUE_ROW_SELECT } } },
    },
  })
  const access = bug && (await projectAccess(user, bug.projectId))
  if (!bug || !access) throw new NotFoundError('Bug')
  const view: BugTriageView = {
    bugId: bug.id,
    issue: bug.triageMembership ? toRow(bug.triageMembership.issue) : null,
    profile: toProfile(bug.triageProfile),
    matches: await matchesFor(prisma, bug.projectId, [bug.id]),
  }
  return can(user, 'testcase.read', access.relations) ? view : withoutTestLinks(view)
}

/** Report window (PHASE_4_DESIGN §5): default the last 90 days, at most 366. */
const REPORT_DEFAULT_DAYS = 90
const REPORT_MAX_DAYS = 366
const DAY_MS = 24 * 60 * 60 * 1000

/** GET /v1/triage/report (P4X builds it). 404 without triage.read; 422 for a window over 366 days or reversed. */
export async function getReport(
  user: Express.AuthenticatedUser,
  q: { projectId: string; from?: Date; to?: Date },
): Promise<TriageReport> {
  const access = await projectAccess(user, q.projectId)
  if (!access) throw new NotFoundError('Project')
  const to = q.to ?? new Date()
  const from = q.from ?? new Date(to.getTime() - REPORT_DEFAULT_DAYS * DAY_MS)
  const refuse = (message: string) =>
    new ValidationError([{ field: 'from', message, code: 'custom' }], message)
  if (from.getTime() > to.getTime()) throw refuse('The report window starts after it ends.')
  if (to.getTime() - from.getTime() > REPORT_MAX_DAYS * DAY_MS) {
    throw refuse(`A report covers at most ${REPORT_MAX_DAYS} days. Pick a shorter window.`)
  }
  return buildReport(access, { from, to })
}

export async function getRun(user: Express.AuthenticatedUser, runId: string): Promise<RunView> {
  const run = await prisma.triageRun.findUnique({ where: { id: runId }, select: RUN_SELECT })
  const access = run && (await projectAccess(user, run.projectId))
  if (!run || !access) throw new NotFoundError('Triage run')
  return access.platform ? run : { ...run, message: null }
}

/** Manual analysis: the person who asks pays with their own AI key. */
export async function startAnalysis(
  user: Express.AuthenticatedUser,
  issueId: string,
): Promise<RunView> {
  const access = await issueAccessFor(user, issueId, 'triage.manage')
  requirePlatform(access, 'run triage')
  return hooks.scheduleRun('ANALYSE', {
    projectId: access.projectId,
    issueId,
    requestedById: user.id,
    payerId: user.id,
  })
}

// ─── Decisions ───────────────────────────────────────────────────────────────

const STATUS_ACTIONS = {
  CONFIRM: 'CONFIRMED',
  MARK_FIXED: 'FIXED',
  SEND_RETEST: 'RETESTING',
  VERIFY: 'VERIFIED',
  REOPEN: 'REOPENED',
  NOT_A_BUG: 'NOT_A_BUG',
  REQUEST_INFO: 'NEEDS_INFO',
} as const satisfies Partial<Record<DecisionInput['action'], TriageIssueStatus>>

function checkTransition(from: TriageIssueStatus, to: TriageIssueStatus): void {
  if (ISSUE_TRANSITIONS[from].includes(to)) return
  const allowed = ISSUE_TRANSITIONS[from]
  throw new ConflictError(
    allowed.length
      ? `This issue is ${from} and cannot move to ${to}. From here it can go to: ${allowed.join(', ')}.`
      : `This issue is ${from}; nothing more can be decided on it.`,
  )
}

/** Oriented pair: newer report first (createdAt, then id). */
async function orientedPair(tx: Tx, a: string, b: string): Promise<[string, string]> {
  const rows = await tx.bug.findMany({
    where: { id: { in: [a, b] } },
    select: { id: true, createdAt: true },
  })
  const [x, y] = rows.sort(
    (p, q) => p.createdAt.getTime() - q.createdAt.getTime() || p.id.localeCompare(q.id),
  )
  return [y!.id, x!.id]
}

async function liveMemberIds(tx: Tx, issueId: string): Promise<string[]> {
  const rows = await tx.triageIssueReport.findMany({
    where: { issueId, ...LIVE },
    select: { bugId: true },
  })
  return rows.map((r) => r.bugId)
}

/** An assignee must be able to open the issue: a live, active account of an assignable kind that passes projectAccess here. */
async function canBeAssigned(
  projectId: string,
  organisationId: string,
  assigneeId: string,
): Promise<boolean> {
  const target = await prisma.user.findUnique({
    where: { id: assigneeId },
    select: {
      role: true,
      status: true,
      deletedAt: true,
      permissions: { select: { permission: { select: { code: true } } } },
      orgMemberships: { where: { organisationId }, select: { id: true }, take: 1 },
      projectsManaged: { where: { projectId }, select: { id: true }, take: 1 },
    },
  })
  if (
    !target ||
    target.deletedAt ||
    target.status === UserStatus.SUSPENDED ||
    target.status === UserStatus.ARCHIVED
  ) {
    return false
  }
  const kind =
    target.role === Role.ADMIN ||
    target.role === Role.SUB_ADMIN ||
    target.orgMemberships.length > 0 ||
    target.projectsManaged.length > 0
  if (!kind) return false
  const permissions =
    target.role === Role.SUB_ADMIN ? target.permissions.map((p) => p.permission.code) : []
  return (
    (await projectAccess({ id: assigneeId, role: target.role, permissions }, projectId)) !== null
  )
}

async function assertAssignable(projectId: string, organisationId: string, assigneeId: string) {
  if (!(await canBeAssigned(projectId, organisationId, assigneeId))) {
    const message =
      'That person cannot be assigned: they cannot open this project. Pick someone from the list.'
    throw new ValidationError([{ field: 'assigneeId', message, code: 'custom' }], message)
  }
}

const DUPLICATE_NOTE = 'Linked to a triage issue as a duplicate.'
const SEPARATED_NOTE = 'Separated from its triage issue, so no longer a duplicate.'

export async function applyDecision(
  user: Express.AuthenticatedUser,
  issueId: string,
  d: DecisionInput,
): Promise<IssueDetail> {
  const access = await issueAccessFor(user, issueId, 'triage.manage')
  const { projectId } = access

  // Platform-only decisions: everything except the customer's status moves.
  if (!CUSTOMER_DECISIONS.has(d.action))
    requirePlatform(access, PLATFORM_ONLY_WHAT[d.action] ?? 'make this decision')
  // What the person saw when they overrode severity or priority (server side, never from the client).
  const recommended =
    d.action === 'SET_SEVERITY' || d.action === 'SET_PRIORITY'
      ? await recommendedSnapshot(projectId, issueId)
      : null
  if (d.action === 'ASSIGN' && d.assigneeId) {
    await assertAssignable(projectId, access.organisationId, d.assigneeId)
  }

  // LINK_REPORT markDuplicate: validate the link first, and check the bug move
  // with the caller's own powers (the bug workflow's checks and matrix). The
  // move itself is written with the link in one transaction, and the bug
  // workflow's notification goes out after it commits. A refusal stops the
  // whole decision.
  let duplicate: Awaited<ReturnType<typeof bugs.checkStatusChange>> | null = null
  if (d.action === 'LINK_REPORT') {
    const bug = await prisma.bug.findFirst({
      where: { id: d.bugId, deletedAt: null },
      select: { projectId: true },
    })
    if (!bug) throw new NotFoundError('Bug')
    if (bug.projectId !== projectId) {
      throw new ConflictError('A report can only join an issue on its own project.')
    }
    const current = await prisma.triageIssueReport.findUnique({
      where: { bugId: d.bugId },
      select: { issueId: true },
    })
    if (current?.issueId === issueId)
      throw new ConflictError('That report is already in this issue.')
    if (d.markDuplicate) {
      const earliest = await prisma.triageIssueReport.findFirst({
        where: { issueId, ...LIVE },
        orderBy: { bug: { createdAt: 'asc' } },
        select: { bugId: true },
      })
      if (!earliest)
        throw new ConflictError('This issue has no live report to mark a duplicate of.')
      duplicate = await bugs.checkStatusChange(user, d.bugId, {
        status: 'DUPLICATE',
        duplicateOfId: earliest.bugId,
      })
    }
  }

  const commentTargets: string[] = []
  let duplicateMoved: string | null = null // the moved bug's reference
  // The separated report, when it stopped being a duplicate.
  let separated = null as Parameters<typeof bugs.notifyStatusMoved>[0] | null
  const events: TriageEvent[] = [] // sent after the commit (PHASE_4_DESIGN §4.2 events 1, 5, 7)

  await withProjectLock(projectId, async (tx) => {
    const issue = await tx.triageIssue.findUniqueOrThrow({ where: { id: issueId } })
    const from = issue.status
    const human = { source: 'HUMAN' as const, actorId: user.id }
    const decide = (
      data: Omit<TriageDecisionCreate, 'projectId' | 'issueId' | 'source' | 'actorId'>,
    ) =>
      tx.triageDecision.create({
        data: { ...data, projectId, issueId, source: 'HUMAN', actorId: user.id },
      })
    let to: TriageIssueStatus = from

    if (from === 'MERGED' && d.action !== 'EDIT') {
      throw new ConflictError('This issue was merged into another one; make decisions there.')
    }

    switch (d.action) {
      case 'EDIT': {
        const data = { title: d.title, summary: d.summary, rootCause: d.rootCause }
        const changed = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined))
        if (Object.keys(changed).length === 0)
          throw new ConflictError('Nothing to change: send a title, summary or root cause.')
        await tx.triageIssue.update({ where: { id: issueId }, data: changed })
        await decide({
          action: 'EDIT',
          fromValue: Object.fromEntries(
            Object.keys(changed).map((k) => [k, issue[k as keyof typeof issue] ?? null]),
          ),
          toValue: changed,
        })
        break
      }
      case 'SET_SEVERITY':
        await tx.triageIssue.update({ where: { id: issueId }, data: { severity: d.severity } })
        await decide({
          action: 'SET_SEVERITY',
          fromValue: { severity: issue.severity },
          toValue: { severity: d.severity, recommended },
          note: d.note ?? null,
        })
        break
      case 'SET_PRIORITY':
        await tx.triageIssue.update({ where: { id: issueId }, data: { priority: d.priority } })
        await decide({
          action: 'SET_PRIORITY',
          fromValue: { priority: issue.priority },
          toValue: { priority: d.priority, recommended },
          note: d.note ?? null,
        })
        break

      case 'ACCEPT_RECOMMENDATION':
      case 'REJECT_RECOMMENDATION': {
        const members = await liveMemberIds(tx, issueId)
        const rec = await tx.triageRecommendation.findFirst({
          where: {
            id: d.recommendationId,
            projectId,
            OR: [{ issueId }, { bugId: { in: members } }],
          },
        })
        if (!rec) throw new NotFoundError('Recommendation')
        if (rec.state !== 'PROPOSED') {
          throw new ConflictError(`This recommendation was already ${rec.state.toLowerCase()}.`)
        }
        const accept = d.action === 'ACCEPT_RECOMMENDATION'
        const update: Prisma.TriageIssueUpdateInput = {}
        if (accept) {
          const v = rec.value as Record<string, unknown>
          if (rec.kind === 'SEVERITY' || rec.kind === 'PRIORITY') {
            requirePlatform(access, `accept a ${rec.kind.toLowerCase()} recommendation`)
          }
          if (rec.kind === 'SEVERITY') update.severity = v.severity as IssueRow['severity']
          if (rec.kind === 'PRIORITY') update.priority = v.priority as IssueRow['priority']
          if (rec.kind === 'ROOT_CAUSE') update.rootCause = String(v.hypothesis)
          if (rec.kind === 'SUMMARY') update.summary = String(v.text)
        }
        await tx.triageRecommendation.update({
          where: { id: rec.id },
          data: {
            state: accept ? 'ACCEPTED' : 'REJECTED',
            decidedById: user.id,
            decidedAt: new Date(),
          },
        })
        if (Object.keys(update).length)
          await tx.triageIssue.update({ where: { id: issueId }, data: update })
        await decide({
          action: d.action,
          recommendationId: rec.id,
          bugId: rec.bugId,
          fromValue: Object.keys(update).length
            ? Object.fromEntries(
                Object.keys(update).map((k) => [k, issue[k as keyof typeof issue] ?? null]),
              )
            : Prisma.JsonNull,
          toValue: { kind: rec.kind, value: rec.value as Prisma.InputJsonValue },
          note: d.note ?? null,
        })
        break
      }

      case 'ACCEPT_MATCH':
      case 'REJECT_MATCH': {
        const members = await liveMemberIds(tx, issueId)
        const match = await tx.triageMatch.findFirst({
          where: {
            id: d.matchId,
            projectId,
            OR: [{ bugId: { in: members } }, { candidateBugId: { in: members } }],
          },
        })
        if (!match) throw new NotFoundError('Match')
        if (match.state !== 'PROPOSED')
          throw new ConflictError(`This match was already ${match.state.toLowerCase()}.`)
        const accept = d.action === 'ACCEPT_MATCH'
        // Accepting brings the two reports together without breaking up a group: when the other report already sits
        // with other reports, this side's report joins that issue instead (if it is alone here), else 409.
        const mine = members.includes(match.bugId) ? match.bugId : match.candidateBugId
        const other = mine === match.bugId ? match.candidateBugId : match.bugId
        const otherIssueId =
          accept && !members.includes(other)
            ? (
                await tx.triageIssueReport.findUnique({
                  where: { bugId: other },
                  select: { issueId: true },
                })
              )?.issueId
            : undefined
        const joinTheirs = otherIssueId ? (await liveMemberIds(tx, otherIssueId)).length > 1 : false
        if (joinTheirs && members.length > 1) {
          throw new ConflictError(
            'Both reports already sit with other reports. Merge the two issues instead.',
          )
        }
        await tx.triageMatch.update({
          where: { id: match.id },
          data: {
            state: accept ? 'ACCEPTED' : 'REJECTED',
            decidedById: user.id,
            decidedAt: new Date(),
          },
        })
        await decide({ action: d.action, matchId: match.id, note: d.note ?? null })
        if (accept && joinTheirs) {
          // This issue's only report joins the other report's group; this issue is then merged into it (settleSource).
          await attachReport(tx, mine, otherIssueId!, {
            ...human,
            matchId: match.id,
            note: match.explanation,
          })
        } else if (accept && !members.includes(other)) {
          // The report on the other side joins this issue.
          await attachReport(tx, other, issueId, {
            ...human,
            matchId: match.id,
            note: match.explanation,
          })
        }
        break
      }

      case 'LINK_REPORT': {
        await attachReport(tx, d.bugId, issueId, human)
        if (duplicate) {
          // Under the lock: the issue's earliest live report other than this one, and the bug's status now.
          const earliest = await tx.triageIssueReport.findFirst({
            where: { issueId, bugId: { not: d.bugId }, ...LIVE },
            orderBy: { bug: { createdAt: 'asc' } },
            select: { bugId: true },
          })
          const now = await tx.bug.findUniqueOrThrow({
            where: { id: d.bugId },
            select: { status: true, reference: true, duplicateOfId: true },
          })
          if (!earliest)
            throw new ConflictError('This issue has no live report to mark a duplicate of.')
          if (now.status !== duplicate.current) {
            throw new ConflictError('That report changed status meanwhile. Reload and try again.')
          }
          if (now.status !== 'DUPLICATE') {
            await bugs.moveBugStatusInTx(tx, {
              bugId: d.bugId,
              from: now.status,
              to: 'DUPLICATE',
              changedById: user.id,
              note: DUPLICATE_NOTE,
              duplicateOfId: earliest.bugId,
            })
            duplicateMoved = now.reference
          } else if (now.duplicateOfId !== earliest.bugId) {
            // Already a duplicate, of a report in the issue it just left: it now duplicates this
            // issue's report. The bug page kept naming the old original, in another issue.
            await tx.bug.update({
              where: { id: d.bugId },
              data: { duplicateOfId: earliest.bugId },
            })
          }
        }
        const members = (await liveMemberIds(tx, issueId)).filter((b) => b !== d.bugId)
        if (members.length) {
          await tx.triageMatch.updateMany({
            where: {
              projectId,
              state: 'PROPOSED',
              OR: [
                { bugId: d.bugId, candidateBugId: { in: members } },
                { candidateBugId: d.bugId, bugId: { in: members } },
              ],
            },
            data: { state: 'ACCEPTED', decidedById: user.id, decidedAt: new Date() },
          })
        }
        break
      }

      case 'SEPARATE_REPORT': {
        const members = await liveMemberIds(tx, issueId)
        if (!members.includes(d.bugId)) throw new ConflictError('That report is not in this issue.')
        const rest = members.filter((b) => b !== d.bugId)
        if (rest.length === 0)
          throw new ConflictError('That report is the only one in this issue already.')
        const { issueId: newIssueId } = await createIssueForReport(tx, d.bugId, {
          ...human,
          note: d.note,
        })
        await decide({
          action: 'SEPARATE_REPORT',
          bugId: d.bugId,
          toValue: { issueId: newIssueId },
          note: d.note,
        })
        // Record "these are different" for every pair, so correlation never
        // re-proposes or re-attaches them. Oriented: newer report first.
        for (const otherId of rest) {
          const [newer, older] = await orientedPair(tx, d.bugId, otherId)
          await tx.triageMatch.upsert({
            where: { bugId_candidateBugId: { bugId: newer, candidateBugId: older } },
            update: { state: 'REJECTED', decidedById: user.id, decidedAt: new Date() },
            create: {
              projectId,
              bugId: newer,
              candidateBugId: older,
              kind: 'INDEPENDENT',
              method: 'HUMAN',
              confidence: 100,
              signals: [],
              explanation: d.note,
              state: 'REJECTED',
              decidedById: user.id,
              decidedAt: new Date(),
            },
          })
        }
        // Nor does it stay marked a duplicate of a report it was just said to differ from.
        const bug = await tx.bug.findUniqueOrThrow({
          where: { id: d.bugId },
          select: {
            id: true,
            reference: true,
            reportedById: true,
            projectId: true,
            status: true,
            duplicateOfId: true,
          },
        })
        if (bug.status === 'DUPLICATE' && bug.duplicateOfId && rest.includes(bug.duplicateOfId)) {
          await bugs.moveBugStatusInTx(tx, {
            bugId: bug.id,
            from: 'DUPLICATE',
            to: 'NEW',
            changedById: user.id,
            note: SEPARATED_NOTE,
          })
          separated = { ...bug, organisationId: access.organisationId }
        }
        await refreshDates(tx, issueId)
        break
      }

      case 'MERGE_ISSUE': {
        if (d.intoIssueId === issueId)
          throw new ConflictError('An issue cannot be merged into itself.')
        const target = await tx.triageIssue.findUnique({
          where: { id: d.intoIssueId },
          select: { id: true, projectId: true, status: true },
        })
        if (target?.projectId !== projectId) {
          throw new ConflictError('Issues can only be merged within the same project.')
        }
        if (target.status === 'MERGED')
          throw new ConflictError('The target issue was itself merged; merge into that one.')
        checkTransition(from, 'MERGED')
        const moving = await tx.triageIssueReport.findMany({
          where: { issueId },
          select: { bugId: true },
        })
        await tx.triageIssueReport.updateMany({ where: { issueId }, data: { issueId: target.id } })
        await tx.triageIssue.update({
          where: { id: issueId },
          data: { status: 'MERGED', mergedIntoId: target.id },
        })
        to = 'MERGED'
        await decide({
          action: 'MERGE_ISSUE',
          fromValue: { status: from },
          toValue: { mergedIntoId: target.id },
          note: d.note ?? null,
        })
        await tx.triageDecision.create({
          data: {
            projectId,
            issueId: target.id,
            action: 'MERGE_ISSUE',
            source: 'HUMAN',
            actorId: user.id,
            fromValue: { issueId, bugIds: moving.map((m) => m.bugId) },
            note: d.note ?? null,
          },
        })
        await refreshDates(tx, target.id)
        break
      }

      case 'ASSIGN': {
        const data: Prisma.TriageIssueUncheckedUpdateInput = { assigneeId: d.assigneeId }
        // First assignment of a confirmed issue starts the work.
        if (d.assigneeId && !issue.assigneeId && from === 'CONFIRMED') {
          data.status = 'IN_PROGRESS'
          to = 'IN_PROGRESS'
        }
        await tx.triageIssue.update({ where: { id: issueId }, data })
        await decide({
          action: 'ASSIGN',
          fromValue: { assigneeId: issue.assigneeId },
          toValue: { assigneeId: d.assigneeId },
        })
        if (d.assigneeId && d.assigneeId !== issue.assigneeId) {
          events.push({ kind: 'assigned', issueId, assigneeId: d.assigneeId, actorId: user.id })
        }
        break
      }

      default: {
        // Status decisions.
        to = STATUS_ACTIONS[d.action]
        // Asking again while already waiting for information is allowed.
        if (!(d.action === 'REQUEST_INFO' && from === 'NEEDS_INFO')) checkTransition(from, to)
        if (d.action === 'REQUEST_INFO') {
          const members = await liveMemberIds(tx, issueId)
          const targets = d.bugIds ?? members
          const outside = targets.filter((b) => !members.includes(b))
          if (outside.length)
            throw new ConflictError('Information can only be requested on reports in this issue.')
          commentTargets.push(...targets)
        }
        await tx.triageIssue.update({ where: { id: issueId }, data: { status: to } })
        // SEND_RETEST stores the retest set P4R picks (server side; the client never sends ids).
        const toValue: Prisma.InputJsonValue =
          d.action === 'SEND_RETEST'
            ? { status: to, retest: await retestSetFor(tx, projectId, issueId) }
            : { status: to }
        await decide({
          action: d.action,
          fromValue: { status: from },
          toValue,
          note: d.note ?? null,
        })
      }
    }

    if (to !== from)
      await hooks.onIssueStatusChanged(
        tx,
        issueId,
        from,
        to,
        user,
        'note' in d ? d.note : undefined,
      )
    if (d.action === 'REOPEN' && to === 'REOPENED')
      events.push({ kind: 'reopened', issueId, via: 'decision', actorId: user.id })
  })

  // After the commit. Severity/priority moves: the notifier checks whether the effective value is now critical.
  if (
    d.action === 'SET_SEVERITY' ||
    d.action === 'SET_PRIORITY' ||
    d.action === 'ACCEPT_RECOMMENDATION'
  ) {
    events.push({ kind: 'critical', issueId, actorId: user.id })
  }
  for (const e of events) notifyTriage(e)
  if (d.action === 'SEND_RETEST') askRetesters(issueId)

  if (duplicate && duplicateMoved && d.action === 'LINK_REPORT') {
    // The bug workflow's own follow-ups for the move (as changeBugStatus does).
    await refreshTesterAggregates(duplicate.bug.reportedById)
    await bugs.notifyStatusMoved(
      { ...duplicate.bug, reference: duplicateMoved },
      duplicate.current,
      'DUPLICATE',
      user.id,
      DUPLICATE_NOTE,
    )
  }

  if (separated) {
    await refreshTesterAggregates(separated.reportedById)
    await bugs.notifyStatusMoved(separated, 'DUPLICATE', 'NEW', user.id, SEPARATED_NOTE)
  }

  // Request-info reaches each reporter as a normal (non-internal) bug comment,
  // through the bug module so its access check and notifications apply.
  const refs = new Map(
    commentTargets.length
      ? (
          await prisma.bug.findMany({
            where: { id: { in: commentTargets } },
            select: { id: true, reference: true },
          })
        ).map((b) => [b.id, b.reference] as const)
      : [],
  )
  for (const bugId of commentTargets) {
    try {
      await bugs.addComment(
        user,
        bugId,
        { body: (d as { note: string }).note, isInternal: false },
        { title: `More information requested on ${refs.get(bugId) ?? 'a bug'}` },
      )
    } catch (error) {
      if (!(error instanceof AppError)) throw error
    }
  }

  return issueDetail(issueId, access)
}
