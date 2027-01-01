import { AssignmentStatus, OrgMemberRole, Role, type Prisma } from '@prisma/client'
import { prisma } from '../prisma.js'

/**
 * Relationship resolution — the factual half of access control.
 *
 * Role alone cannot answer "may this tester read this bug?". The answer depends
 * on whether they reported it, whether they are still assigned to its project,
 * and whether that assignment was accepted. Those are RELATIONSHIPS, and this
 * module is the only place that computes them.
 *
 * `policy.ts` turns a relation set into a yes/no. `scopes.ts` turns the same
 * relationships into Prisma filters for list endpoints. Keeping the three
 * separate stops the "can I see one" and "which can I see" answers drifting
 * apart, which is the classic way authorisation bugs get shipped.
 */

export type Relation =
  // Platform-level
  | 'platform:admin'
  | 'platform:subadmin'
  // Organisation
  | 'org:owner'
  | 'org:member'
  // Project
  | 'project:manager'
  | 'project:customer'
  | 'project:tester_invited'
  | 'project:tester_active'
  | 'project:tester_past'
  // Bug
  | 'bug:reporter'
  | 'bug:customer'
  /// Active tester on the bug's project, and that project has opted in to
  /// letting its testers see each other's reports (§2.2 Build Settings).
  | 'bug:project_tester'
  // Thread
  | 'thread:participant'
  // Self
  | 'self'

export type RelationSet = ReadonlySet<Relation>

const NONE: RelationSet = new Set()

function baseRelations(user: Express.AuthenticatedUser): Relation[] {
  if (user.role === Role.ADMIN) return ['platform:admin']
  if (user.role === Role.SUB_ADMIN) return ['platform:subadmin']
  return []
}

/**
 * Only staff manage projects (managers.routes.ts assigns ADMIN and SUB_ADMIN
 * only). A manager row that outlived a role change must not make a customer
 * or tester the platform side of someone else's project.
 */
function isStaff(user: Express.AuthenticatedUser): boolean {
  return user.role === Role.ADMIN || user.role === Role.SUB_ADMIN
}

/**
 * Only customer-side accounts are on customer teams: invitations and adding a
 * member refuse testers and staff. A membership row that outlived a role
 * change must not make a tester, or a Sub-Admin held to their own projects,
 * the customer of that organisation's projects.
 */
function isCustomerSide(user: Express.AuthenticatedUser): boolean {
  return user.role === Role.CUSTOMER || user.role === Role.USER
}

/**
 * The staff rule as a Prisma filter on the account behind a manager row, for the
 * queries that read those rows directly (who is told about a bug, who is listed
 * as a contact). Team rows use `LIVE_TEAM_ROW` (team.ts).
 */
export const STAFF_ACCOUNT = { role: { in: [Role.ADMIN, Role.SUB_ADMIN] } }

/**
 * Only testers work on projects through a roster row: inviting and applying
 * refuse anyone else (`assertAssignable`). A row that outlived a role change
 * must not make a customer, or a Sub-Admin held to their own projects, a
 * tester on another organisation's project, reading its brief and filing
 * bugs there. `projectScope` already lists these projects for testers only.
 */
function isTester(user: Express.AuthenticatedUser): boolean {
  return user.role === Role.TESTER
}

/**
 * Accounts that keep `bug:reporter` on a bug they filed: testers, staff, and members of the
 * organisation the bug's project belongs to. A tester moved to the customer side can no longer
 * open what they once reported for another company (owner decision). As a
 * filter, for who is told about the bug; `bugRelations` applies the same rule.
 */
export function reporterKeepsBugs(organisationId: string): Prisma.UserWhereInput {
  return {
    OR: [
      { role: { in: [Role.TESTER, Role.ADMIN, Role.SUB_ADMIN] } },
      { orgMemberships: { some: { organisationId } } },
    ],
  }
}

/** Assignment statuses that count as "currently working on it". */
const ACTIVE_ASSIGNMENT: AssignmentStatus[] = [AssignmentStatus.ACCEPTED, AssignmentStatus.ACTIVE]

// ─── Organisation ────────────────────────────────────────────────────────────

export async function organisationRelations(
  user: Express.AuthenticatedUser,
  organisationId: string,
): Promise<RelationSet> {
  const relations = baseRelations(user)

  const membership = await prisma.organisationMember.findUnique({
    where: { organisationId_userId: { organisationId, userId: user.id } },
    select: { orgRole: true },
  })

  if (membership && isCustomerSide(user)) {
    relations.push('org:member')
    if (membership.orgRole === OrgMemberRole.OWNER) relations.push('org:owner')
  }

  return new Set(relations)
}

// ─── Project ─────────────────────────────────────────────────────────────────

export interface ProjectContext {
  id: string
  organisationId: string
  status: string
}

/**
 * Resolves every relationship the user has to a project in ONE round trip.
 * Returns null when the project does not exist or is soft-deleted, so callers
 * can 404 without a second query.
 *
 * A tester can now hold one `ProjectAssignment` row per BUILD on this
 * project, not one for the whole project — so every row is read (no more
 * `take: 1`) and each contributes its own relation. Being active on any one
 * build is enough to grant `project:tester_active` project-wide (reading the
 * brief, seeing the roster), which is deliberately generous: a build-specific
 * gate (e.g. "may this tester file a bug against BUILD X") is a separate,
 * narrower check the caller makes itself against that one row — see
 * `bugRelations` below, which does exactly that for a bug's own build.
 */
export async function projectRelations(
  user: Express.AuthenticatedUser,
  projectId: string,
): Promise<{ relations: RelationSet; project: ProjectContext } | null> {
  const project = await prisma.project.findFirst({
    where: { id: projectId, deletedAt: null },
    select: {
      id: true,
      organisationId: true,
      status: true,
      // Rows on an archived build grant nothing (owner decision, round 9
      // question 19); `projectScope` filters the same way.
      assignments: {
        where: { testerId: user.id, build: { deletedAt: null } },
        select: { status: true },
      },
      managers: {
        where: { managerId: user.id },
        select: { id: true },
        take: 1,
      },
      organisation: {
        select: {
          deletedAt: true,
          members: { where: { userId: user.id }, select: { orgRole: true }, take: 1 },
        },
      },
    },
  })

  if (!project) return null

  const relations = baseRelations(user)

  // An archived organisation opens nothing to its members (`liveTeamOf` in scopes.ts agrees).
  const membership = project.organisation.deletedAt ? undefined : project.organisation.members[0]
  if (membership && isCustomerSide(user)) {
    relations.push('org:member', 'project:customer')
    if (membership.orgRole === OrgMemberRole.OWNER) relations.push('org:owner')
  }

  if (project.managers.length > 0 && isStaff(user)) relations.push('project:manager')

  for (const assignment of isTester(user) ? project.assignments : []) {
    if (assignment.status === AssignmentStatus.INVITED) {
      relations.push('project:tester_invited')
    } else if (ACTIVE_ASSIGNMENT.includes(assignment.status)) {
      relations.push('project:tester_active')
    } else if (assignment.status === AssignmentStatus.COMPLETED) {
      relations.push('project:tester_past')
    }
    // DECLINED and REMOVED deliberately grant nothing.
  }

  return {
    relations: new Set(relations),
    project: { id: project.id, organisationId: project.organisationId, status: project.status },
  }
}

// ─── Bug ─────────────────────────────────────────────────────────────────────

export interface BugContext {
  id: string
  projectId: string
  buildId: string
  organisationId: string
  reportedById: string
  status: string
}

export async function bugRelations(
  user: Express.AuthenticatedUser,
  bugId: string,
): Promise<{ relations: RelationSet; bug: BugContext } | null> {
  const bug = await prisma.bug.findFirst({
    where: { id: bugId, deletedAt: null },
    select: {
      id: true,
      projectId: true,
      buildId: true,
      reportedById: true,
      status: true,
      // The build's own "testers can see others' bugs" setting; null defers to the project's.
      build: { select: { testersCanSeeOtherBugs: true } },
      project: {
        select: {
          organisationId: true,
          deletedAt: true,
          testersCanSeeOtherBugs: true,
          // Every assignment row on the project, not just this bug's build —
          // `project:tester_active` from ANY of them still unlocks reading a
          // bug this tester reported themselves (bug:reporter already covers
          // that anyway) and the general project-level checks below. The
          // build-specific decision (seeing OTHER testers' bugs on THIS
          // build) is made separately, from the row matching `bug.buildId`.
          // Live builds only, as in `projectRelations`.
          assignments: {
            where: { testerId: user.id, build: { deletedAt: null } },
            select: { status: true, buildId: true },
          },
          managers: { where: { managerId: user.id }, select: { id: true }, take: 1 },
          organisation: {
            select: {
              deletedAt: true,
              members: { where: { userId: user.id }, select: { orgRole: true }, take: 1 },
            },
          },
        },
      },
    },
  })

  if (!bug) return null

  const relations = baseRelations(user)

  // The same rule as `reporterKeepsBugs`.
  if (
    bug.reportedById === user.id &&
    (!isCustomerSide(user) || bug.project.organisation.members.length > 0)
  ) {
    relations.push('bug:reporter')
  }

  // A bug on an archived project or organisation is gone for the customer, as the project is
  // (`bugScope` keeps their lists the same).
  const membership =
    bug.project.deletedAt || bug.project.organisation.deletedAt
      ? undefined
      : bug.project.organisation.members[0]
  if (membership && isCustomerSide(user)) {
    relations.push('org:member', 'project:customer', 'bug:customer')
    if (membership.orgRole === OrgMemberRole.OWNER) relations.push('org:owner')
  }

  if (bug.project.managers.length > 0 && isStaff(user)) relations.push('project:manager')

  for (const assignment of isTester(user) ? bug.project.assignments : []) {
    if (assignment.status === AssignmentStatus.INVITED) {
      relations.push('project:tester_invited')
    } else if (ACTIVE_ASSIGNMENT.includes(assignment.status)) {
      relations.push('project:tester_active')
      // Seeing bugs OTHER testers filed is a per-build privilege: being
      // active on Build A must not expose Build B's roster of reports.
      // Not on an archived project, whose page a tester can no longer open (their own
      // reports stay theirs through `bug:reporter`); `bugScope` lists the same.
      if (
        assignment.buildId === bug.buildId &&
        !bug.project.deletedAt &&
        (bug.build.testersCanSeeOtherBugs ?? bug.project.testersCanSeeOtherBugs)
      ) {
        relations.push('bug:project_tester')
      }
    } else if (assignment.status === AssignmentStatus.COMPLETED) {
      relations.push('project:tester_past')
    }
  }

  return {
    relations: new Set(relations),
    bug: {
      id: bug.id,
      projectId: bug.projectId,
      buildId: bug.buildId,
      organisationId: bug.project.organisationId,
      reportedById: bug.reportedById,
      status: bug.status,
    },
  }
}

// ─── Thread ──────────────────────────────────────────────────────────────────

export async function threadRelations(
  user: Express.AuthenticatedUser,
  threadId: string,
): Promise<{ relations: RelationSet; isClosed: boolean } | null> {
  const thread = await prisma.thread.findUnique({
    where: { id: threadId },
    select: {
      isClosed: true,
      participants: { where: { userId: user.id }, select: { id: true }, take: 1 },
    },
  })

  if (!thread) return null

  const relations = baseRelations(user)
  if (thread.participants.length > 0) relations.push('thread:participant')

  return { relations: new Set(relations), isClosed: thread.isClosed }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

export function hasAny(relations: RelationSet, ...candidates: Relation[]): boolean {
  return candidates.some((relation) => relations.has(relation))
}

/** Any tester relationship that grants at least read access to the project. */
export const TESTER_RELATIONS: Relation[] = [
  'project:tester_invited',
  'project:tester_active',
  'project:tester_past',
]

/** Admin-side, regardless of which specific permissions are held. */
export const PLATFORM_RELATIONS: Relation[] = ['platform:admin', 'platform:subadmin']

export const EMPTY_RELATIONS = NONE
