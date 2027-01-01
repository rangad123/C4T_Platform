import {
  type Prisma,
  AssignmentStatus,
  ExecutionReviewStatus,
  type TestCaseResult,
} from '@prisma/client'
import { prisma } from '../../lib/prisma.js'
import { NotFoundError, BadRequestError, ConflictError, ForbiddenError } from '../../lib/errors.js'
import { buildMeta, buildOrderBy, toSkipTake } from '../../lib/pagination.js'
import { bugRelations, projectRelations, STAFF_ACCOUNT } from '../../lib/access/relations.js'
import { assertBuildOpen, isProjectOpenForWork } from '../projects/projects.service.js'
import { assertProfileMayFile } from '../testers/testers.service.js'
import { authorize, can } from '../../lib/access/policy.js'
import { isAdminSide } from '../../middleware/authorize.js'
import type { RelationSet } from '../../lib/access/relations.js'
import { bugScope } from '../../lib/access/scopes.js'
import { createNotifications } from '../notifications/notifications.service.js'
import { casesAwaitingRetest, onTestReportCreated } from '../triage/regression/index.js'
import { TEST_CASE_SORT_FIELDS, type ListTestCasesQuery } from './testing.schema.js'

/**
 * Structured testing workflow — legacy `test_case` / `assign_testCase` /
 * `test_report` / `test_review`. See the schema comment on `TestCase` in
 * schema.prisma for what this deliberately does and doesn't model.
 *
 * Every function resolves the owning project from the build first, because
 * access is decided by the caller's relationship to the PROJECT (same
 * pattern as bugs.service.ts) — a test case has no visibility rule of its
 * own beyond that.
 */

async function projectIdForBuild(buildId: string): Promise<{ projectId: string }> {
  const build = await prisma.build.findFirst({
    where: { id: buildId, deletedAt: null },
    select: { projectId: true },
  })
  if (!build) throw new NotFoundError('Build')
  return build
}

/**
 * A customer (with no delivery role on the project) sees only executions a
 * reviewer approved — a pending or rejected result does not count yet.
 */
function seesApprovedOnly(relations: RelationSet): boolean {
  return (
    relations.has('project:customer') &&
    !relations.has('platform:admin') &&
    !relations.has('platform:subadmin') &&
    !relations.has('project:manager')
  )
}

function approvedOnly<T extends { reports: { reviewStatus: ExecutionReviewStatus }[] }>(
  testCase: T,
): T & { _count: { reports: number } } {
  const reports = testCase.reports.filter((r) => r.reviewStatus === ExecutionReviewStatus.APPROVED)
  return { ...testCase, reports, _count: { reports: reports.length } }
}

/** A scenario named on a test case must be on the same build. */
async function assertScenarioOnBuild(scenarioId: string | null | undefined, buildId: string) {
  if (!scenarioId) return
  const scenario = await prisma.testScenario.findFirst({
    where: { id: scenarioId, buildId },
    select: { id: true },
  })
  if (!scenario) throw new BadRequestError('That scenario is not on this build')
}

const testCaseSelect = {
  id: true,
  buildId: true,
  feature: true,
  title: true,
  description: true,
  steps: true,
  expectedResult: true,
  createdAt: true,
  updatedAt: true,
  scenario: { select: { id: true, title: true } },
  createdBy: { select: { id: true, firstName: true, lastName: true, email: true } },
  build: {
    select: {
      id: true,
      name: true,
      project: { select: { id: true, reference: true, title: true } },
    },
  },
  assignments: {
    select: {
      id: true,
      assignedAt: true,
      tester: { select: { id: true, firstName: true, lastName: true, email: true } },
    },
  },
  reports: {
    select: {
      id: true,
      result: true,
      notes: true,
      devices: true,
      browsers: true,
      linkedBugId: true,
      createdAt: true,
      reviewStatus: true,
      reviewNote: true,
      tester: { select: { id: true, firstName: true, lastName: true, email: true } },
      linkedBug: { select: { id: true, reference: true, title: true } },
    },
    orderBy: { createdAt: 'desc' },
  },
  _count: { select: { reports: true } },
} satisfies Prisma.TestCaseSelect

type TestCaseRow = Prisma.TestCaseGetPayload<{ select: typeof testCaseSelect }>

/** Tester relations only — no platform, manager or customer standing. */
function isPlainTesterOn(relations: RelationSet): boolean {
  return (
    !relations.has('platform:admin') &&
    !relations.has('platform:subadmin') &&
    !relations.has('project:manager') &&
    !relations.has('project:customer')
  )
}

/**
 * `testcase.read` comes from a roster row on ANY build of the project, so a tester on build A could read
 * build B's summary, reviews and scenarios. A plain tester reads a build's own pages only when they hold an
 * accepted, active or completed row on THAT build (owner decision, round 7 question 26). 404, as for a
 * build they cannot see at all.
 */
export async function assertTesterOnBuild(
  user: Express.AuthenticatedUser,
  relations: RelationSet,
  buildId: string,
): Promise<void> {
  if (!isPlainTesterOn(relations)) return
  const row = await prisma.projectAssignment.findFirst({
    where: {
      buildId,
      testerId: user.id,
      status: {
        in: [AssignmentStatus.ACCEPTED, AssignmentStatus.ACTIVE, AssignmentStatus.COMPLETED],
      },
    },
    select: { id: true },
  })
  if (!row) throw new NotFoundError('Build')
}

function withoutEmail<T extends { email: string }>(person: T): Omit<T, 'email'> {
  const { email: _omit, ...rest } = person
  return rest
}

/**
 * What one viewer may see of a test case. Testers never see each other
 * (`project.read_team`): a plain tester gets only their own assignment and
 * their own reports. Email addresses stay admin-side, as on bugs and rosters.
 */
function shapeTestCase(
  user: Express.AuthenticatedUser,
  plainTester: boolean,
  testCase: TestCaseRow,
) {
  const assignments = plainTester
    ? testCase.assignments.filter((a) => a.tester.id === user.id)
    : testCase.assignments
  const reports = plainTester
    ? testCase.reports.filter((r) => r.tester.id === user.id)
    : testCase.reports
  if (isAdminSide(user)) {
    return { ...testCase, assignments, reports, _count: { reports: reports.length } }
  }
  return {
    ...testCase,
    createdBy: withoutEmail(testCase.createdBy),
    assignments: assignments.map((a) => ({ ...a, tester: withoutEmail(a.tester) })),
    reports: reports.map((r) => ({ ...r, tester: withoutEmail(r.tester) })),
    _count: { reports: reports.length },
  }
}

// ─── Read ────────────────────────────────────────────────────────────────────

export async function listTestCases(user: Express.AuthenticatedUser, query: ListTestCasesQuery) {
  let where: Prisma.TestCaseWhereInput
  let approvedResultsOnly = false
  let plainTester = true
  let awaitingRetest: Set<string> | null = null

  if (query.buildId) {
    const { projectId } = await projectIdForBuild(query.buildId)
    const resolved = await projectRelations(user, projectId)
    if (!resolved || !can(user, 'testcase.read', resolved.relations)) {
      throw new NotFoundError('Build')
    }

    // A tester sees only the cases assigned to them — mirrors bugScope's
    // reporter-only default for a plain tester.
    plainTester = isPlainTesterOn(resolved.relations)
    approvedResultsOnly = seesApprovedOnly(resolved.relations)
    if (plainTester) awaitingRetest = await casesAwaitingRetest(projectId)
    where = {
      buildId: query.buildId,
      deletedAt: null,
      ...(plainTester ? { assignments: { some: { testerId: user.id } } } : {}),
    }
  } else {
    // No build named — only a tester may ask this ("every case assigned to
    // me", the tester portal's own view). Everyone else needs a build to
    // scope to, the same way `bugs` needs a `projectId`.
    if (user.role !== 'TESTER') {
      throw new BadRequestError('buildId is required')
    }
    // Only on projects whose cases they may still open (`testcase.read`:
    // an active or past roster row), so the list agrees with GET /:id.
    where = {
      deletedAt: null,
      assignments: { some: { testerId: user.id } },
      build: {
        deletedAt: null,
        project: {
          deletedAt: null,
          assignments: {
            some: {
              testerId: user.id,
              status: {
                in: [
                  AssignmentStatus.ACCEPTED,
                  AssignmentStatus.ACTIVE,
                  AssignmentStatus.COMPLETED,
                ],
              },
              build: { deletedAt: null },
            },
          },
        },
      },
    }
  }

  where = {
    ...where,
    ...(query.scenarioId ? { scenarioId: query.scenarioId } : {}),
    ...(query.search
      ? {
          OR: [
            { title: { contains: query.search, mode: 'insensitive' } },
            { feature: { contains: query.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  }

  const [items, total] = await Promise.all([
    prisma.testCase.findMany({
      where,
      select: testCaseSelect,
      orderBy: buildOrderBy(query.sort, query.order, TEST_CASE_SORT_FIELDS, 'createdAt'),
      ...toSkipTake(query),
    }),
    prisma.testCase.count({ where }),
  ])

  return {
    items: items.map((item) => ({
      ...shapeTestCase(user, plainTester, approvedResultsOnly ? approvedOnly(item) : item),
      // Still takes the tester's result when the build is closed (`createTestReport`).
      ...(awaitingRetest ? { awaitingRetest: awaitingRetest.has(item.id) } : {}),
    })),
    meta: buildMeta(query, total),
  }
}

export async function getTestCase(user: Express.AuthenticatedUser, id: string) {
  const testCase = await prisma.testCase.findFirst({
    where: { id, deletedAt: null },
    select: testCaseSelect,
  })
  if (!testCase) throw new NotFoundError('Test case')

  const { projectId } = await projectIdForBuild(testCase.buildId)
  const resolved = await projectRelations(user, projectId)
  if (!resolved || !can(user, 'testcase.read', resolved.relations)) {
    throw new NotFoundError('Test case')
  }

  const isAssignee = testCase.assignments.some((a) => a.tester.id === user.id)
  const isPlainTester = isPlainTesterOn(resolved.relations)
  if (isPlainTester && !isAssignee) throw new NotFoundError('Test case')

  return {
    ...shapeTestCase(
      user,
      isPlainTester,
      seesApprovedOnly(resolved.relations) ? approvedOnly(testCase) : testCase,
    ),
    capabilities: {
      canManage: can(user, 'testcase.manage', resolved.relations),
      canReport: can(user, 'testreport.create', resolved.relations) && isAssignee,
    },
  }
}

// ─── Write ───────────────────────────────────────────────────────────────────

export async function createTestCase(
  user: Express.AuthenticatedUser,
  input: {
    buildId: string
    feature?: string
    title: string
    description: string
    steps: string
    expectedResult: string
    scenarioId?: string
  },
) {
  const { projectId } = await projectIdForBuild(input.buildId)
  const resolved = await projectRelations(user, projectId)
  if (!resolved || !can(user, 'testcase.read', resolved.relations)) {
    throw new NotFoundError('Build')
  }
  authorize(user, 'testcase.manage', resolved.relations)
  await assertScenarioOnBuild(input.scenarioId, input.buildId)

  return prisma.testCase.create({
    data: {
      buildId: input.buildId,
      scenarioId: input.scenarioId ?? null,
      feature: input.feature ?? null,
      title: input.title,
      description: input.description,
      steps: input.steps,
      expectedResult: input.expectedResult,
      createdById: user.id,
    },
    select: testCaseSelect,
  })
}

async function loadForWrite(user: Express.AuthenticatedUser, id: string) {
  const testCase = await prisma.testCase.findFirst({
    where: { id, deletedAt: null },
    select: { id: true, buildId: true },
  })
  if (!testCase) throw new NotFoundError('Test case')
  const { projectId } = await projectIdForBuild(testCase.buildId)
  const resolved = await projectRelations(user, projectId)
  if (!resolved || !can(user, 'testcase.read', resolved.relations)) {
    throw new NotFoundError('Test case')
  }
  authorize(user, 'testcase.manage', resolved.relations)
  return testCase
}

export async function updateTestCase(
  user: Express.AuthenticatedUser,
  id: string,
  input: Record<string, unknown>,
) {
  const testCase = await loadForWrite(user, id)
  await assertScenarioOnBuild(input.scenarioId as string | null | undefined, testCase.buildId)
  return prisma.testCase.update({
    where: { id },
    data: input,
    select: testCaseSelect,
  })
}

export async function deleteTestCase(user: Express.AuthenticatedUser, id: string): Promise<void> {
  await loadForWrite(user, id)
  await prisma.testCase.update({ where: { id }, data: { deletedAt: new Date() } })
}

export async function assignTesters(
  user: Express.AuthenticatedUser,
  testCaseId: string,
  testerIds: string[],
) {
  const testCase = await loadForWrite(user, testCaseId)

  // Only testers with a live assignment on THIS BUILD may be handed a test
  // case — same eligibility bar as inviting them onto the roster in the
  // first place. Scoped to `testCase.buildId`, not the project generally: a
  // tester can now be active on a different build of the same project
  // without that making them eligible for THIS build's test cases.
  const { projectId } = await projectIdForBuild(testCase.buildId)
  const eligible = await prisma.projectAssignment.findMany({
    where: {
      projectId,
      buildId: testCase.buildId,
      testerId: { in: testerIds },
      status: { in: [AssignmentStatus.ACCEPTED, AssignmentStatus.ACTIVE] },
    },
    select: { testerId: true },
  })
  const eligibleIds = new Set(eligible.map((e) => e.testerId))
  const ineligible = testerIds.filter((id) => !eligibleIds.has(id))
  if (ineligible.length > 0) {
    throw new BadRequestError(
      'Every tester must have an accepted or active assignment on this build',
    )
  }

  // Only the testers this call adds are told: assigning someone who already
  // holds the case used to send them the same notice (and email) again.
  const already = await prisma.testCaseAssignment.findMany({
    where: { testCaseId, testerId: { in: testerIds } },
    select: { testerId: true },
  })
  const held = new Set(already.map((a) => a.testerId))
  const added = testerIds.filter((testerId) => !held.has(testerId))

  await prisma.testCaseAssignment.createMany({
    data: testerIds.map((testerId) => ({ testCaseId, testerId })),
    skipDuplicates: true,
  })

  await createNotifications(added, {
    type: 'PROJECT_ASSIGNED',
    title: 'A test case has been assigned to you',
    /**
     * `/app/tester/test-cases/:id` never existed — there is no per-test-case
     * route in any portal, so this notification was a 404 for its whole life.
     * A tester reads test cases on the build's own Testing tab, and both ids
     * needed to reach it are already resolved above.
     *
     * Unlike the other notification links this one is corrected at the
     * source rather than through a resolver, because the destination needs a
     * `projectId` the link never carried — a resolver would have to look the
     * test case up again to find something this function already knows.
     */
    link: `/app/tester/projects/${projectId}?buildId=${testCase.buildId}&section=testing`,
  })

  return prisma.testCase.findUniqueOrThrow({ where: { id: testCaseId }, select: testCaseSelect })
}

export async function unassignTester(
  user: Express.AuthenticatedUser,
  testCaseId: string,
  testerId: string,
): Promise<void> {
  await loadForWrite(user, testCaseId)
  await prisma.testCaseAssignment.deleteMany({ where: { testCaseId, testerId } })
}

// ─── Test reports ────────────────────────────────────────────────────────────

export async function createTestReport(
  user: Express.AuthenticatedUser,
  testCaseId: string,
  input: {
    result: TestCaseResult
    notes?: string
    devices?: string
    browsers?: string
    linkedBugId?: string
  },
) {
  const testCase = await prisma.testCase.findFirst({
    where: { id: testCaseId, deletedAt: null },
    select: { id: true, buildId: true },
  })
  if (!testCase) throw new NotFoundError('Test case')

  const { projectId } = await projectIdForBuild(testCase.buildId)
  const resolved = await projectRelations(user, projectId)
  // 404 to anyone who may not read the case, as every other write here does.
  if (!resolved || !can(user, 'testcase.read', resolved.relations)) {
    throw new NotFoundError('Test case')
  }
  authorize(user, 'testreport.create', resolved.relations)

  // The same gates as filing a bug (`createBug`): the project is open for
  // work, and the tester is live on THIS build, not merely on some build of
  // the project. A tester removed from the build keeps the case assignment
  // row, so that row alone does not prove they may still report.
  if (!isProjectOpenForWork(resolved.project.status)) {
    throw new ConflictError('This project is not currently accepting test reports')
  }
  const liveOnBuild = await prisma.projectAssignment.findFirst({
    where: {
      projectId,
      buildId: testCase.buildId,
      testerId: user.id,
      status: { in: [AssignmentStatus.ACCEPTED, AssignmentStatus.ACTIVE] },
    },
    select: { id: true },
  })
  if (!liveOnBuild) throw new ForbiddenError('You are not assigned to that build')
  // A closed build still takes the re-runs the team asked for after a fix.
  if (!(await casesAwaitingRetest(projectId)).has(testCaseId)) {
    await assertBuildOpen(testCase.buildId, 'test results')
  }
  // And the profile is active, as for a bug: a tester sent back to pending keeps the row.
  await assertProfileMayFile(user.id, 'test results')

  const assignment = await prisma.testCaseAssignment.findUnique({
    where: { testCaseId_testerId: { testCaseId, testerId: user.id } },
    select: { id: true },
  })
  if (!assignment) throw new ConflictError('This test case is not assigned to you')

  if (input.linkedBugId) {
    // A bug the tester may read: linking someone else's bug would hand them
    // its reference and title back through this report.
    const linked = await bugRelations(user, input.linkedBugId)
    if (linked?.bug.projectId !== projectId || !can(user, 'bug.read', linked.relations)) {
      throw new BadRequestError('That bug does not belong to this project')
    }
  }

  const report = await prisma.testReport.create({
    data: {
      testCaseId,
      buildId: testCase.buildId,
      testerId: user.id,
      result: input.result,
      notes: input.notes ?? null,
      devices: input.devices ?? null,
      browsers: input.browsers ?? null,
      linkedBugId: input.linkedBugId ?? null,
    },
  })
  onTestReportCreated(report.id) // triage regression (P4R): detached, never throws

  // The managers review it. The customer sees only approved results, so they hear when it is
  // approved (`reviewExecution`), not now (owner decision, round 9 question 9).
  const managers = await prisma.managerAssignment.findMany({
    where: { projectId, manager: STAFF_ACCOUNT },
    select: { managerId: true },
  })
  await createNotifications(
    managers.map((m) => m.managerId),
    {
      type: 'BUG_REPORTED',
      title: `A test report (${input.result.toLowerCase()}) was filed`,
      link: testReportLink(projectId, testCase.buildId),
      projectId,
    },
  )

  return report
}

/**
 * Portal-agnostic: customers get it too, and an admin path sent them to a portal they cannot
 * open. With the build: without it the page opens the default build's tab.
 */
export function testReportLink(projectId: string, buildId: string): string {
  return `/app/projects/${projectId}?section=testing&buildId=${buildId}`
}

// ─── Test reviews ────────────────────────────────────────────────────────────

export async function listTestReviews(user: Express.AuthenticatedUser, buildId: string) {
  const { projectId } = await projectIdForBuild(buildId)
  const resolved = await projectRelations(user, projectId)
  if (!resolved || !can(user, 'testcase.read', resolved.relations)) {
    throw new NotFoundError('Build')
  }
  await assertTesterOnBuild(user, resolved.relations, buildId)
  return prisma.testReview.findMany({
    where: { buildId },
    select: {
      id: true,
      summary: true,
      rating: true,
      createdAt: true,
      createdBy: { select: { id: true, firstName: true, lastName: true } },
    },
    orderBy: { createdAt: 'desc' },
  })
}

export async function createTestReview(
  user: Express.AuthenticatedUser,
  buildId: string,
  input: { summary: string; rating?: number },
) {
  const { projectId } = await projectIdForBuild(buildId)
  const resolved = await projectRelations(user, projectId)
  if (!resolved || !can(user, 'project.read', resolved.relations)) {
    throw new NotFoundError('Build')
  }
  authorize(user, 'testreview.create', resolved.relations)

  return prisma.testReview.create({
    data: {
      buildId,
      summary: input.summary,
      rating: input.rating ?? null,
      createdById: user.id,
    },
    select: {
      id: true,
      summary: true,
      rating: true,
      createdAt: true,
      createdBy: { select: { id: true, firstName: true, lastName: true } },
    },
  })
}

// ─── Summary ─────────────────────────────────────────────────────────────────

/**
 * Build-level analytics — real aggregates only, no placeholders. Every count
 * here is a `groupBy`/`count` against rows that already exist for the build,
 * so an empty build renders honest zeros rather than a fabricated chart.
 */
export async function buildSummary(user: Express.AuthenticatedUser, buildId: string) {
  const { projectId } = await projectIdForBuild(buildId)
  const resolved = await projectRelations(user, projectId)
  if (!resolved || !can(user, 'testcase.read', resolved.relations)) {
    throw new NotFoundError('Build')
  }
  await assertTesterOnBuild(user, resolved.relations, buildId)

  // Only the bugs the caller's own bug list shows: a tester's own reports
  // (plus others' where the build allows it), and for a Sub-Admin without
  // `bug.read` only their managed projects' bugs, as the project reports do.
  const bugs: Prisma.BugWhereInput = { buildId, deletedAt: null, AND: [bugScope(user)] }

  const [
    testerCount,
    bugsBySeverity,
    bugsByStatus,
    bugsByType,
    bugsByReproducibility,
    testCaseCount,
    approvedReports,
    pendingReviewCount,
    reviews,
    approvedTime,
  ] = await Promise.all([
    prisma.projectAssignment.count({
      where: {
        buildId,
        status: {
          in: [AssignmentStatus.ACCEPTED, AssignmentStatus.ACTIVE, AssignmentStatus.COMPLETED],
        },
      },
    }),
    prisma.bug.groupBy({ by: ['severity'], where: bugs, _count: true }),
    prisma.bug.groupBy({ by: ['status'], where: bugs, _count: true }),
    prisma.bug.groupBy({ by: ['type'], where: { ...bugs, type: { not: null } }, _count: true }),
    prisma.bug.groupBy({ by: ['reproducibility'], where: bugs, _count: true }),
    prisma.testCase.count({ where: { buildId, deletedAt: null } }),
    // Only approved executions count; newest first so the head per case is current.
    prisma.testReport.findMany({
      where: {
        buildId,
        reviewStatus: ExecutionReviewStatus.APPROVED,
        testCase: { deletedAt: null },
      },
      select: { testCaseId: true, result: true },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.testReport.count({
      where: {
        buildId,
        reviewStatus: ExecutionReviewStatus.PENDING,
        testCase: { deletedAt: null },
      },
    }),
    prisma.testReview.findMany({
      where: { buildId },
      select: { rating: true },
    }),
    prisma.timesheetEntry.aggregate({
      where: { buildId, status: 'APPROVED' },
      _sum: { approvedMinutes: true },
    }),
  ])

  /** The current (latest approved) result of each case, tallied by result. */
  const latestByCase = new Map<string, TestCaseResult>()
  for (const r of approvedReports) {
    if (!latestByCase.has(r.testCaseId)) latestByCase.set(r.testCaseId, r.result)
  }
  const reportsByResult = (['NOT_TESTED', 'PASS', 'FAIL', 'BLOCKED'] as const).map((result) => ({
    result,
    _count: [...latestByCase.values()].filter((v) => v === result).length,
  }))

  const tally = <Row extends { _count: number }, T extends string>(
    rows: readonly Row[],
    keys: readonly T[],
    pick: (row: Row) => T,
  ) => {
    const out = {} as Record<T, number>
    for (const k of keys) out[k] = 0
    for (const row of rows) out[pick(row)] = row._count
    return out
  }

  const ratings = reviews.map((r) => r.rating).filter((r): r is number => r !== null)
  const averageRating =
    ratings.length > 0 ? ratings.reduce((a, b) => a + b, 0) / ratings.length : null

  // A case counts as tested once it has an approved result other than "not run".
  const testedCaseCount = [...latestByCase.values()].filter((v) => v !== 'NOT_TESTED').length

  return {
    testerCount,
    bugCount: bugsByStatus.reduce((sum, r) => sum + r._count, 0),
    bugsBySeverity: tally(
      bugsBySeverity,
      ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const,
      (r) => r.severity,
    ),
    bugsByStatus: tally(
      bugsByStatus,
      [
        'NEW',
        'TRIAGED',
        'CONFIRMED',
        'IN_PROGRESS',
        'FIXED',
        'VERIFIED',
        'REOPENED',
        'REJECTED',
        'WONT_FIX',
        'DUPLICATE',
      ] as const,
      (r) => r.status,
    ),
    bugsByType: Object.fromEntries(bugsByType.map((r) => [r.type as string, r._count])),
    bugsByReproducibility: tally(
      bugsByReproducibility,
      ['ALWAYS', 'SOMETIMES', 'RARELY', 'ONCE'] as const,
      (r) => r.reproducibility,
    ),
    testCaseCount,
    testCaseCompletion:
      testCaseCount > 0 ? Math.round((testedCaseCount / testCaseCount) * 100) : null,
    testReportsByResult: tally(
      reportsByResult,
      ['NOT_TESTED', 'PASS', 'FAIL', 'BLOCKED'] as const,
      (r) => r.result,
    ),
    pendingReviewCount,
    approvedMinutes: approvedTime._sum.approvedMinutes ?? 0,
    reviewCount: reviews.length,
    averageRating,
  }
}
