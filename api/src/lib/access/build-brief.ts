import { AssignmentStatus } from '@prisma/client'
import { prisma } from '../prisma.js'
import { can } from './policy.js'
import { TESTER_RELATIONS, type RelationSet } from './relations.js'

/** The roster rows that open a build's brief: the same as `project:tester_active` and `_past`. */
export const ON_THE_BUILD: AssignmentStatus[] = [
  AssignmentStatus.ACCEPTED,
  AssignmentStatus.ACTIVE,
  AssignmentStatus.COMPLETED,
]

/**
 * Which builds of a project the caller may read the brief of: the app link,
 * instructions, release notes, test document and materials.
 *
 * `project.read_brief` is project-wide, and the team side (admin, sub-admin,
 * customer, manager) keeps it for every build. A tester gets it from a roster
 * row, and a row is per build: being on build A does not open build B's brief
 * (owner decision, round 9).
 */
export async function briefBuilds(
  user: Express.AuthenticatedUser,
  projectId: string,
  relations: RelationSet,
): Promise<(buildId: string) => boolean> {
  if (!can(user, 'project.read_brief', relations)) return () => false
  const teamSide = new Set([...relations].filter((r) => !TESTER_RELATIONS.includes(r)))
  if (can(user, 'project.read_brief', teamSide)) return () => true

  const rows = await prisma.projectAssignment.findMany({
    where: { projectId, testerId: user.id, status: { in: ON_THE_BUILD } },
    select: { buildId: true },
  })
  const on = new Set(rows.map((row) => row.buildId))
  return (buildId) => on.has(buildId)
}
