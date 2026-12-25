import { Router } from 'express'
import { param } from '../../lib/http.js'
import { z } from 'zod'
import { RatingSubjectType, Role, type Prisma } from '@prisma/client'
import { prisma } from '../../lib/prisma.js'
import { authenticate } from '../../middleware/authenticate.js'
import { requirePermission, isAdminSide } from '../../middleware/authorize.js'
import { validate, validatedQuery } from '../../middleware/validate.js'
import { buildMeta, paginationQuery, toSkipTake } from '../../lib/pagination.js'
import { BadRequestError, ForbiddenError, NotFoundError, ConflictError } from '../../lib/errors.js'
import { recordAudit } from '../../lib/audit.js'
import { createNotification } from '../notifications/notifications.service.js'
import { refreshTesterAggregates } from '../testers/testers.service.js'
import { PERMISSIONS } from '../../config/permissions.js'
import { ratingScope } from '../../lib/access/scopes.js'
// Shared with the badges module — one "did these two actually work together"
// rule, so a badge can never be awarded where a rating would be refused.
import { assertTookPart, assertWorkedTogether } from '../../lib/access/worked-together.js'

/**
 * §2.2 "Ratings & Reviews" — ratings given to Testers and/or by Customers.
 *
 * Rule enforced here: you may only rate someone you actually worked with on a
 * specific project. That keeps the tester rating average meaningful, which
 * matters because it is a sort key in the crowd tester pool.
 */
export const ratingsRouter = Router()

ratingsRouter.use(authenticate)

const ratingSelect = {
  id: true,
  subjectType: true,
  score: true,
  comment: true,
  isVisible: true,
  createdAt: true,
  author: { select: { id: true, firstName: true, lastName: true, role: true } },
  subjectUser: { select: { id: true, firstName: true, lastName: true, role: true } },
  project: { select: { id: true, reference: true, title: true } },
} satisfies Prisma.RatingSelect

const listQuery = paginationQuery.extend({
  subjectUserId: z.string().cuid().optional(),
  projectId: z.string().cuid().optional(),
  subjectType: z.nativeEnum(RatingSubjectType).optional(),
})

ratingsRouter.get('/', validate({ query: listQuery }), async (req, res) => {
  const query = validatedQuery<z.infer<typeof listQuery>>(res)

  const where: Prisma.RatingWhereInput = {
    ...(query.subjectUserId ? { subjectUserId: query.subjectUserId } : {}),
    ...(query.projectId ? { projectId: query.projectId } : {}),
    ...(query.subjectType ? { subjectType: query.subjectType } : {}),
    // Hidden reviews are visible to the admin side only.
    ...ratingScope(req.user!),
  }

  const [items, total] = await Promise.all([
    prisma.rating.findMany({
      where,
      select: ratingSelect,
      orderBy: { createdAt: 'desc' },
      ...toSkipTake(query),
    }),
    prisma.rating.count({ where }),
  ])

  res.json({ data: items, meta: buildMeta(query, total) })
})

/** Ratings the calling tester has received (§2.3 "View their own ratings"). */
ratingsRouter.get('/mine', validate({ query: paginationQuery }), async (req, res) => {
  const query = validatedQuery<z.infer<typeof paginationQuery>>(res)
  const where: Prisma.RatingWhereInput = { subjectUserId: req.user!.id, isVisible: true }

  const [items, total, aggregate] = await Promise.all([
    prisma.rating.findMany({
      where,
      select: ratingSelect,
      orderBy: { createdAt: 'desc' },
      ...toSkipTake(query),
    }),
    prisma.rating.count({ where }),
    prisma.rating.aggregate({ where, _avg: { score: true }, _count: { score: true } }),
  ])

  res.json({
    data: items,
    meta: {
      ...buildMeta(query, total),
      average: aggregate._avg.score,
      count: aggregate._count.score,
    },
  })
})

const createRatingSchema = z
  .object({
    subjectType: z.nativeEnum(RatingSubjectType),
    subjectUserId: z.string().cuid().optional(),
    projectId: z.string().cuid().optional(),
    score: z.coerce.number().int().min(1).max(5),
    comment: z.string().trim().max(2000).optional(),
  })
  .refine((d) => d.subjectType === RatingSubjectType.PROJECT || !!d.subjectUserId, {
    message: 'subjectUserId is required when rating a person',
    path: ['subjectUserId'],
  })

ratingsRouter.post('/', validate({ body: createRatingSchema }), async (req, res) => {
  const input = req.body as z.infer<typeof createRatingSchema>

  /**
   * The delivery team rates testers, not customers. Nothing asked for the
   * reverse, and `assertMayRate`'s admin branch checks a tester assignment,
   * which would be meaningless for any other subject.
   */
  if (isAdminSide(req.user!) && input.subjectType !== RatingSubjectType.TESTER) {
    throw new ForbiddenError('The delivery team can only rate testers')
  }
  if (!input.projectId) {
    throw new BadRequestError('projectId is required — ratings are always tied to a project')
  }
  if (input.subjectUserId === req.user!.id) {
    throw new BadRequestError('You cannot rate yourself')
  }
  if (input.subjectType === RatingSubjectType.PROJECT) {
    if (input.subjectUserId) {
      throw new BadRequestError('A rating of the project names no person')
    }
    await assertTookPart(req.user!, input.projectId)
  } else {
    /*
      The subject has to be what the rating says it is. A "tester" rating of
      a customer, or a "customer" rating of a tester, landed on that person's
      Ratings page and in /ratings/mine's average, while the profile average
      (TESTER ratings only) left it out.
    */
    const subject = await prisma.user.findUnique({
      where: { id: input.subjectUserId! },
      select: { role: true },
    })
    const expected = input.subjectType === RatingSubjectType.TESTER ? Role.TESTER : Role.CUSTOMER
    if (subject?.role !== expected) {
      throw new BadRequestError(
        expected === Role.TESTER ? 'That person is not a tester' : 'That person is not a customer',
      )
    }
    await assertWorkedTogether(req.user!, input.subjectUserId!, input.projectId)
  }

  const existing = await prisma.rating.findFirst({
    where: {
      authorId: req.user!.id,
      subjectType: input.subjectType,
      subjectUserId: input.subjectUserId ?? null,
      projectId: input.projectId,
    },
    select: { id: true },
  })
  if (existing) throw new ConflictError('You have already rated this on that project')

  const rating = await prisma.rating.create({
    data: {
      authorId: req.user!.id,
      subjectType: input.subjectType,
      subjectUserId: input.subjectUserId ?? null,
      projectId: input.projectId,
      score: input.score,
      comment: input.comment ?? null,
    },
    select: ratingSelect,
  })

  /**
   * Audited because a rating changes a number the platform sorts the crowd
   * by. Moderation was already recorded; creation was not, which left the
   * hiding of a rating traceable and the leaving of one not — the wrong way
   * round, since only one of those is reversible.
   */
  await recordAudit({
    req,
    action: 'rating.created',
    entityType: 'Rating',
    entityId: rating.id,
    after: {
      subjectType: input.subjectType,
      subjectUserId: input.subjectUserId ?? null,
      projectId: input.projectId,
      score: input.score,
    },
  })

  if (input.subjectUserId) {
    await refreshTesterAggregates(input.subjectUserId)
    await createNotification({
      userId: input.subjectUserId,
      type: 'RATING_RECEIVED',
      title: `You received a ${input.score}-star rating`,
      body: input.comment,
      // A tester may rate the customer they worked for; that subject reads it
      // on the customer portal, not the tester one.
      link:
        input.subjectType === RatingSubjectType.CUSTOMER
          ? '/app/customer/ratings'
          : '/app/tester/ratings',
    })
  }

  res.status(201).json({ data: rating })
})

/** §2.2 — Admin moderation: hide or restore a review without deleting it. */
ratingsRouter.post(
  '/:id/visibility',
  requirePermission(PERMISSIONS.RATING_MODERATE),
  validate({
    params: z.object({ id: z.string().cuid() }),
    body: z.object({ isVisible: z.boolean(), reason: z.string().trim().max(1000).optional() }),
  }),
  async (req, res) => {
    // Only a rating the caller can see: a Sub-Admin scoped to their assigned
    // projects moderates those projects' ratings, not every project's.
    const existing = await prisma.rating.findFirst({
      where: { id: param(req, 'id'), ...ratingScope(req.user!) },
      select: { id: true, subjectUserId: true },
    })
    if (!existing) throw new NotFoundError('Rating')

    const rating = await prisma.rating.update({
      where: { id: param(req, 'id') },
      data: { isVisible: req.body.isVisible },
      select: ratingSelect,
    })

    // Hiding a rating changes the tester's public average.
    if (existing.subjectUserId) await refreshTesterAggregates(existing.subjectUserId)

    await recordAudit({
      req,
      action: 'rating.visibility_changed',
      entityType: 'Rating',
      entityId: rating.id,
      after: { isVisible: req.body.isVisible, reason: req.body.reason },
    })

    res.json({ data: rating })
  },
)
