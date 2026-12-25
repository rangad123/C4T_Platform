import { Role, AssignmentStatus } from '@prisma/client'
import { prisma } from '../prisma.js'
import { BadRequestError, ForbiddenError } from '../errors.js'
import { isAdminSide } from '../../middleware/authorize.js'
import { projectScope } from './scopes.js'

/**
 * "You may only say something about work that actually happened."
 *
 * The single rule behind both recognitions a person can leave on another —
 * a `Rating` (one number) and a `TesterBadge` (one named commendation).
 * Extracted here rather than duplicated in the badges module: the two
 * features are the same judgement expressed differently, and letting their
 * authorisation drift apart would mean a badge could be handed out in a
 * situation where a rating is refused.
 *
 * Statuses that count as work are ACCEPTED, ACTIVE and COMPLETED: accepting
 * the invitation is what puts a tester on the project (nothing moves it on to
 * ACTIVE by itself), while an invitation never taken up is not work, so it
 * can be neither rated nor badged.
 */
const WORKED: AssignmentStatus[] = [
  AssignmentStatus.ACCEPTED,
  AssignmentStatus.ACTIVE,
  AssignmentStatus.COMPLETED,
]

export async function assertWorkedTogether(
  author: Express.AuthenticatedUser,
  subjectUserId: string,
  projectId: string,
): Promise<void> {
  const project = await prisma.project.findFirst({
    where: { id: projectId, deletedAt: null },
    select: { id: true, organisationId: true },
  })
  if (!project) throw new BadRequestError('Project does not exist')

  /**
   * The delivery team — admins, sub-admins, and the project managers among
   * them, who are admin-side users with a ManagerAssignment rather than a
   * role of their own.
   *
   * They did not "work with" the tester the way a customer did, so the
   * co-membership half of the rule cannot apply to them. What still applies,
   * and is the part that matters, is that the recognition has to describe
   * real work: the tester must actually have been on this project.
   *
   * Every admin and sub-admin may rate: when a customer does not, the
   * delivery team can.
   */
  if (isAdminSide(author)) {
    // Only on a project the author can see (`projectScope`): a Sub-Admin held
    // to their assigned projects, or without `project.read`, rates work on
    // the projects they manage, the ones the tester record offers them. The
    // same answer as a missing project, so this says nothing about the rest.
    const visible = await prisma.project.findFirst({
      where: { id: projectId, deletedAt: null, ...projectScope(author) },
      select: { id: true },
    })
    if (!visible) throw new BadRequestError('Project does not exist')
    const wasAssigned = await prisma.projectAssignment.findFirst({
      where: { projectId, testerId: subjectUserId, status: { in: WORKED } },
      select: { id: true },
    })
    if (!wasAssigned) throw new BadRequestError('That tester did not work on this project')
    return
  }

  if (author.role === Role.CUSTOMER) {
    const [isMember, wasAssigned] = await Promise.all([
      prisma.organisationMember.findFirst({
        where: { organisationId: project.organisationId, userId: author.id },
        select: { id: true },
      }),
      prisma.projectAssignment.findFirst({
        where: { projectId, testerId: subjectUserId, status: { in: WORKED } },
        select: { id: true },
      }),
    ])
    if (!isMember) throw new ForbiddenError('That project does not belong to your organisation')
    if (!wasAssigned) throw new BadRequestError('That tester did not work on this project')
    return
  }

  if (author.role === Role.TESTER) {
    const [wasAssigned, subjectIsMember] = await Promise.all([
      prisma.projectAssignment.findFirst({
        where: { projectId, testerId: author.id, status: { in: WORKED } },
        select: { id: true },
      }),
      prisma.organisationMember.findFirst({
        where: { organisationId: project.organisationId, userId: subjectUserId },
        select: { id: true },
      }),
    ])
    if (!wasAssigned) throw new BadRequestError('You did not work on this project')
    if (!subjectIsMember) throw new BadRequestError('That customer is not on this project')
    return
  }

  throw new ForbiddenError('Your role cannot leave ratings')
}

/**
 * The same rule for a rating of the project itself (`subjectType: PROJECT`),
 * which names no person: the author has to have taken part in it. A tester
 * who worked on it, or a customer whose organisation owns it. Without this
 * anyone signed in could leave a review on any project id, and it showed on
 * that customer's Ratings page.
 */
export async function assertTookPart(
  author: Express.AuthenticatedUser,
  projectId: string,
): Promise<void> {
  const project = await prisma.project.findFirst({
    where: { id: projectId, deletedAt: null },
    select: { organisationId: true },
  })
  if (!project) throw new BadRequestError('Project does not exist')

  if (author.role === Role.TESTER) {
    const wasAssigned = await prisma.projectAssignment.findFirst({
      where: { projectId, testerId: author.id, status: { in: WORKED } },
      select: { id: true },
    })
    if (!wasAssigned) throw new BadRequestError('You did not work on this project')
    return
  }
  if (author.role === Role.CUSTOMER) {
    const isMember = await prisma.organisationMember.findFirst({
      where: { organisationId: project.organisationId, userId: author.id },
      select: { id: true },
    })
    if (!isMember) throw new ForbiddenError('That project does not belong to your organisation')
    return
  }
  throw new ForbiddenError('Your role cannot leave ratings')
}
