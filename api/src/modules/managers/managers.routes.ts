import { Router } from 'express'
import { param } from '../../lib/http.js'
import { z } from 'zod'
import { type Prisma, Role, UserStatus } from '@prisma/client'
import { prisma } from '../../lib/prisma.js'
import { searchTerms } from '../../lib/search.js'
import { authenticate } from '../../middleware/authenticate.js'
import { requirePermission } from '../../middleware/authorize.js'
import { validate, validatedQuery } from '../../middleware/validate.js'
import { recordAudit } from '../../lib/audit.js'
import { BadRequestError, ForbiddenError, NotFoundError } from '../../lib/errors.js'
import { buildMeta, buildOrderBy, paginationQuery, toSkipTake } from '../../lib/pagination.js'
import { createNotification } from '../notifications/notifications.service.js'
import { PERMISSIONS } from '../../config/permissions.js'
import { isScopedSubAdmin } from '../../lib/access/scopes.js'

/**
 * §2.2 "Manager Management" — internal managers and Sub-Admins overseeing
 * projects. A manager is not a separate account type: it is an ADMIN or
 * SUB_ADMIN user linked to one or more projects.
 */
export const managersRouter = Router()

managersRouter.use(authenticate)
managersRouter.use(requirePermission(PERMISSIONS.MANAGER_READ))

/**
 * A Sub-Admin held to their assigned projects sees, and assigns managers on,
 * only those projects, whichever manager they are looking at.
 */
function visibleProjects(user: Express.AuthenticatedUser): Prisma.ProjectWhereInput {
  return {
    deletedAt: null,
    ...(isScopedSubAdmin(user) ? { managers: { some: { managerId: user.id } } } : {}),
  }
}

const MANAGER_SORT_FIELDS = [
  'createdAt',
  'firstName',
  'lastName',
  'email',
  'role',
  'status',
] as const

const listQuery = paginationQuery.extend({
  search: z.string().trim().max(120).optional(),
  status: z.nativeEnum(UserStatus).optional(),
})

/** Everyone eligible to manage a project, with their current load. */
managersRouter.get('/', validate({ query: listQuery }), async (req, res) => {
  const query = validatedQuery<z.infer<typeof listQuery>>(res)

  const where = {
    role: { in: [Role.ADMIN, Role.SUB_ADMIN] },
    // Archived managers are hidden by default, same as the Users list —
    // but, unlike Organisation's archive (which has no way back), explicitly
    // asking for ARCHIVED here still finds them.
    ...(query.status === UserStatus.ARCHIVED ? {} : { deletedAt: null }),
    ...(query.status ? { status: query.status } : {}),
    /** Every term must match some column — see `searchTerms`. */
    ...(searchTerms(query.search).length > 0
      ? {
          AND: searchTerms(query.search).map((term) => ({
            OR: [
              { email: { contains: term, mode: 'insensitive' as const } },
              { firstName: { contains: term, mode: 'insensitive' as const } },
              { lastName: { contains: term, mode: 'insensitive' as const } },
            ],
          })),
        }
      : {}),
  }

  const [items, total] = await Promise.all([
    prisma.user.findMany({
      where,
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        role: true,
        status: true,
        // The same projects as the manager's list below.
        _count: {
          select: { projectsManaged: { where: { project: visibleProjects(req.user!) } } },
        },
      },
      orderBy: buildOrderBy(query.sort, query.order, MANAGER_SORT_FIELDS, 'createdAt'),
      ...toSkipTake(query),
    }),
    prisma.user.count({ where }),
  ])

  res.json({ data: items, meta: buildMeta(query, total) })
})

/** Projects a given manager oversees. */
managersRouter.get(
  '/:id/projects',
  validate({ params: z.object({ id: z.string().cuid() }) }),
  async (req, res) => {
    const assignments = await prisma.managerAssignment.findMany({
      where: { managerId: param(req, 'id'), project: visibleProjects(req.user!) },
      select: {
        assignedAt: true,
        project: {
          select: {
            id: true,
            reference: true,
            title: true,
            status: true,
            priority: true,
            organisation: { select: { id: true, name: true } },
            _count: { select: { bugs: { where: { deletedAt: null } }, assignments: true } },
          },
        },
      },
      orderBy: { assignedAt: 'desc' },
    })
    res.json({ data: assignments })
  },
)

/** Projects this manager could still be assigned to: those the assignment below accepts. */
managersRouter.get(
  '/:id/assignable-projects',
  validate({ params: z.object({ id: z.string().cuid() }) }),
  async (req, res) => {
    const managerId = param(req, 'id')
    const projects = await prisma.project.findMany({
      where: { AND: [visibleProjects(req.user!), { managers: { none: { managerId } } }] },
      select: { id: true, reference: true, title: true, status: true },
      orderBy: { createdAt: 'desc' },
      take: 100,
    })
    res.json({ data: projects })
  },
)

const assignSchema = z.object({
  managerId: z.string().cuid(),
  projectId: z.string().cuid(),
})

managersRouter.post(
  '/assignments',
  requirePermission(PERMISSIONS.MANAGER_WRITE),
  validate({ body: assignSchema }),
  async (req, res) => {
    const { managerId, projectId } = req.body as z.infer<typeof assignSchema>

    const user = req.user!
    const [manager, project, already] = await Promise.all([
      prisma.user.findFirst({
        where: { id: managerId, deletedAt: null, role: { in: [Role.ADMIN, Role.SUB_ADMIN] } },
        select: { id: true },
      }),
      // A Sub-Admin held to their assigned projects assigns managers only on
      // those projects, the rule the DELETE below uses. This also stops them
      // widening their own scope, or another account's they can sign in as.
      prisma.project.findFirst({
        where: { id: projectId, ...visibleProjects(user) },
        select: { id: true, title: true },
      }),
      prisma.managerAssignment.findUnique({
        where: { managerId_projectId: { managerId, projectId } },
        select: { managerId: true },
      }),
    ])

    if (!manager) throw new BadRequestError('That user is not an admin or sub-admin')
    if (!project) throw new NotFoundError('Project')

    const assignment = await prisma.managerAssignment.upsert({
      where: { managerId_projectId: { managerId, projectId } },
      create: { managerId, projectId },
      update: {},
      select: {
        assignedAt: true,
        manager: { select: { id: true, firstName: true, lastName: true, email: true } },
        project: { select: { id: true, reference: true, title: true } },
      },
    })

    // Told once, when they become the manager, and not when they assign
    // themselves. Re-sending the form used to tell them again each time.
    if (!already && managerId !== user.id) {
      await createNotification({
        userId: managerId,
        type: 'PROJECT_ASSIGNED',
        title: `You are now managing "${project.title}"`,
        link: `/app/admin/projects/${projectId}`,
      })
    }

    await recordAudit({
      req,
      action: 'manager.assigned',
      entityType: 'ManagerAssignment',
      entityId: projectId,
      after: { managerId, projectId },
    })

    res.status(201).json({ data: assignment })
  },
)

managersRouter.delete(
  '/assignments/:managerId/:projectId',
  requirePermission(PERMISSIONS.MANAGER_WRITE),
  validate({
    params: z.object({ managerId: z.string().cuid(), projectId: z.string().cuid() }),
  }),
  async (req, res) => {
    const { managerId, projectId } = req.params as { managerId: string; projectId: string }
    const user = req.user!

    // A Sub-Admin held to their assigned projects removes managers only on
    // those projects, and only an administrator removes an administrator
    // (owner decision, round 9).
    const existing = await prisma.managerAssignment.findFirst({
      where: {
        managerId,
        projectId,
        ...(isScopedSubAdmin(user)
          ? { project: { managers: { some: { managerId: user.id } } } }
          : {}),
      },
      select: { id: true, manager: { select: { role: true } } },
    })
    if (!existing) throw new NotFoundError('Manager assignment')
    if (existing.manager.role === Role.ADMIN && user.role !== Role.ADMIN) {
      throw new ForbiddenError('Only an administrator can remove an administrator from a project')
    }

    await prisma.managerAssignment.delete({ where: { id: existing.id } })
    await recordAudit({
      req,
      action: 'manager.unassigned',
      entityType: 'ManagerAssignment',
      entityId: projectId,
      before: { managerId, projectId },
    })

    res.status(204).send()
  },
)
