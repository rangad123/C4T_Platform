import {
  type Prisma,
  ProjectStatus,
  AssignmentStatus,
  OrganisationStatus,
  OrgMemberRole,
  BugFieldType,
  BuildStatus,
  ProjectApplicationStatus,
  Role,
} from '@prisma/client'
import { PERMISSIONS } from '../../config/permissions.js'
import { prisma } from '../../lib/prisma.js'
import { NotFoundError, ForbiddenError, BadRequestError, ConflictError } from '../../lib/errors.js'
import { buildMeta, buildOrderBy, toSkipTake } from '../../lib/pagination.js'
import { isAdminSide } from '../../middleware/authorize.js'
import {
  bugScope,
  isScopedSubAdmin,
  projectScope,
  scopedOrganisationFilter,
} from '../../lib/access/scopes.js'
import { projectRelations, STAFF_ACCOUNT, type RelationSet } from '../../lib/access/relations.js'
import { briefBuilds } from '../../lib/access/build-brief.js'
import { assertNotSuspended, LIVE_TEAM_ROW, teamOwnerIds } from '../../lib/access/team.js'
import { authorize, can } from '../../lib/access/policy.js'
import { assertEmailVerified } from '../../lib/access/verification.js'
import {
  assertAssignable,
  assertMayTakeWork,
  profileMayFile,
  refreshTesterAggregates,
  ACCEPTED_BUG_STATUSES,
} from '../testers/testers.service.js'
import {
  createNotification,
  createNotifications,
  deliverySide,
} from '../notifications/notifications.service.js'
import { nextReference } from '../../lib/reference.js'
import { PROJECT_SORT_FIELDS, type ListProjectsQuery } from './projects.schema.js'

/** Statuses that let a tester actually work a build — file bugs, see it as "active". */
const ACTIVE_ASSIGNMENT_STATUSES: AssignmentStatus[] = [
  AssignmentStatus.ACCEPTED,
  AssignmentStatus.ACTIVE,
]

const projectSelect = {
  id: true,
  reference: true,
  title: true,
  summary: true,
  status: true,
  priority: true,
  platformTargets: true,
  targetCountries: true,
  targetLanguages: true,
  maxTesters: true,
  testersCanSeeOtherBugs: true,
  logoFileId: true,
  logo: { select: { id: true, originalName: true, mimeType: true } },
  startDate: true,
  endDate: true,
  submittedAt: true,
  approvedAt: true,
  completedAt: true,
  progressPercent: true,
  createdAt: true,
  updatedAt: true,
  organisation: { select: { id: true, name: true, slug: true, status: true } },
  createdBy: { select: { id: true, firstName: true, lastName: true, email: true } },
  // Withdrawn bugs are soft-deleted; the bug list leaves them out, so the count does too.
  _count: { select: { bugs: { where: { deletedAt: null } }, assignments: true, materials: true } },
} satisfies Prisma.ProjectSelect

/**
 * A file attached to a project or build must be one the caller uploaded, the
 * same rule bugs and NDAs apply. Otherwise anyone able to edit a project could
 * attach someone else's private upload (a tester's document, another
 * customer's material) by its id and then read it through the project, whose
 * readers the download check lets in. `current` is the value already stored:
 * re-saving a form that still carries it is not a new attachment, whoever
 * uploaded it.
 */
async function assertOwnUpload(
  user: Express.AuthenticatedUser,
  fileId: unknown,
  current?: string | null,
): Promise<void> {
  if (typeof fileId !== 'string' || fileId.length === 0 || fileId === current) return
  const file = await prisma.fileObject.findFirst({
    where: { id: fileId, uploadedById: user.id, isComplete: true },
    select: { id: true },
  })
  if (!file) {
    throw new BadRequestError('That upload could not be found. Upload the file again.')
  }
}

/**
 * A project or build may not end before it starts. The project create schema
 * checks this, but an edit can move only one of the two dates, so the other is
 * taken from what is stored. `stored` is null on a create. Checked only when
 * the input sets one of the dates.
 */
function assertDatesInOrder(
  input: Record<string, unknown>,
  stored: { startDate: Date | null; endDate: Date | null } | null,
): void {
  // An edit that moves neither date is not refused for dates already stored
  // out of order (builds were never checked before this).
  if (input.startDate === undefined && input.endDate === undefined) return
  const startDate = 'startDate' in input ? (input.startDate as Date | null) : stored?.startDate
  const endDate = 'endDate' in input ? (input.endDate as Date | null) : stored?.endDate
  if (startDate && endDate && endDate < startDate) {
    throw new BadRequestError('End date must be on or after the start date')
  }
}

/**
 * A tester sees who created a project by name only. The creator is customer
 * staff, and their address serves no purpose in the tester's work while letting
 * the crowd contact the client off-platform: the same reason the roster below
 * hides tester addresses from the customer. The key is omitted, not blanked.
 */
function maskCreatorForTester<T extends { createdBy: { email: string } | null }>(
  user: Express.AuthenticatedUser,
  project: T,
): T {
  if (user.role !== Role.TESTER || !project.createdBy) return project
  const { email: _omit, ...createdBy } = project.createdBy
  return { ...project, createdBy: createdBy as T['createdBy'] }
}

/** The compact shape nested inside a project read — the build switcher only needs this much. */
const buildSummarySelect = {
  id: true,
  name: true,
  isDefault: true,
  status: true,
  createdAt: true,
  // The tester page shows its "Bugs (others)" tab from this, build ?? project, as bugRelations decides.
  testersCanSeeOtherBugs: true,
} satisfies Prisma.BuildSelect

/** The full shape for Build Details / Edit Build — every field §6 of the brief asks for. */
const buildSelect = {
  id: true,
  projectId: true,
  name: true,
  isDefault: true,
  status: true,
  testType: true,
  description: true,
  appUrl: true,
  releaseNotes: true,
  instructions: true,
  specialRequirements: true,
  targetDevices: true,
  targetBrowsers: true,
  targetOperatingSystems: true,
  targetCountries: true,
  targetLanguages: true,
  maxTesters: true,
  testersCanSeeOtherBugs: true,
  startDate: true,
  endDate: true,
  bugCustomizationEnabled: true,
  /// Customer finance (round 52): shown to testers on the build.
  testerRewardMinor: true,
  rewardsCurrency: true,
  testDocumentFileId: true,
  acceptsApplications: true,
  testDocument: {
    /*
      `isComplete` so the portals can tell a downloadable document from one
      whose bytes never made it off the legacy host. 64 of the 108 test
      documents recovered from `builds.doc_id` have no file behind them.
    */
    select: { id: true, originalName: true, mimeType: true, sizeBytes: true, isComplete: true },
  },
  createdAt: true,
  updatedAt: true,
  _count: {
    select: {
      assignments: true,
      bugs: { where: { deletedAt: null } },
      materials: true,
      features: true,
      testCases: { where: { deletedAt: null } },
    },
  },
} satisfies Prisma.BuildSelect

/**
 * The bugs a project or build read counts: only those the caller's own bug list
 * shows (`bugScope`), as the build summary and the reports count. A tester on a
 * build that hides other testers' reports was told how many everyone had filed.
 */
function visibleBugCount(user: Express.AuthenticatedUser) {
  return { where: { deletedAt: null, AND: [bugScope(user)] } }
}

function projectSelectFor(user: Express.AuthenticatedUser) {
  return {
    ...projectSelect,
    _count: { select: { ...projectSelect._count.select, bugs: visibleBugCount(user) } },
  } satisfies Prisma.ProjectSelect
}

function buildSelectFor(user: Express.AuthenticatedUser) {
  return {
    ...buildSelect,
    _count: { select: { ...buildSelect._count.select, bugs: visibleBugCount(user) } },
  } satisfies Prisma.BuildSelect
}

/**
 * Resolves which build a read or write should be scoped to.
 *
 * `requested` is untrusted input (a query param or a form field) — it must
 * belong to `projectId` or it is rejected outright, so one project's build id
 * can never be used to reach into another project's rows. Omitting it falls
 * back to the project's `isDefault` build, which is what makes every
 * existing caller that has never heard of builds (the tester portal, an
 * older integration) keep working unchanged after this migration.
 *
 * Exported for `bugs.service.ts`'s `createBug` — one build-resolution rule,
 * not two.
 */
export async function resolveBuildId(
  projectId: string,
  requested?: string | null,
): Promise<string> {
  if (requested) {
    const build = await prisma.build.findFirst({
      where: { id: requested, projectId, deletedAt: null },
      select: { id: true },
    })
    if (!build) throw new BadRequestError('That build does not belong to this project')
    return build.id
  }

  const fallback = await prisma.build.findFirst({
    where: { projectId, deletedAt: null },
    orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    select: { id: true },
  })
  // Every project gets its default build at creation time (see `createProject`)
  // — reaching this means the data is in a state the app never produces.
  if (!fallback) throw new NotFoundError('Build')
  return fallback.id
}

/**
 * Valid status transitions (§2.2 Project Management).
 * Encoded rather than free-form so the Admin UI and the API agree, and so an
 * accidental jump from DRAFT straight to COMPLETED is impossible.
 */
const STATUS_TRANSITIONS: Record<ProjectStatus, ProjectStatus[]> = {
  DRAFT: ['SUBMITTED', 'CANCELLED'],
  SUBMITTED: ['APPROVED', 'DRAFT', 'CANCELLED'],
  APPROVED: ['IN_PROGRESS', 'PAUSED', 'CANCELLED'],
  IN_PROGRESS: ['PAUSED', 'COMPLETED', 'CANCELLED'],
  PAUSED: ['IN_PROGRESS', 'CANCELLED'],
  COMPLETED: ['IN_PROGRESS'], // reopening is allowed
  CANCELLED: [],
}

/**
 * The statuses in which testing is actually running, so bugs may be filed.
 *
 * This started as a deny-list that refused DRAFT, COMPLETED and CANCELLED,
 * which left two holes: PAUSED took reports despite being deliberately
 * halted, and SUBMITTED took reports against scope nobody had agreed to yet.
 * Stated as an allow-list instead, both close, and a status added to the enum
 * later is closed until someone decides otherwise.
 *
 * APPROVED is deliberately included: scope is agreed and the delivery team
 * onboards testers there before flipping to IN_PROGRESS.
 *
 * This is NOT the rule for adding testers to the roster — see
 * `OPEN_FOR_ROSTERING`, which is wider on purpose. Sharing one list between
 * the two was a mistake: it made a draft project impossible to staff.
 */
const OPEN_FOR_WORK: readonly ProjectStatus[] = [ProjectStatus.APPROVED, ProjectStatus.IN_PROGRESS]

/**
 * The statuses in which a project can still take testers onto its roster.
 *
 * Deliberately wider than `OPEN_FOR_WORK`, because building the crowd and
 * doing the testing are not the same act. Lining testers up while the scope
 * is still being written is normal — they are invited, they accept, and the
 * work starts when the project goes live. Refusing that made a draft project
 * impossible to staff, which is the wrong end to fix.
 *
 * What stays refused is a project nobody should be joining any more: PAUSED,
 * because it has been deliberately halted; COMPLETED and CANCELLED, because
 * they are over. Still an allow-list, so a status added later is closed until
 * someone decides otherwise.
 */
const OPEN_FOR_ROSTERING: readonly ProjectStatus[] = [
  ProjectStatus.DRAFT,
  ProjectStatus.SUBMITTED,
  ProjectStatus.APPROVED,
  ProjectStatus.IN_PROGRESS,
]

/**
 * Whether a project is live enough to take testers and bug reports.
 *
 * Takes a plain string so callers holding a status off a `select` do not each
 * have to import the Prisma enum to ask.
 */
export function isProjectOpenForWork(status: string): boolean {
  return (OPEN_FOR_WORK as readonly string[]).includes(status)
}

/**
 * A closed build is done: no new bugs, test results or testers (owner decisions).
 * Work on bugs already filed and logging hours go on. Staff reopen it by changing the build's status.
 */
export async function assertBuildOpen(
  buildId: string,
  what: string,
  next = 'If you still have something to report, message the project team.',
  db: Prisma.TransactionClient = prisma,
): Promise<void> {
  const build = await db.build.findUniqueOrThrow({
    where: { id: buildId },
    select: { status: true },
  })
  if (build.status === BuildStatus.CLOSED) {
    throw new ConflictError(`This build is closed, so it takes no new ${what}. ${next}`)
  }
}

const REOPEN_FIRST = 'Change its status to reopen it first.'

/** Whether testers can still be added to this project's roster. */
export function isProjectOpenForRostering(status: string): boolean {
  return (OPEN_FOR_ROSTERING as readonly string[]).includes(status)
}

/**
 * Builds the WHERE clause that scopes a project query to what the caller may
 * see. This is the single place project visibility is decided:
 *   ADMIN / SUB_ADMIN — everything
 *   CUSTOMER          — projects belonging to their organisations
 *   TESTER            — only projects they are assigned to
 */
/**
 * Kept as a named export because stats and communication both compose it into
 * their own queries. The implementation now lives in lib/access/scopes.ts so
 * there is exactly one definition of project visibility in the codebase.
 */
export const visibilityFilter = projectScope

export async function assertProjectAccess(
  user: Express.AuthenticatedUser,
  projectId: string,
): Promise<void> {
  const resolved = await projectRelations(user, projectId)
  if (!resolved || !can(user, 'project.read', resolved.relations)) {
    throw new NotFoundError('Project')
  }
}

/**
 * Gate for changing a project's roster. The route's `project.assign` check
 * says the caller may assign testers somewhere; this says THIS project, so a
 * Sub-Admin held to `project.scope_to_assigned` can staff only the projects
 * they manage.
 */
export async function assertMayAssignTesters(
  user: Express.AuthenticatedUser,
  projectId: string,
): Promise<void> {
  const resolved = await projectRelations(user, projectId)
  if (!resolved) throw new NotFoundError('Project')
  authorize(user, 'project.assign_testers', resolved.relations)
}

export async function listProjects(user: Express.AuthenticatedUser, query: ListProjectsQuery) {
  const where: Prisma.ProjectWhereInput = {
    deletedAt: null,
    // AND, never spread: `testerId` below sets `assignments`, the tester scope's own key.
    AND: [visibilityFilter(user)],
    ...(query.status ? { status: query.status } : {}),
    ...(query.priority ? { priority: query.priority } : {}),
    ...(query.organisationId ? { organisationId: query.organisationId } : {}),
    ...(query.testerId
      ? {
          assignments: {
            some: {
              // Testers never see each other (`project.read_team`): a tester
              // names only themselves here, or another tester's id would say
              // which of the caller's projects that tester is on.
              testerId:
                user.role === Role.TESTER && query.testerId !== user.id
                  ? '__no_access__'
                  : query.testerId,
              // Absent = "ever assigned", the work-history reading this filter
              // was built for. See `testerAssignmentStatus` in the schema.
              ...(query.testerAssignmentStatus?.length
                ? { status: { in: query.testerAssignmentStatus } }
                : {}),
            },
          },
        }
      : {}),
    ...(query.search
      ? {
          OR: [
            { title: { contains: query.search, mode: 'insensitive' } },
            { reference: { contains: query.search, mode: 'insensitive' } },
            { summary: { contains: query.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  }

  const [items, total] = await Promise.all([
    prisma.project.findMany({
      where,
      select: projectSelectFor(user),
      orderBy: buildOrderBy(query.sort, query.order, PROJECT_SORT_FIELDS, 'createdAt'),
      ...toSkipTake(query),
    }),
    prisma.project.count({ where }),
  ])

  /**
   * `_count.assignments` on `projectSelect` is a literal roster-row count —
   * left as-is, since "how many invitations exist" is a real number in its
   * own right. The "Testers" column on the list wants PEOPLE, though: a
   * tester on two builds of one project must count once there, matching
   * every other headcount on the platform — see `testerHeadcounts`.
   */
  const distinctTesterCountByProject = await testerHeadcounts(items.map((p) => p.id))

  return {
    items: items.map((p) => ({
      ...maskCreatorForTester(user, p),
      distinctTesterCount: distinctTesterCountByProject.get(p.id) ?? 0,
    })),
    meta: buildMeta(query, total),
  }
}

/** Statuses that hand a tester's seat back — they count toward no headcount. */
const SEAT_RELEASED: AssignmentStatus[] = [AssignmentStatus.DECLINED, AssignmentStatus.REMOVED]

/**
 * Rows that hold a seat on a build: not declined or removed, and the account is
 * still open and still a tester's. Anyone else's row gives them no access.
 */
const HOLDS_BUILD_SEAT = {
  status: { notIn: SEAT_RELEASED },
  tester: { deletedAt: null, role: Role.TESTER },
} satisfies Prisma.ProjectAssignmentWhereInput

/**
 * Rows that hold a seat under the project's tester cap: as above, and on a live
 * build. A build that was archived hands its seats back (owner decision, round 8
 * question 12).
 */
const HOLDS_PROJECT_SEAT = {
  ...HOLDS_BUILD_SEAT,
  build: { deletedAt: null },
} satisfies Prisma.ProjectAssignmentWhereInput

/**
 * People on each project: distinct testers on any live build, leaving out anyone
 * who declined, was removed or is no longer a tester. The same count `maxTesters` is enforced
 * against in `assignTesters`, so a page showing "3 / 5" agrees with what the
 * next invitation is allowed to do.
 */
async function testerHeadcounts(projectIds: string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  if (projectIds.length === 0) return counts
  const pairs = await prisma.projectAssignment.groupBy({
    by: ['projectId', 'testerId'],
    where: { projectId: { in: projectIds }, ...HOLDS_PROJECT_SEAT },
  })
  for (const pair of pairs) counts.set(pair.projectId, (counts.get(pair.projectId) ?? 0) + 1)
  return counts
}

/**
 * Project detail, shaped by the caller's relationship to it.
 *
 * Three separate decisions, each its own policy action rather than a role check:
 *
 *   project.read_brief    the instructions and materials. An INVITED tester is
 *                         excluded — enough to decide, not the confidential scope.
 *   project.read_team     who else is working on it. Testers never see each other.
 *   project.read_contacts named people to raise a question with. An active
 *                         tester gets names and roles, never billing detail.
 */
export async function getProject(
  user: Express.AuthenticatedUser,
  id: string,
  requestedBuildId?: string,
) {
  const resolved = await projectRelations(user, id)
  if (!resolved || !can(user, 'project.read', resolved.relations)) {
    throw new NotFoundError('Project')
  }

  const { relations } = resolved
  const seesBrief = can(user, 'project.read_brief', relations)
  const seesTeam = can(user, 'project.read_team', relations)
  const seesContacts = can(user, 'project.read_contacts', relations)

  const project = await prisma.project.findFirst({
    where: { id, deletedAt: null },
    select: {
      ...projectSelectFor(user),
      instructions: true,
      builds: {
        where: { deletedAt: null },
        select: buildSummarySelect,
        orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
      },
      materials: {
        select: {
          id: true,
          buildId: true,
          title: true,
          description: true,
          url: true,
          fileId: true,
          createdAt: true,
          /*
            `isComplete` so a caller can tell a downloadable material from one
            whose bytes never made it off the legacy host — 53 of these point
            at a file that is not in the bucket, and only this flag separates
            them from the rest.
          */
          file: {
            select: {
              id: true,
              originalName: true,
              mimeType: true,
              sizeBytes: true,
              isComplete: true,
            },
          },
        },
      },
      assignments: {
        // Rows on an archived build are left out, so a tester is never landed on
        // a build that is gone or shown an invitation the API refuses to answer.
        where: { build: { deletedAt: null } },
        select: {
          buildId: true,
          status: true,
          invitedAt: true,
          respondedAt: true,
          completedAt: true,
          notes: true,
          /**
           * What this tester was asked to cover. Returned so the roster can
           * show it — a configuration written at invite time and never
           * displayed anywhere would be a column nobody can act on.
           */
          assignedDevice: {
            select: { id: true, type: true, manufacturer: true, model: true, osName: true },
          },
          assignedBrowser: {
            select: {
              id: true,
              browser: { select: { name: true } },
              browserVersion: { select: { version: true } },
            },
          },
          tester: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true,
              // The roster is a list of people; a list of people shows faces.
              avatarFileId: true,
              testerProfile: { select: { id: true, ratingAverage: true, countryCode: true } },
            },
          },
        },
      },
      managers: {
        select: {
          assignedAt: true,
          manager: {
            select: { id: true, firstName: true, lastName: true, email: true, role: true },
          },
        },
      },
    },
  })

  if (!project) throw new NotFoundError('Project')

  // Fetched unscoped by build (Prisma can't apply a build filter here AND
  // still let the tester branch below choose among ALL of their own rows)
  // and filtered in JS instead, per branch, right below.
  const myAssignments = project.assignments.filter((a) => a.tester.id === user.id)

  // A tester can now hold a `ProjectAssignment` on more than one build of
  // this project, so — like admin/manager/customer — they DO have a real
  // "active build" choice, just constrained to builds they actually hold a
  // row on: an unrecognised or absent `?buildId=` falls back to their most
  // relevant row (an active one first, else a pending invitation, else
  // whatever they have), never to a build they aren't on.
  const activeBuildId = seesTeam
    ? await resolveBuildId(id, requestedBuildId)
    : myAssignments.length > 0
      ? (myAssignments.find((a) => a.buildId === requestedBuildId)?.buildId ??
        myAssignments.find((a) => ACTIVE_ASSIGNMENT_STATUSES.includes(a.status))?.buildId ??
        myAssignments.find((a) => a.status === AssignmentStatus.INVITED)?.buildId ??
        myAssignments[0]!.buildId)
      : await resolveBuildId(id)

  const myAssignment = myAssignments.find((a) => a.buildId === activeBuildId) ?? null

  // Being active on SOME build grants the `bug.create` relation
  // project-wide (see `projectRelations`), but filing must still target
  // the build the tester is actually active on — the one selected here.
  // And the project must be open for work: `createBug` refuses a paused,
  // completed or unapproved one, so offering the button there led to a
  // report form that could never be filed.
  // And the tester's profile is active: `createBug` and test results refuse
  // a tester sent back to pending, who still holds the row.
  const mayReport =
    isProjectOpenForWork(project.status) &&
    can(user, 'bug.create', relations) &&
    myAssignment !== null &&
    ACTIVE_ASSIGNMENT_STATUSES.includes(myAssignment.status) &&
    (await profileMayFile(user.id))
  const buildClosed =
    project.builds.find((b) => b.id === activeBuildId)?.status === BuildStatus.CLOSED

  const contacts = seesContacts
    ? await projectContacts(id, project.organisation.id, {
        // A tester gets names and roles so they know who to ask; the customer
        // side gets email addresses too.
        includeEmail: seesTeam,
      })
    : []

  return {
    ...maskCreatorForTester(user, project),
    distinctTesterCount: (await testerHeadcounts([id])).get(id) ?? 0,
    activeBuildId,
    instructions: seesBrief ? project.instructions : null,
    // Materials are the active build's brief, which a tester reads only on a build they are on.
    materials: (await briefBuilds(user, id, relations))(activeBuildId)
      ? project.materials.filter((m) => m.buildId === activeBuildId)
      : [],
    /**
     * A tester sees only their OWN row for the active build, never the rest
     * of the crowd — matching `assignments`' shape for team-side callers,
     * which is likewise scoped to the active build's roster, not the whole
     * project's.
     *
     * The roster is stripped of tester email addresses for anyone who is not
     * admin-side. A customer needs to know WHO is on their build — name,
     * country, rating — but a direct address serves no purpose in the product
     * and lets a client contact the crowd off-platform. This mirrors
     * `projectContacts` below, which already gates email by audience for the
     * same reason, and the bug CSV export, which does the same.
     */
    assignments: (seesTeam
      ? project.assignments.filter((a) => a.buildId === activeBuildId)
      : myAssignment
        ? [myAssignment]
        : []
    ).map((a) => {
      if (isAdminSide(user)) return a
      // Omit the key rather than blanking it, so no caller can mistake an
      // empty string for a real address.
      const { email: _omit, ...tester } = a.tester
      return { ...a, tester }
    }),
    // Every build THIS tester holds a row on — project-wide, not just the
    // active one — so the frontend can render a build switcher (and a
    // pending-invitation banner per build) without a second round trip.
    // Empty for team-side callers, who already see every tester's build in
    // `assignments` above and have their own `builds` list to switch with.
    myAssignments: seesTeam
      ? []
      : myAssignments.map((a) => ({ buildId: a.buildId, status: a.status })),
    managers: seesTeam ? project.managers : [],
    contacts,
    capabilities: {
      canReadBrief: seesBrief,
      canUpdate: can(user, 'project.update', relations),
      canChangeStatus: can(user, 'project.change_status', relations),
      canAssignTesters: can(user, 'project.assign_testers', relations),
      canManageMaterials: can(user, 'project.manage_materials', relations),
      // Writing test cases and scenarios and handing cases out: what those writes check, which is
      // not the right to staff the project.
      canManageTestCases: can(user, 'testcase.manage', relations),
      // Inviting a teammate from the project page is an organisation invitation.
      canInviteTeam:
        can(user, 'organisation.manage_members', relations) &&
        (isAdminSide(user) || project.organisation.status !== OrganisationStatus.SUSPENDED),
      canReportBug: mayReport && !buildClosed,
      // A test case the team asked to have run again still takes a result on a closed build.
      canReportRetest: mayReport,
      myAssignmentStatus: myAssignment?.status ?? null,
    },
  }
}

/**
 * Named people an assigned tester can legitimately reach: the organisation's
 * owners and the project's managers. Not the full member list, and never the
 * organisation's billing or account profile.
 */
async function projectContacts(
  projectId: string,
  organisationId: string,
  options: { includeEmail: boolean },
) {
  const [owners, managers] = await Promise.all([
    prisma.organisationMember.findMany({
      // Only owners still on the team: a row left on a closed account or a tester is nobody to ask.
      where: { organisationId, orgRole: OrgMemberRole.OWNER, ...LIVE_TEAM_ROW },
      select: {
        user: { select: { id: true, firstName: true, lastName: true, email: true, role: true } },
      },
    }),
    prisma.managerAssignment.findMany({
      where: { projectId, manager: STAFF_ACCOUNT },
      select: {
        manager: { select: { id: true, firstName: true, lastName: true, email: true, role: true } },
      },
    }),
  ])

  const shape = (
    person: { id: string; firstName: string | null; lastName: string | null; email: string },
    kind: 'customer' | 'manager',
  ) => ({
    id: person.id,
    firstName: person.firstName,
    lastName: person.lastName,
    kind,
    ...(options.includeEmail ? { email: person.email } : {}),
  })

  return [
    ...owners.map((o) => shape(o.user, 'customer' as const)),
    ...managers.map((m) => shape(m.manager, 'manager' as const)),
  ]
}

/** Resolves which organisation a new project belongs to, and checks the caller may use it. */
async function resolveOrganisationId(
  user: Express.AuthenticatedUser,
  requested?: string,
): Promise<string> {
  if (isAdminSide(user)) {
    if (!requested) throw new BadRequestError('organisationId is required')
    // A Sub-Admin held to their assigned projects creates projects only for
    // those projects' organisations (owner decision 48, round 9); any other
    // is a 404, the same as one that does not exist, as on the organisation
    // pages.
    const org = await prisma.organisation.findFirst({
      where: { id: requested, deletedAt: null, ...scopedOrganisationFilter(user) },
      select: { id: true },
    })
    if (!org && isScopedSubAdmin(user)) throw new NotFoundError('Organisation')
    if (!org) throw new BadRequestError('Organisation does not exist')
    return org.id
  }

  const memberships = await prisma.organisationMember.findMany({
    where: { userId: user.id, organisation: { deletedAt: null } },
    select: { organisationId: true },
  })
  if (memberships.length === 0) {
    throw new ForbiddenError('You do not belong to an organisation')
  }
  if (requested) {
    if (!memberships.some((m) => m.organisationId === requested)) {
      throw new ForbiddenError('You do not belong to that organisation')
    }
    return requested
  }
  if (memberships.length > 1) {
    throw new BadRequestError('You belong to several organisations — specify organisationId')
  }
  return memberships[0]!.organisationId
}

export async function createProject(
  user: Express.AuthenticatedUser,
  input: Record<string, unknown> & { organisationId?: string },
) {
  // Creating a project is the actual commitment to a paid engagement on this
  // platform — there is no separate "payment" step anywhere to gate instead.
  // Only the customer path is checked; an Admin/Sub-Admin creating a project
  // on someone's behalf is unaffected.
  if (user.role === Role.CUSTOMER) await assertEmailVerified(user.id)

  // As the admin form asks, and as `project.create` in the policy table says.
  if (user.role === Role.SUB_ADMIN && !user.permissions.includes(PERMISSIONS.PROJECT_WRITE)) {
    throw new ForbiddenError(`Missing required permission: ${PERMISSIONS.PROJECT_WRITE}`)
  }

  const organisationId = await resolveOrganisationId(user, input.organisationId)
  if (!isAdminSide(user)) await assertNotSuspended(organisationId)
  const { organisationId: _drop, ...data } = input

  /**
   * A logo that no longer resolves must not sink the whole project.
   *
   * `logoFileId` is a foreign key, so a stale or half-finished upload made
   * Postgres reject the INSERT, which surfaced as a flat "Malformed database
   * query" 400 — and the wizard turned that into "try again in a moment",
   * advice that could never work. Checking it here turns an opaque failure
   * into a sentence naming the one field at fault.
   */
  /**
   * The logo is attached through its RELATION, never as a scalar id.
   *
   * `logoFileId` is the column behind `logo`, and this create already uses
   * the relation form for organisation and createdBy — so Prisma types the
   * whole argument as `ProjectCreateInput`, where the scalar simply is not a
   * field. Spreading it in made Prisma reject the call as malformed, which
   * the error handler reported as "Malformed database query". The `as` cast
   * is what let it compile: it silenced the one check that would have caught
   * this at build time.
   *
   * The effect was that creating a project with a logo NEVER worked, and
   * said nothing useful about why.
   */
  const { logoFileId, ...rest } = data as Record<string, unknown> & { logoFileId?: unknown }
  const logoId = typeof logoFileId === 'string' && logoFileId.length > 0 ? logoFileId : null

  if (logoId) {
    const logo = await prisma.fileObject.findFirst({
      where: { id: logoId, isComplete: true, uploadedById: user.id },
      select: { id: true },
    })
    if (!logo) {
      throw new BadRequestError(
        'That logo upload could not be found. Upload it again, or continue without one.',
      )
    }
  }

  const project = await prisma.project.create({
    data: {
      ...(rest as Prisma.ProjectCreateInput),
      reference: await nextReference('project'),
      organisation: { connect: { id: organisationId } },
      createdBy: { connect: { id: user.id } },
      ...(logoId ? { logo: { connect: { id: logoId } } } : {}),
      status: ProjectStatus.DRAFT,
      // Every project gets one build the moment it exists, so a caller that
      // never opens the build switcher (the tester portal, a bug report, an
      // older integration) always has a `buildId` to fall back to.
      builds: { create: { name: 'Original build', isDefault: true } },
      // A staff creator manages the project.
      // Others can be added from the Managers section; a customer is never one.
      ...(isAdminSide(user)
        ? { managers: { create: { manager: { connect: { id: user.id } } } } }
        : {}),
    },
    select: projectSelectFor(user),
  })

  return project
}

function isPlatformSideOf(relations: RelationSet): boolean {
  return (
    relations.has('platform:admin') ||
    relations.has('platform:subadmin') ||
    relations.has('project:manager')
  )
}

/**
 * A customer reshapes a project, and its builds, only while it is a draft or awaiting approval. Once the
 * project is live the delivery team owns those details: a customer changing a running build's status,
 * instructions, tester cap or bug visibility, or removing the build, would change the work under testers
 * already on it. The feature list and the extra bug questions lock with them: removing a question also
 * deletes the answers testers gave. Adding a new build and adding documents stay open
 * (owner decision, round 7 question 8).
 */
function assertCustomerMayReshape(status: string): void {
  if (status !== ProjectStatus.DRAFT && status !== ProjectStatus.SUBMITTED) {
    throw new ForbiddenError('This project can no longer be edited. Contact your account manager.')
  }
}

export async function updateProject(
  user: Express.AuthenticatedUser,
  id: string,
  input: Record<string, unknown>,
) {
  const resolved = await projectRelations(user, id)
  if (!resolved || !can(user, 'project.read', resolved.relations)) {
    throw new NotFoundError('Project')
  }
  authorize(user, 'project.update', resolved.relations)

  const { relations, project } = resolved
  const isPlatformSide = isPlatformSideOf(relations)

  // A customer may only reshape the project while it is still a draft.
  if (!isPlatformSide) {
    assertCustomerMayReshape(project.status)
    // progressPercent is maintained by the delivery team, not the customer.
    delete input.progressPercent
  }

  const stored = await prisma.project.findUnique({
    where: { id },
    select: { logoFileId: true, startDate: true, endDate: true },
  })
  if ('logoFileId' in input) {
    await assertOwnUpload(user, input.logoFileId, stored?.logoFileId)
  }

  assertDatesInOrder(input, stored)

  return prisma.project.update({
    where: { id },
    data: input,
    select: projectSelectFor(user),
  })
}

export async function changeStatus(
  user: Express.AuthenticatedUser,
  id: string,
  status: ProjectStatus,
) {
  const resolved = await projectRelations(user, id)
  if (!resolved || !can(user, 'project.read', resolved.relations)) {
    throw new NotFoundError('Project')
  }
  authorize(user, 'project.change_status', resolved.relations)

  const { relations } = resolved
  const project = await prisma.project.findFirstOrThrow({
    where: { id, deletedAt: null },
    select: { id: true, status: true, title: true, organisationId: true },
  })

  const allowed = STATUS_TRANSITIONS[project.status]
  if (!allowed.includes(status)) {
    throw new ConflictError(
      `Cannot move a project from ${project.status} to ${status}. Allowed: ${allowed.join(', ') || 'none'}`,
    )
  }

  /**
   * What a customer may do to their own project's status.
   *
   * Both moves are from DRAFT, and that is the whole rule: a draft is the
   * customer's own unsubmitted work. Nobody has been asked to approve it, no
   * tester has been rostered, and no delivery commitment exists — so both
   * sending it on and abandoning it are theirs to decide.
   *
   * Everything past DRAFT is the delivery team's call. Approving your own
   * project would be meaningless, and cancelling one that testers are already
   * working on is a conversation, not a button.
   */
  const isPlatformSide =
    relations.has('platform:admin') ||
    relations.has('platform:subadmin') ||
    relations.has('project:manager')

  if (!isPlatformSide) {
    const fromDraft = project.status === ProjectStatus.DRAFT
    const customerMayMove =
      fromDraft && (status === ProjectStatus.SUBMITTED || status === ProjectStatus.CANCELLED)
    if (!customerMayMove) {
      throw new ForbiddenError('Only the delivery team can make that status change')
    }
    // Dropping a draft stays open to a suspended organisation.
    if (status === ProjectStatus.SUBMITTED) await assertNotSuspended(project.organisationId)
  }

  /*
    Written only if the status is still the one the checks above read. Two moves
    at once (a customer submitting and cancelling a draft in two tabs, or two
    admins approving and cancelling) both passed the checks against the same
    status, and the later write won: a CANCELLED project, which has no way out,
    came back as SUBMITTED, and both sides were told both things.
  */
  const moved = await prisma.project.updateMany({
    where: { id, status: project.status, deletedAt: null },
    data: {
      status,
      ...(status === ProjectStatus.SUBMITTED ? { submittedAt: new Date() } : {}),
      ...(status === ProjectStatus.APPROVED ? { approvedAt: new Date() } : {}),
      /**
       * Reopening a completed project — clear `completedAt` so the column is
       * honest, and take `progressPercent` back off 100 so the timeline
       * indicator does not stay pinned there.
       *
       * ZERO, NOT NULL. `progress_percent` is `Int @default(0)` and NOT NULL,
       * so writing null was a NOT NULL violation the moment anyone reopened
       * anything. It typechecked only because this object was cast to
       * `ProjectUncheckedUpdateInput`; the cast turned out to be load-bearing
       * for nothing else and is gone. Every project on this platform is
       * currently COMPLETED, and COMPLETED → IN_PROGRESS is the only move it
       * has, so this sat on the path of the only status change available.
       */
      ...(project.status === ProjectStatus.COMPLETED && status !== ProjectStatus.COMPLETED
        ? { completedAt: null, progressPercent: 0 }
        : {}),
      ...(status === ProjectStatus.COMPLETED
        ? { completedAt: new Date(), progressPercent: 100 }
        : {}),
    },
  })
  if (moved.count === 0) {
    throw new ConflictError(
      'This project changed status while you were looking at it. Refresh the page and try again.',
    )
  }
  // Nothing leads out of CANCELLED, so an invitation or application still open could never be
  // accepted. Closed without a notice, as archiving does.
  if (status === ProjectStatus.CANCELLED) {
    const now = new Date()
    await prisma.$transaction([
      prisma.projectAssignment.updateMany({
        where: { projectId: id, status: AssignmentStatus.INVITED },
        data: { status: AssignmentStatus.REMOVED, removedAt: now },
      }),
      prisma.projectApplication.updateMany({
        where: { projectId: id, status: ProjectApplicationStatus.PENDING },
        data: {
          status: ProjectApplicationStatus.WITHDRAWN,
          decisionNote: 'This project was cancelled, so the application was closed.',
          decidedAt: now,
        },
      }),
    ])
  }
  const updated = await prisma.project.findUniqueOrThrow({
    where: { id },
    select: projectSelectFor(user),
  })

  // Tell the assigned testers and the customer's owners. A row on an archived build grants
  // nothing (owner decision, round 9 question 19), so its tester is not told: the link would 404.
  const [assignments, owners] = await Promise.all([
    prisma.projectAssignment.findMany({
      where: {
        projectId: id,
        status: { in: [AssignmentStatus.ACCEPTED, AssignmentStatus.ACTIVE] },
        build: { deletedAt: null },
      },
      select: { testerId: true },
    }),
    teamOwnerIds(project.organisationId),
  ])

  // Not the person who made the change: a customer submitting their own
  // draft was told (and emailed) that it is now submitted.
  await createNotifications(
    [...assignments.map((a) => a.testerId), ...owners].filter((userId) => userId !== user.id),
    {
      type: 'PROJECT_STATUS_CHANGED',
      title: `Project "${project.title}" is now ${status.toLowerCase().replace('_', ' ')}`,
      link: `/app/projects/${id}`,
    },
  )

  // A submitted project waits for the delivery side to approve it: tell them (owner decision,
  // round 8 question 21).
  if (status === ProjectStatus.SUBMITTED) {
    const approvers = await deliverySide(id, PERMISSIONS.PROJECT_WRITE)
    await createNotifications(
      approvers.filter((userId) => userId !== user.id),
      {
        type: 'PROJECT_STATUS_CHANGED',
        title: `Project "${project.title}" was submitted for approval`,
        link: `/app/projects/${id}`,
      },
    )
  }

  return updated
}

/**
 * `project.delete` names no project, so the route alone let a Sub-Admin held
 * to their assigned projects (or without `project.read`) archive anyone's.
 * The project must be one the caller can see (`projectScope`), else 404.
 */
export async function archiveProject(user: Express.AuthenticatedUser, id: string) {
  const project = await prisma.project.findFirst({
    where: { id, deletedAt: null, ...visibilityFilter(user) },
    select: { id: true },
  })
  if (!project) throw new NotFoundError('Project')

  const [archived] = await prisma.$transaction((db) => archiveProjects(db, { id }))
  if (!archived) throw new NotFoundError('Project')
  return archived
}

/** What archiving a project does, to every open project matching `where` (archiving its organisation uses it too). */
export async function archiveProjects(
  db: Prisma.TransactionClient,
  where: Prisma.ProjectWhereInput,
) {
  const now = new Date()
  const archived = await db.project.updateManyAndReturn({
    where: { AND: [where, { deletedAt: null }] },
    data: { deletedAt: now, status: ProjectStatus.CANCELLED },
    select: { id: true, status: true, deletedAt: true },
  })
  // As for an archived build: applications still waiting are closed, with a note the tester
  // sees on Apply, and nobody named as the decider (owner decision, round 9 question 45).
  await db.projectApplication.updateMany({
    where: {
      projectId: { in: archived.map((p) => p.id) },
      status: ProjectApplicationStatus.PENDING,
    },
    data: {
      status: ProjectApplicationStatus.WITHDRAWN,
      decisionNote: 'This project was archived, so the application was closed.',
      decidedAt: now,
    },
  })
  return archived
}

// ─── Materials (§2.3 "testing instructions, scope, and materials") ───────────

export async function addMaterial(
  user: Express.AuthenticatedUser,
  projectId: string,
  input: { title: string; description?: string; fileId?: string; url?: string; buildId?: string },
) {
  const resolved = await projectRelations(user, projectId)
  if (!resolved || !can(user, 'project.read', resolved.relations)) {
    throw new NotFoundError('Project')
  }
  authorize(user, 'project.manage_materials', resolved.relations)
  await assertOwnUpload(user, input.fileId)

  const buildId = await resolveBuildId(projectId, input.buildId)

  return prisma.projectMaterial.create({
    data: {
      projectId,
      buildId,
      title: input.title,
      description: input.description ?? null,
      fileId: input.fileId ?? null,
      url: input.url ?? null,
    },
  })
}

export async function removeMaterial(
  user: Express.AuthenticatedUser,
  projectId: string,
  materialId: string,
) {
  const resolved = await projectRelations(user, projectId)
  if (!resolved || !can(user, 'project.read', resolved.relations)) {
    throw new NotFoundError('Project')
  }
  authorize(user, 'project.manage_materials', resolved.relations)

  const material = await prisma.projectMaterial.findFirst({
    where: { id: materialId, projectId },
    select: { id: true },
  })
  if (!material) throw new NotFoundError('Material')

  await prisma.projectMaterial.delete({ where: { id: materialId } })
}

// ─── Features (§2.2 Build Settings "Feature Lists") ──────────────────────────

export async function listFeatures(
  user: Express.AuthenticatedUser,
  projectId: string,
  requestedBuildId?: string,
) {
  const resolved = await projectRelations(user, projectId)
  if (!resolved || !can(user, 'project.read', resolved.relations)) {
    throw new NotFoundError('Project')
  }
  const buildId = await resolveBuildId(projectId, requestedBuildId)
  return prisma.feature.findMany({
    where: { projectId, buildId },
    select: {
      id: true,
      name: true,
      createdAt: true,
      _count: { select: { bugs: visibleBugCount(user) } },
    },
    orderBy: { name: 'asc' },
  })
}

export async function addFeature(
  user: Express.AuthenticatedUser,
  projectId: string,
  name: string,
  requestedBuildId?: string,
) {
  const resolved = await projectRelations(user, projectId)
  if (!resolved || !can(user, 'project.read', resolved.relations)) {
    throw new NotFoundError('Project')
  }
  authorize(user, 'project.manage_materials', resolved.relations)
  if (!isPlatformSideOf(resolved.relations)) assertCustomerMayReshape(resolved.project.status)

  const buildId = await resolveBuildId(projectId, requestedBuildId)

  const existing = await prisma.feature.findUnique({
    where: { buildId_name: { buildId, name } },
    select: { id: true },
  })
  if (existing) throw new ConflictError('A feature with this name already exists on this build')

  return prisma.feature.create({
    data: { projectId, buildId, name },
    select: { id: true, name: true, createdAt: true },
  })
}

// ─── Custom bug fields (§37-39 of the client brief) ──────────────────────────

const customFieldSelect = {
  id: true,
  name: true,
  type: true,
  options: true,
  isRequired: true,
  position: true,
  createdAt: true,
  _count: { select: { values: true } },
} satisfies Prisma.BugCustomFieldSelect

/** Types whose answer is chosen from `options` rather than typed. */
const CHOICE_TYPES: BugFieldType[] = [
  BugFieldType.SELECT,
  BugFieldType.RADIO,
  BugFieldType.CHECKBOX,
]

/**
 * The extra questions this build's bug form asks.
 *
 * Readable by anyone who can read the project — a tester needs them to fill
 * the form in, the customer to read the answers back.
 */
export async function listBugCustomFields(
  user: Express.AuthenticatedUser,
  projectId: string,
  requestedBuildId?: string,
) {
  const resolved = await projectRelations(user, projectId)
  if (!resolved || !can(user, 'project.read', resolved.relations)) {
    throw new NotFoundError('Project')
  }
  const buildId = await resolveBuildId(projectId, requestedBuildId)
  return prisma.bugCustomField.findMany({
    where: { buildId },
    select: customFieldSelect,
    orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
  })
}

export async function addBugCustomField(
  user: Express.AuthenticatedUser,
  projectId: string,
  input: {
    name: string
    type: BugFieldType
    options?: string[]
    isRequired?: boolean
    buildId?: string
  },
) {
  const resolved = await projectRelations(user, projectId)
  if (!resolved || !can(user, 'project.read', resolved.relations)) {
    throw new NotFoundError('Project')
  }
  authorize(user, 'project.manage_materials', resolved.relations)
  if (!isPlatformSideOf(resolved.relations)) assertCustomerMayReshape(resolved.project.status)

  const buildId = await resolveBuildId(projectId, input.buildId)

  /**
   * A choice field with no options is a question a tester cannot answer, so
   * it is refused rather than stored. Conversely options on a free-text field
   * would never be rendered, so they are dropped rather than silently kept.
   */
  const isChoice = CHOICE_TYPES.includes(input.type)
  const options = isChoice ? (input.options ?? []).map((o) => o.trim()).filter(Boolean) : []
  if (isChoice && options.length === 0) {
    throw new BadRequestError('This field type needs at least one option')
  }
  if (new Set(options).size !== options.length) {
    throw new BadRequestError('Options must be different from each other')
  }

  const existing = await prisma.bugCustomField.findUnique({
    where: { buildId_name: { buildId, name: input.name } },
    select: { id: true },
  })
  if (existing) throw new ConflictError('A field with this name already exists on this build')

  // Append. `position` is only a render order, so the next integer is enough.
  const last = await prisma.bugCustomField.findFirst({
    where: { buildId },
    select: { position: true },
    orderBy: { position: 'desc' },
  })

  return prisma.bugCustomField.create({
    data: {
      buildId,
      name: input.name,
      type: input.type,
      options,
      isRequired: input.isRequired ?? false,
      position: (last?.position ?? -1) + 1,
    },
    select: customFieldSelect,
  })
}

/**
 * Removes a field definition.
 *
 * The answers go with it (`onDelete: Cascade` on `BugCustomValue.field`), and
 * that is the honest behaviour: a value has no meaning without the question,
 * and keeping orphaned strings would show up in reports as unlabelled data.
 * The count of affected answers is returned so the UI can warn first.
 */
export async function removeBugCustomField(
  user: Express.AuthenticatedUser,
  projectId: string,
  fieldId: string,
) {
  const resolved = await projectRelations(user, projectId)
  if (!resolved || !can(user, 'project.read', resolved.relations)) {
    throw new NotFoundError('Project')
  }
  authorize(user, 'project.manage_materials', resolved.relations)
  if (!isPlatformSideOf(resolved.relations)) assertCustomerMayReshape(resolved.project.status)

  const field = await prisma.bugCustomField.findFirst({
    where: { id: fieldId, build: { projectId } },
    select: { id: true, _count: { select: { values: true } } },
  })
  if (!field) throw new NotFoundError('Field')

  await prisma.bugCustomField.delete({ where: { id: field.id } })
  return { id: field.id, removedAnswers: field._count.values }
}

export async function removeFeature(
  user: Express.AuthenticatedUser,
  projectId: string,
  featureId: string,
) {
  const resolved = await projectRelations(user, projectId)
  if (!resolved || !can(user, 'project.read', resolved.relations)) {
    throw new NotFoundError('Project')
  }
  authorize(user, 'project.manage_materials', resolved.relations)
  if (!isPlatformSideOf(resolved.relations)) assertCustomerMayReshape(resolved.project.status)

  const feature = await prisma.feature.findFirst({
    where: { id: featureId, projectId },
    select: { id: true },
  })
  if (!feature) throw new NotFoundError('Feature')

  // Bugs tagged with this feature keep their bug — `featureId` just goes null
  // (onDelete: SetNull on Bug.feature) rather than losing the report.
  await prisma.feature.delete({ where: { id: featureId } })
}

// ─── Assignments (§2.2 Project Management → assign testers) ──────────────────

export interface AssignmentConfiguration {
  testerId: string
  deviceId?: string | null
  browserId?: string | null
}

/**
 * Resolves what each tester was asked to cover, refusing anything they do not
 * own.
 *
 * THE OWNERSHIP CHECK IS THE POINT. `deviceId` and `browserId` arrive from a
 * client, and both tables are global — every tester's handsets live in
 * `tester_devices`. Writing them unchecked would let a crafted request pin
 * one tester's assignment to another tester's phone, which is both nonsense
 * on the roster and a quiet read of someone else's asset list.
 *
 * One query per table for the whole batch rather than per tester: a hundred
 * testers is one round trip, not two hundred.
 */
async function resolveAssignmentConfigurations(
  configurations: AssignmentConfiguration[] | undefined,
): Promise<Map<string, { deviceId: string | null; browserId: string | null }>> {
  const resolved = new Map<string, { deviceId: string | null; browserId: string | null }>()
  if (!configurations || configurations.length === 0) return resolved

  const deviceIds = configurations.map((c) => c.deviceId).filter((v): v is string => Boolean(v))
  const browserIds = configurations.map((c) => c.browserId).filter((v): v is string => Boolean(v))

  const [devices, browsers] = await Promise.all([
    deviceIds.length > 0
      ? prisma.testerDevice.findMany({
          where: { id: { in: deviceIds } },
          select: { id: true, testerProfile: { select: { userId: true } } },
        })
      : Promise.resolve([]),
    browserIds.length > 0
      ? prisma.testerBrowser.findMany({
          where: { id: { in: browserIds } },
          select: { id: true, testerProfile: { select: { userId: true } } },
        })
      : Promise.resolve([]),
  ])

  const deviceOwner = new Map(devices.map((d) => [d.id, d.testerProfile.userId]))
  const browserOwner = new Map(browsers.map((b) => [b.id, b.testerProfile.userId]))

  for (const config of configurations) {
    if (config.deviceId && deviceOwner.get(config.deviceId) !== config.testerId) {
      throw new BadRequestError('That device does not belong to the tester it was chosen for')
    }
    if (config.browserId && browserOwner.get(config.browserId) !== config.testerId) {
      throw new BadRequestError('That browser does not belong to the tester it was chosen for')
    }
    resolved.set(config.testerId, {
      deviceId: config.deviceId ?? null,
      browserId: config.browserId ?? null,
    })
  }

  return resolved
}

/**
 * Refuses when taking `testerIds` onto the project would exceed `maxTesters`.
 *
 * Maximum testers counts PEOPLE on the project, not roster rows — a tester
 * already on one build who joins another does not consume a second seat.
 * Who holds one is `HOLDS_PROJECT_SEAT`. A tester coming back from
 * REMOVED/DECLINED needs a seat again, which is why both inviting and the
 * roster status change call this.
 *
 * Guarded on `newSeatsNeeded > 0`: someone already holding a seat draws down
 * nothing, even if the roster is over cap for unrelated reasons.
 */
async function assertSeatsFor(
  db: Prisma.TransactionClient,
  projectId: string,
  maxTesters: number | null,
  testerIds: readonly string[],
  buildId: string,
): Promise<void> {
  if (testerIds.length === 0) return
  await assertBuildSeatsFor(db, buildId, testerIds)
  if (maxTesters === null) return
  const currentlyOnRoster = await db.projectAssignment.findMany({
    where: { projectId, ...HOLDS_PROJECT_SEAT },
    select: { testerId: true },
    distinct: ['testerId'],
  })
  const occupiedSeats = new Set(currentlyOnRoster.map((r) => r.testerId))
  const newSeatsNeeded = testerIds.filter((id) => !occupiedSeats.has(id)).length
  const remaining = maxTesters - occupiedSeats.size
  if (newSeatsNeeded > 0 && newSeatsNeeded > remaining) {
    throw new ConflictError(
      remaining <= 0
        ? `This project is already at its limit of ${maxTesters} tester${maxTesters === 1 ? '' : 's'}.`
        : `Only ${remaining} more tester${remaining === 1 ? '' : 's'} can be added — this project is capped at ${maxTesters}.`,
    )
  }
}

/**
 * The build's own cap (`Build.maxTesters`, "Null defers to the project").
 * The customer sets it on the build form and the admin page shows it, so it
 * has to hold. A tester has one row per build, so this counts rows on the
 * build that still hold a seat.
 */
async function assertBuildSeatsFor(
  db: Prisma.TransactionClient,
  buildId: string,
  testerIds: readonly string[],
): Promise<void> {
  const build = await db.build.findUnique({
    where: { id: buildId },
    select: { maxTesters: true },
  })
  const cap = build?.maxTesters ?? null
  if (cap === null) return
  const seated = await db.projectAssignment.findMany({
    where: { buildId, ...HOLDS_BUILD_SEAT },
    select: { testerId: true },
  })
  const onBuild = new Set(seated.map((row) => row.testerId))
  const newSeatsNeeded = testerIds.filter((id) => !onBuild.has(id)).length
  const remaining = cap - onBuild.size
  if (newSeatsNeeded > 0 && newSeatsNeeded > remaining) {
    throw new ConflictError(
      remaining <= 0
        ? `This build is already at its limit of ${cap} tester${cap === 1 ? '' : 's'}.`
        : `Only ${remaining} more tester${remaining === 1 ? '' : 's'} can be added — this build is capped at ${cap}.`,
    )
  }
}

/**
 * The seat count and the write that takes a seat have to be one step: the admin bulk update sends four
 * PATCHes at once, and without this each one counted the same free seats before any of them wrote, so a
 * project capped at 5 with 4 seated ended at 8. Held until the transaction ends.
 */
async function lockProjectSeats(db: Prisma.TransactionClient, projectId: string): Promise<void> {
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`project-seats:${projectId}`}))`
}

export async function assignTesters(
  projectId: string,
  testerIds: string[],
  notes?: string,
  requestedBuildId?: string,
  configurations?: AssignmentConfiguration[],
  /** The tester asked for this (an accepted application): no invitation to answer. */
  accepted = false,
) {
  const initialStatus = accepted ? AssignmentStatus.ACCEPTED : AssignmentStatus.INVITED
  const project = await prisma.project.findFirst({
    where: { id: projectId, deletedAt: null },
    select: { id: true, title: true, status: true, maxTesters: true },
  })
  if (!project) throw new NotFoundError('Project')
  // The rostering gate, not the working one (see OPEN_FOR_ROSTERING): a draft
  // can be staffed before it goes live. a661b28 added the wider list but left
  // this call on the narrow one, so drafts still could not be staffed.
  if (!isProjectOpenForRostering(project.status)) {
    throw new ConflictError('Testers cannot be added to a paused, completed or cancelled project')
  }

  const buildId = await resolveBuildId(projectId, requestedBuildId)
  await assertBuildOpen(buildId, 'testers', REOPEN_FIRST)

  // Validate every tester before writing any of them, so a partial batch never
  // half-applies.
  const unique = [...new Set(testerIds)]
  for (const testerId of unique) {
    await assertAssignable(testerId)
  }

  /**
   * Resolved before the write, so a configuration naming someone else's
   * device fails the whole batch rather than inviting half of it and then
   * throwing — the same all-or-nothing the tester validation above gives.
   */
  const configured = await resolveAssignmentConfigurations(configurations)

  /**
   * A tester keeps one roster row per (project, BUILD) — see the schema
   * comment on `ProjectAssignment.buildId` — so someone already on THIS build
   * gets no second row, while someone on a different build of this project is
   * untouched: they can hold both.
   *
   * ── RE-INVITING SOMEONE WHO DECLINED OR WAS REMOVED
   *
   * Those two statuses are spent, not live: both are excluded from the
   * `maxTesters` count, and neither gives the tester any access. Until now
   * they were lumped in with "already assigned" and silently skipped, so a
   * tester who declined in error, or was taken off and needed back, could
   * never be invited again — the unique constraint forbids a second row and
   * nothing revived the first. Reviving is the only shape this can take.
   *
   * A live row (INVITED, ACCEPTED, ACTIVE, COMPLETED) is still skipped:
   * re-inviting someone who is already working on the build would reset
   * their standing for no reason.
   *
   * Reading the roster, counting the seats and taking them is one transaction
   * under the project's seat lock, so two calls at once cannot both see the
   * same free seat (see lockProjectSeats).
   */
  const { toCreate, toRevive, acceptIds, blocked, invitedTesterIds } = await prisma.$transaction(
    async (tx) => {
      await lockProjectSeats(tx, projectId)
      const existing = await tx.projectAssignment.findMany({
        where: { projectId, buildId, testerId: { in: unique } },
        select: { id: true, testerId: true, status: true },
      })

      const REVIVABLE: AssignmentStatus[] = [AssignmentStatus.DECLINED, AssignmentStatus.REMOVED]
      const revivable = existing.filter((e) => REVIVABLE.includes(e.status))
      /**
       * An accepted application from a tester who was meanwhile invited to the same build: they asked for the
       * work, so the invitation is answered for them. Before, the row was skipped as "already on the build", the
       * application read ACCEPTED, and the tester stayed INVITED with no notice that anything had happened.
       */
      const toAcceptInvite = accepted
        ? existing.filter((e) => e.status === AssignmentStatus.INVITED)
        : []
      const acceptIds = new Set(toAcceptInvite.map((e) => e.testerId))
      const blocking = existing.filter(
        (e) => !REVIVABLE.includes(e.status) && !acceptIds.has(e.testerId),
      )

      const blocked = new Set(blocking.map((e) => e.testerId))
      const toRevive = revivable.filter((e) => unique.includes(e.testerId))
      const reviveIds = new Set(toRevive.map((e) => e.testerId))
      const toCreate = unique.filter(
        (id) => !blocked.has(id) && !reviveIds.has(id) && !acceptIds.has(id),
      )

      /** Everyone who ends up invited by this call, however they got there. */
      const invitedTesterIds = [...toCreate, ...toRevive.map((e) => e.testerId)]

      await assertSeatsFor(tx, projectId, project.maxTesters, invitedTesterIds, buildId)

      /**
       * Creating and reviving in one transaction.
       *
       * Both are the same act from the reader's side — "invite these people" —
       * so a batch that half-applies would leave a roster nobody asked for. The
       * notifications go out afterwards, outside the transaction, because a
       * notification failing is not a reason to un-invite anyone.
       */
      if (toCreate.length > 0) {
        await tx.projectAssignment.createMany({
          data: toCreate.map((testerId) => ({
            projectId,
            buildId,
            testerId,
            status: initialStatus,
            ...(accepted ? { respondedAt: new Date() } : {}),
            notes: notes ?? null,
            assignedDeviceId: configured.get(testerId)?.deviceId ?? null,
            assignedBrowserId: configured.get(testerId)?.browserId ?? null,
          })),
        })
      }
      // An invited row already holds its seat, so the cap above has nothing to add for it.
      for (const row of toAcceptInvite) {
        await tx.projectAssignment.update({
          where: { id: row.id },
          data: { status: AssignmentStatus.ACCEPTED, respondedAt: new Date() },
        })
      }
      /**
       * A revival is a fresh invitation on the row that already exists, so
       * every trace of the previous outcome is cleared: `respondedAt` and
       * `removedAt` described a decision that no longer stands, and leaving
       * them would make the row read as both newly invited and already
       * declined. `invitedAt` moves to now for the same reason — the tester's
       * "invited" date is the one they are being asked about.
       */
      for (const row of toRevive) {
        await tx.projectAssignment.update({
          where: { id: row.id },
          data: {
            status: initialStatus,
            invitedAt: new Date(),
            respondedAt: accepted ? new Date() : null,
            removedAt: null,
            completedAt: null,
            ...(notes ? { notes } : {}),
            assignedDeviceId: configured.get(row.testerId)?.deviceId ?? null,
            assignedBrowserId: configured.get(row.testerId)?.browserId ?? null,
          },
        })
      }
      return { toCreate, toRevive, acceptIds, blocked, invitedTesterIds }
    },
  )

  if (toCreate.length > 0 || toRevive.length > 0 || acceptIds.size > 0) {
    /*
      A revived row may have been COMPLETED a moment ago, and is INVITED now,
      so that tester's completed-project count has just gone down. Only the
      revived ones need recounting — a brand new invitation cannot have been
      counted yet.
    */
    for (const row of toRevive) {
      await refreshTesterAggregates(row.testerId)
    }

    await createNotifications([...invitedTesterIds, ...acceptIds], {
      type: 'PROJECT_ASSIGNED',
      title: accepted
        ? `Your application to test "${project.title}" was accepted`
        : `You have been invited to test "${project.title}"`,
      body: notes,
      // Carries the build so a tester invited onto two builds of the same
      // project gets two notifications that actually land on the right one,
      // rather than both pointing at whichever build the project defaults
      // to.
      link: `/app/tester/projects/${projectId}?buildId=${buildId}`,
    })
  }

  return {
    invited: toCreate.length,
    /**
     * Reported separately from `invited` because the two read differently to
     * whoever pressed the button: "3 invited" and "3 invited, 1 brought back"
     * are different facts, and a revived tester is one the reader had
     * previously taken off or been turned down by.
     */
    reinvited: toRevive.length,
    /** Only genuinely untouched rows — someone already live on this build. */
    skipped: blocked.size,
    assignments: await prisma.projectAssignment.findMany({
      where: { projectId, buildId },
      select: {
        buildId: true,
        status: true,
        invitedAt: true,
        respondedAt: true,
        tester: { select: { id: true, firstName: true, lastName: true, email: true } },
      },
    }),
  }
}

/**
 * §2.3 — a tester accepts or declines their invitation to a specific build.
 *
 * `buildId` is required now that a tester can hold more than one row on the
 * same project: `(projectId, testerId)` alone no longer names a single
 * invitation to answer.
 */
export async function respondToAssignment(
  testerId: string,
  projectId: string,
  buildId: string,
  response: 'ACCEPTED' | 'DECLINED',
  notes?: string,
) {
  const assignment = await prisma.projectAssignment.findFirst({
    // A deleted project or build has no invitation left to answer.
    where: {
      projectId,
      buildId,
      testerId,
      project: { deletedAt: null },
      build: { deletedAt: null },
    },
    select: {
      id: true,
      status: true,
      project: { select: { title: true, status: true } },
      build: { select: { status: true } },
    },
  })
  if (!assignment) throw new NotFoundError('Assignment')
  if (assignment.status !== AssignmentStatus.INVITED) {
    throw new ConflictError(`You have already responded to this invitation (${assignment.status})`)
  }
  /*
    Accepting joins the roster, so it needs the gate inviting needs: a paused,
    completed or cancelled project takes nobody on. Otherwise a tester accepts
    a cancelled project and reads as having worked on it (ratings, badges,
    headcounts). Declining is always allowed.
  */
  if (
    response === AssignmentStatus.ACCEPTED &&
    !isProjectOpenForRostering(assignment.project.status)
  ) {
    throw new BadRequestError(
      'This project is paused, completed or cancelled, so it is not taking testers now',
    )
  }
  if (response === AssignmentStatus.ACCEPTED && assignment.build.status === BuildStatus.CLOSED) {
    throw new BadRequestError('This build is closed, so it is not taking testers now')
  }
  if (response === AssignmentStatus.ACCEPTED) await assertMayTakeWork(testerId)

  /*
    The tester's note goes to the project's managers with the answer, as the form
    says. It used to be written over the row's `notes`, which hold what the
    inviter asked of the tester, so the note reached nobody and the inviter's
    instructions vanished from the tester's own page.
  */
  /*
    Written only while the row is still INVITED, under the seat lock the
    admin-side writes take: an admin removing the tester at the same moment
    wins, and the answer is refused as already settled instead of writing
    ACCEPTED over REMOVED.
  */
  const updated = await prisma.$transaction(async (tx) => {
    await lockProjectSeats(tx, projectId)
    const { count } = await tx.projectAssignment.updateMany({
      where: { id: assignment.id, status: AssignmentStatus.INVITED },
      data: { status: response, respondedAt: new Date() },
    })
    const row = await tx.projectAssignment.findUniqueOrThrow({ where: { id: assignment.id } })
    if (count === 0) {
      throw new ConflictError(`You have already responded to this invitation (${row.status})`)
    }
    return row
  })

  // The managers who staff the project, or whoever can staff it when it has none (owner
  // decision). Not the customer: the note is between the two.
  await createNotifications(await deliverySide(projectId, PERMISSIONS.PROJECT_ASSIGN), {
    type: 'PROJECT_ASSIGNED',
    title: `A tester ${response === AssignmentStatus.ACCEPTED ? 'accepted' : 'declined'} "${assignment.project.title}"`,
    body: notes,
    link: `/app/projects/${projectId}`,
  })

  return updated
}

/**
 * Admin-side change to an assignment: activate, complete or remove a tester
 * FROM ONE BUILD. `buildId` is required for the same reason it is on
 * `respondToAssignment` — the tester may hold several rows on this project.
 */
export async function updateAssignment(
  projectId: string,
  buildId: string,
  testerId: string,
  status: AssignmentStatus,
  notes?: string,
) {
  /**
   * The stamps below track the status, in BOTH directions.
   *
   * They used to be set on the way in and never cleared, so a tester taken
   * off a build and then put back kept a `removedAt` while reading as
   * ACCEPTED — a row that says it was removed at a timestamp and is currently
   * active. Anything reporting on either field had to know to ignore it,
   * which is the kind of thing nothing ever remembers to do.
   *
   * The seat check and the write run under the project's seat lock (see
   * lockProjectSeats), so parallel PATCHes from the bulk update cannot all
   * take the last seat.
   */
  const { updated, revived, title } = await prisma.$transaction(async (tx) => {
    await lockProjectSeats(tx, projectId)
    const assignment = await tx.projectAssignment.findFirst({
      where: { projectId, buildId, testerId },
      select: {
        id: true,
        status: true,
        project: { select: { title: true, status: true, maxTesters: true } },
      },
    })
    if (!assignment) throw new NotFoundError('Assignment')

    /*
      Bringing back a tester who declined or was removed puts them on the roster
      again, so it passes the same checks as inviting them: the project still
      takes testers, the tester can still be assigned, and there is a seat. The
      bulk update offers every status, so without this a REMOVED tester could be
      set ACTIVE on a full project, or a suspended one put back to work.
    */
    const revived = SEAT_RELEASED.includes(assignment.status) && !SEAT_RELEASED.includes(status)
    /*
      Moving an invitation on to ACCEPTED or ACTIVE answers it for the tester, so it takes the
      checks the tester's own acceptance takes (`respondToAssignment`): a paused, completed or
      cancelled project takes nobody on, and a tester suspended or sent back to pending since
      the invitation cannot be put to work. The seat is already held.
    */
    const answersInvitation =
      assignment.status === AssignmentStatus.INVITED && ACTIVE_ASSIGNMENT_STATUSES.includes(status)
    if (revived || answersInvitation) {
      if (!isProjectOpenForRostering(assignment.project.status)) {
        throw new ConflictError(
          'Testers cannot be added to a paused, completed or cancelled project',
        )
      }
      await assertBuildOpen(buildId, 'testers', REOPEN_FIRST, tx)
      await assertAssignable(testerId, tx)
    }
    if (revived) {
      await assertSeatsFor(tx, projectId, assignment.project.maxTesters, [testerId], buildId)
    }

    const now = new Date()
    const updated = await tx.projectAssignment.update({
      where: { id: assignment.id },
      data: {
        status,
        ...(notes ? { notes } : {}),
        completedAt: status === AssignmentStatus.COMPLETED ? now : null,
        removedAt: status === AssignmentStatus.REMOVED ? now : null,
        /*
          Put back as INVITED is a fresh invitation, as when the invite panel
          revives the row: dated now and not yet answered. Otherwise the tester
          was asked again with the old decline's date still showing as answered.
        */
        ...(revived && status === AssignmentStatus.INVITED
          ? { invitedAt: now, respondedAt: null }
          : {}),
      },
    })
    return { updated, revived, title: assignment.project.title }
  })

  // Brought back onto the build: the tester is told, as an invitation tells them.
  if (revived) {
    await createNotification({
      userId: testerId,
      type: 'PROJECT_ASSIGNED',
      title:
        status === AssignmentStatus.INVITED
          ? `You have been invited to test "${title}"`
          : `You have been added back to "${title}"`,
      body: notes,
      link: `/app/tester/projects/${projectId}?buildId=${buildId}`,
    })
  }

  /**
   * `projectsCompletedCount` is denormalised onto the tester profile, and
   * this is the only place it can change: it counts distinct projects with a
   * COMPLETED assignment, so marking one complete — or taking that status
   * away again — moves it.
   *
   * It used to be refreshed only after bug and rating writes, which meant a
   * tester's dashboard kept whatever figure the last bug they filed happened
   * to leave behind. Completing their work did not move it, and un-completing
   * it did not either.
   */
  await refreshTesterAggregates(testerId)

  return updated
}

/** §2.3 — projects available to, or assigned to, the calling tester. */
export async function listMyAssignments(
  testerId: string,
  query: { page: number; limit: number; status?: AssignmentStatus[] },
) {
  const where: Prisma.ProjectAssignmentWhereInput = {
    testerId,
    project: { deletedAt: null },
    // An archived build is gone like an archived project: its invitation can no
    // longer be answered and nothing can be filed or logged against it.
    build: { deletedAt: null },
    ...(query.status?.length ? { status: { in: query.status } } : {}),
  }

  const [items, total] = await Promise.all([
    prisma.projectAssignment.findMany({
      where,
      select: {
        status: true,
        invitedAt: true,
        respondedAt: true,
        completedAt: true,
        notes: true,
        build: { select: { id: true, name: true, status: true } },
        project: {
          select: {
            id: true,
            reference: true,
            title: true,
            summary: true,
            status: true,
            priority: true,
            startDate: true,
            endDate: true,
            platformTargets: true,
            organisation: { select: { id: true, name: true } },
            // The application-under-test logo — the tester list renders it
            // the same way the customer's own project list does.
            logo: { select: { id: true } },
          },
        },
      },
      orderBy: { invitedAt: 'desc' },
      ...toSkipTake(query),
    }),
    prisma.projectAssignment.count({ where }),
  ])

  /**
   * What the tester actually did on each BUILD, for the work-history view.
   *
   * Grouped by (projectId, buildId) rather than projectId alone — a tester
   * can now hold two assignment rows on the same project, and without the
   * build in the key both rows would show the SAME project-wide total,
   * reading as double-counting rather than two builds' real, different
   * counts.
   *
   * Two grouped counts rather than a per-row subquery: one round trip each
   * regardless of how many assignments come back, instead of 2N. Both are
   * scoped to `reportedById: testerId`, so this can only ever count the
   * caller's own bugs — a tester never learns how many defects anyone else
   * filed.
   *
   * "Accepted" reuses `ACCEPTED_BUG_STATUSES` from the testers service, which
   * is what the profile header's own counter uses.
   */
  const projectIds = items.map((a) => a.project.id)
  const [reported, accepted] = projectIds.length
    ? await Promise.all([
        prisma.bug.groupBy({
          by: ['projectId', 'buildId'],
          where: { reportedById: testerId, deletedAt: null, projectId: { in: projectIds } },
          _count: { _all: true },
        }),
        prisma.bug.groupBy({
          by: ['projectId', 'buildId'],
          where: {
            reportedById: testerId,
            deletedAt: null,
            projectId: { in: projectIds },
            status: { in: ACCEPTED_BUG_STATUSES },
          },
          _count: { _all: true },
        }),
      ])
    : [[], []]

  const key = (projectId: string, buildId: string): string => `${projectId}:${buildId}`
  const reportedBy = new Map(reported.map((r) => [key(r.projectId, r.buildId), r._count._all]))
  const acceptedBy = new Map(accepted.map((r) => [key(r.projectId, r.buildId), r._count._all]))

  return {
    items: items.map((a) => ({
      ...a,
      bugsReported: reportedBy.get(key(a.project.id, a.build.id)) ?? 0,
      bugsAccepted: acceptedBy.get(key(a.project.id, a.build.id)) ?? 0,
    })),
    meta: buildMeta(query, total),
  }
}

// ─── Builds (§6-9 of the platform UX brief — a project may span several) ─────
//
// Build management rides on `project.update` — the same permission that gates
// "Edit the brief" — because adding, renaming or retiring a build reshapes
// the project's own structure, not its testers/materials/bugs content.

export async function listBuilds(user: Express.AuthenticatedUser, projectId: string) {
  const resolved = await projectRelations(user, projectId)
  if (!resolved || !can(user, 'project.read', resolved.relations)) {
    throw new NotFoundError('Project')
  }
  const builds = await prisma.build.findMany({
    where: { projectId, deletedAt: null },
    select: buildSelectFor(user),
    orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
  })
  const seesBrief = await briefBuilds(user, projectId, resolved.relations)
  return builds.map((build) => withoutBriefUnless(seesBrief(build.id), build))
}

/**
 * A build's brief — the app link, instructions, scope notes, release notes and
 * test document — is `project.read_brief`, exactly like the project's own
 * instructions and materials in `getProject`, and for a tester only on a build
 * they are on (`briefBuilds`). An invited tester still sees the build's name,
 * window, targets and reward: enough to decide, not the scope.
 */
function withoutBriefUnless<T extends Prisma.BuildGetPayload<{ select: typeof buildSelect }>>(
  seesBrief: boolean,
  build: T,
): T {
  if (seesBrief) return build
  return {
    ...build,
    appUrl: null,
    instructions: null,
    specialRequirements: null,
    releaseNotes: null,
    testDocumentFileId: null,
    testDocument: null,
  }
}

export async function getBuild(
  user: Express.AuthenticatedUser,
  projectId: string,
  buildId: string,
) {
  const resolved = await projectRelations(user, projectId)
  if (!resolved || !can(user, 'project.read', resolved.relations)) {
    throw new NotFoundError('Project')
  }
  const build = await prisma.build.findFirst({
    where: { id: buildId, projectId, deletedAt: null },
    select: buildSelectFor(user),
  })
  if (!build) throw new NotFoundError('Build')
  const seesBrief = await briefBuilds(user, projectId, resolved.relations)
  return {
    ...withoutBriefUnless(seesBrief(build.id), build),
    capabilities: { canUpdate: can(user, 'project.update', resolved.relations) },
  }
}

/**
 * Creates a build with whatever details the caller supplied.
 *
 * `input` carries the same fields as an edit, `name` included. Taking them
 * all here is what lets a create be one write: callers previously had to POST
 * a name and then PATCH the rest, and a failure between the two left a build
 * with no details behind a client that had already moved on.
 */
export async function createBuild(
  user: Express.AuthenticatedUser,
  projectId: string,
  input: Record<string, unknown> & { name: string },
) {
  const resolved = await projectRelations(user, projectId)
  if (!resolved || !can(user, 'project.read', resolved.relations)) {
    throw new NotFoundError('Project')
  }
  authorize(user, 'project.update', resolved.relations)

  const existing = await prisma.build.findFirst({
    where: { projectId, name: input.name, deletedAt: null },
    select: { id: true },
  })
  if (existing) throw new ConflictError('A build with this name already exists on this project')
  await assertOwnUpload(user, input.testDocumentFileId)
  assertDatesInOrder(input, null)

  return prisma.build.create({
    data: { ...input, projectId },
    select: buildSelectFor(user),
  })
}

/**
 * Full Build Details edit — name plus every field §6 of the platform UX
 * brief lists (test type, dates, app URL, test document, countries,
 * OS/browsers, instructions, special requirements, bug visibility, max
 * testers). `input` is whatever subset of those the caller sent; only a
 * rename touches the uniqueness check.
 */
export async function updateBuild(
  user: Express.AuthenticatedUser,
  projectId: string,
  buildId: string,
  input: Record<string, unknown> & { name?: string },
) {
  const resolved = await projectRelations(user, projectId)
  if (!resolved || !can(user, 'project.read', resolved.relations)) {
    throw new NotFoundError('Project')
  }
  authorize(user, 'project.update', resolved.relations)
  if (!isPlatformSideOf(resolved.relations)) assertCustomerMayReshape(resolved.project.status)

  const build = await prisma.build.findFirst({
    where: { id: buildId, projectId, deletedAt: null },
    select: { id: true, testDocumentFileId: true, startDate: true, endDate: true },
  })
  if (!build) throw new NotFoundError('Build')
  await assertOwnUpload(user, input.testDocumentFileId, build.testDocumentFileId)
  assertDatesInOrder(input, build)

  if (input.name) {
    const clash = await prisma.build.findFirst({
      where: { projectId, name: input.name, deletedAt: null, id: { not: buildId } },
      select: { id: true },
    })
    if (clash) throw new ConflictError('A build with this name already exists on this project')
  }

  return prisma.build.update({ where: { id: buildId }, data: input, select: buildSelectFor(user) })
}

/**
 * Duplicate a build's own configuration onto a new build of the same
 * project — §7 "Copy Build". API only: no page offers it. Copies the
 * descriptive fields (test type, targets, instructions, …) and the Feature
 * list, since those define what the NEW build tests. Does NOT copy the dates
 * or the client's own bug questions and their on/off switch, so set those on
 * the copy. Deliberately does NOT copy testers, bugs, materials, test
 * cases/reports/reviews or payment records — those are history that belongs to
 * the build that produced them, not a template to hand the copy a head start on.
 */
export async function copyBuild(
  user: Express.AuthenticatedUser,
  projectId: string,
  buildId: string,
) {
  const resolved = await projectRelations(user, projectId)
  if (!resolved || !can(user, 'project.read', resolved.relations)) {
    throw new NotFoundError('Project')
  }
  authorize(user, 'project.update', resolved.relations)

  const source = await prisma.build.findFirst({
    where: { id: buildId, projectId, deletedAt: null },
    select: buildSelectFor(user),
  })
  if (!source) throw new NotFoundError('Build')

  const existingNames = new Set(
    (
      await prisma.build.findMany({ where: { projectId, deletedAt: null }, select: { name: true } })
    ).map((b) => b.name),
  )
  let name = `${source.name} (copy)`
  let suffix = 2
  while (existingNames.has(name)) {
    name = `${source.name} (copy ${suffix})`
    suffix += 1
  }

  const features = await prisma.feature.findMany({ where: { buildId }, select: { name: true } })

  /**
   * One transaction, because a copy is one thing to the user.
   *
   * The build and its features were previously written separately. A failure
   * between them left a build carrying the source's settings but none of its
   * features — a half-copy that looks complete, since nothing on screen says
   * how many features there should have been.
   */
  return prisma.$transaction(async (tx) => {
    const copy = await tx.build.create({
      data: {
        projectId,
        name,
        isDefault: false,
        status: 'NEW',
        testType: source.testType,
        description: source.description,
        appUrl: source.appUrl,
        releaseNotes: source.releaseNotes,
        instructions: source.instructions,
        specialRequirements: source.specialRequirements,
        targetDevices: source.targetDevices,
        targetBrowsers: source.targetBrowsers,
        targetOperatingSystems: source.targetOperatingSystems,
        targetCountries: source.targetCountries,
        targetLanguages: source.targetLanguages,
        maxTesters: source.maxTesters,
        testersCanSeeOtherBugs: source.testersCanSeeOtherBugs,
        testDocumentFileId: source.testDocumentFileId,
      },
      select: buildSelectFor(user),
    })

    if (features.length === 0) return copy

    await tx.feature.createMany({
      data: features.map((f) => ({ projectId, buildId: copy.id, name: f.name })),
    })
    // `copy`'s `_count.features` was snapshotted before the createMany above —
    // re-read so the response the caller sees matches what actually happened.
    return tx.build.findUniqueOrThrow({ where: { id: copy.id }, select: buildSelectFor(user) })
  })
}

/**
 * Soft-delete a build. Refused for the default build, and refused for the
 * last remaining one — every project must always have somewhere for its
 * testers/materials/features/bugs to point, and the default build is what
 * every build-unaware caller falls back to.
 */
export async function archiveBuild(
  user: Express.AuthenticatedUser,
  projectId: string,
  buildId: string,
) {
  const resolved = await projectRelations(user, projectId)
  if (!resolved || !can(user, 'project.read', resolved.relations)) {
    throw new NotFoundError('Project')
  }
  authorize(user, 'project.update', resolved.relations)
  // Removing a build on a live project changes the work under its testers, as editing one does
  // (owner decision, round 8 question 13).
  if (!isPlatformSideOf(resolved.relations)) assertCustomerMayReshape(resolved.project.status)

  const build = await prisma.build.findFirst({
    where: { id: buildId, projectId, deletedAt: null },
    select: { id: true, isDefault: true },
  })
  if (!build) throw new NotFoundError('Build')
  if (build.isDefault) throw new ConflictError('The default build cannot be removed')

  const remaining = await prisma.build.count({ where: { projectId, deletedAt: null } })
  if (remaining <= 1) throw new ConflictError('A project must keep at least one build')

  const now = new Date()
  const [archived] = await prisma.$transaction([
    prisma.build.update({
      where: { id: buildId },
      data: { deletedAt: now },
      select: { id: true, deletedAt: true },
    }),
    // Applications still waiting could never be accepted ("That build does not
    // belong to this project") and sat in the queue for good. Closed, with a
    // note the tester sees on Apply (owner decision, round 9 question 21).
    prisma.projectApplication.updateMany({
      where: { buildId, status: ProjectApplicationStatus.PENDING },
      data: {
        status: ProjectApplicationStatus.WITHDRAWN,
        decisionNote: 'This build was archived, so the application was closed.',
        decidedAt: now,
      },
    }),
  ])
  return archived
}
