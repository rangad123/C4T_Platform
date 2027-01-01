import { type NotificationType, type Prisma, Role, UserStatus } from '@prisma/client'
import { PERMISSIONS, type PermissionCode } from '../../config/permissions.js'
import { prisma } from '../../lib/prisma.js'
import { STAFF_ACCOUNT } from '../../lib/access/relations.js'
import { logger } from '../../lib/logger.js'
import { buildMeta, toSkipTake } from '../../lib/pagination.js'
import { NotFoundError } from '../../lib/errors.js'
import { dispatchNotificationEmails } from '../../lib/email/dispatch.js'
import { EMAIL_POLICY } from '../../lib/email/policy.js'

/**
 * Per-type preferences (`NotificationPreference`). No row means on. Types the
 * email policy marks essential (money, account standing) cannot be muted at
 * all: someone who turned them off would still hold us to telling them.
 */
export function isEssential(type: NotificationType): boolean {
  return EMAIL_POLICY[type]?.essential === true
}

/** The users among `userIds` who turned this type off in the app. */
async function mutedInApp(userIds: string[], type: NotificationType): Promise<Set<string>> {
  if (isEssential(type) || userIds.length === 0) return new Set()
  const rows = await prisma.notificationPreference.findMany({
    where: { userId: { in: userIds }, type, inApp: false },
    select: { userId: true },
  })
  return new Set(rows.map((row) => row.userId))
}

/** The users not yet emailed in this batch, recorded as emailed now. */
function onceInBatch(userIds: string[], emailed: Set<string> | undefined): string[] {
  if (!emailed) return userIds
  const fresh = userIds.filter((userId) => !emailed.has(userId))
  for (const userId of fresh) emailed.add(userId)
  return fresh
}

/** The notice's metadata, with its project added when it names one. */
function storedMetadata(input: {
  metadata?: Prisma.InputJsonValue
  projectId?: string
}): Prisma.InputJsonValue | undefined {
  if (!input.projectId) return input.metadata ?? undefined
  const own =
    input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
      ? input.metadata
      : {}
  return { ...own, projectId: input.projectId }
}

/**
 * Who on the delivery side hears about a project: its managers, or, when it
 * has none, the staff who can act on it from anywhere. That is every admin,
 * and every sub-admin holding `permission` and `project.read` who is not held
 * to their assigned projects (they could not open a project they do not
 * manage). A notice with nobody to read it was the bug (owner decisions,
 * round 8 questions 21 and 22).
 */
export async function deliverySide(
  projectId: string,
  permission: PermissionCode,
): Promise<string[]> {
  // Only a manager who can still read it: a closed or suspended account keeps
  // its manager rows, and counting it left the project with nobody told.
  const managers = await prisma.managerAssignment.findMany({
    where: {
      projectId,
      manager: { ...STAFF_ACCOUNT, deletedAt: null, status: UserStatus.ACTIVE },
    },
    select: { managerId: true },
  })
  if (managers.length > 0) return managers.map((m) => m.managerId)

  const holds = (code: PermissionCode) => ({ permissions: { some: { permission: { code } } } })
  const staff = await prisma.user.findMany({
    where: {
      deletedAt: null,
      status: UserStatus.ACTIVE,
      OR: [
        { role: Role.ADMIN },
        {
          role: Role.SUB_ADMIN,
          AND: [holds(permission), holds(PERMISSIONS.PROJECT_READ)],
          NOT: holds(PERMISSIONS.PROJECT_SCOPE_TO_ASSIGNED),
        },
      ],
    },
    select: { id: true },
  })
  return staff.map((u) => u.id)
}

/**
 * Notifications. Deliberately fire-and-forget: a notification failing to write
 * must never roll back the business action that triggered it.
 *
 * ── EMAIL
 *
 * Email fan-out IS wired here, and here only. Every module that raises a
 * notification already assembles exactly what an email needs — a title, an
 * optional body, a link to the thing — so putting the fan-out at this one
 * junction means a new notification is mailed by construction, and there is a
 * single place to answer "why did this person get an email?".
 *
 * `lib/email/policy.ts` decides which types actually send; a type absent from
 * that table stays in-app only. The dispatch is detached — see the note in
 * `lib/email/dispatch.ts` for why an announcement to a thousand testers must
 * not be sent inside the request that published it.
 */
export async function createNotification(input: {
  userId: string
  type: NotificationType
  title: string
  body?: string
  link?: string
  /** Email button label, when the type's default (lib/email/policy.ts) does not fit this notice. */
  action?: string
  /** Written even when the recipient turned this type off in the app (work they must do); email still follows their choice. */
  alwaysInApp?: boolean
  metadata?: Prisma.InputJsonValue
  /**
   * The project the notice is about. Stored as `metadata.projectId`, which the
   * per-project email throttle matches on (`EmailPolicy.throttle`).
   */
  projectId?: string
  /**
   * One action raising many notices (a bulk bug move): who has already been
   * emailed during it. They still get every in-app row, but one email.
   */
  emailedInBatch?: Set<string>
}): Promise<void> {
  // Captured before the write — the throttle needs to tell an EARLIER unread
  // nudge from the one being created right now. See `NotificationEmailInput`.
  const cutoff = new Date()

  try {
    // Muted in the app: no row. Email is its own choice, checked in dispatch.
    const muted = input.alwaysInApp ? new Set() : await mutedInApp([input.userId], input.type)
    if (!muted.has(input.userId))
      await prisma.notification.create({
        data: {
          userId: input.userId,
          type: input.type,
          title: input.title,
          body: input.body ?? null,
          link: input.link ?? null,
          metadata: storedMetadata(input),
        },
      })
  } catch (error) {
    logger.error(
      { err: error, userId: input.userId, type: input.type },
      'Failed to create notification',
    )
    // No row, no email. The two must agree.
    return
  }

  const emailTo = onceInBatch([input.userId], input.emailedInBatch)
  if (emailTo.length === 0) return
  dispatchNotificationEmails({
    userIds: emailTo,
    type: input.type,
    title: input.title,
    body: input.body,
    link: input.link,
    action: input.action,
    projectId: input.projectId,
    cutoff,
  })
}

/** Bulk variant for fan-out to every participant on a project or thread. */
export async function createNotifications(
  userIds: string[],
  input: Omit<Parameters<typeof createNotification>[0], 'userId'>,
): Promise<void> {
  const unique = [...new Set(userIds)]
  if (unique.length === 0) return

  const cutoff = new Date()

  try {
    const muted = input.alwaysInApp ? new Set() : await mutedInApp(unique, input.type)
    await prisma.notification.createMany({
      data: unique
        .filter((userId) => !muted.has(userId))
        .map((userId) => ({
          userId,
          type: input.type,
          title: input.title,
          body: input.body ?? null,
          link: input.link ?? null,
          metadata: storedMetadata(input),
        })),
    })
  } catch (error) {
    logger.error(
      { err: error, count: unique.length, type: input.type },
      'Failed to create notifications',
    )
    return
  }

  const emailTo = onceInBatch(unique, input.emailedInBatch)
  if (emailTo.length === 0) return
  dispatchNotificationEmails({
    userIds: emailTo,
    type: input.type,
    title: input.title,
    body: input.body,
    link: input.link,
    action: input.action,
    projectId: input.projectId,
    cutoff,
  })
}

export async function listNotifications(
  userId: string,
  query: { page: number; limit: number; unreadOnly?: boolean },
) {
  const where: Prisma.NotificationWhereInput = {
    userId,
    ...(query.unreadOnly ? { readAt: null } : {}),
  }

  const [items, total, unreadCount] = await Promise.all([
    prisma.notification.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      ...toSkipTake(query),
    }),
    prisma.notification.count({ where }),
    prisma.notification.count({ where: { userId, readAt: null } }),
  ])

  return { items, meta: { ...buildMeta(query, total), unreadCount } }
}

export async function markRead(userId: string, notificationId: string) {
  const result = await prisma.notification.updateMany({
    where: { id: notificationId, userId, readAt: null },
    data: { readAt: new Date() },
  })
  if (result.count === 0) {
    const exists = await prisma.notification.findFirst({
      where: { id: notificationId, userId },
      select: { id: true },
    })
    if (!exists) throw new NotFoundError('Notification')
  }
  return prisma.notification.findUnique({ where: { id: notificationId } })
}

/**
 * The reader's unread notices pointing at one record, marked read because
 * they opened it. Without this a conversation read from its page kept its
 * notice unread, so the bell stayed lit and the per-link email throttle
 * (`EmailPolicy.throttle`) never let another email through for it.
 */
export async function markReadByLink(userId: string, link: string): Promise<number> {
  const result = await prisma.notification.updateMany({
    where: { userId, link, readAt: null },
    data: { readAt: new Date() },
  })
  return result.count
}

export async function markAllRead(userId: string): Promise<number> {
  const result = await prisma.notification.updateMany({
    where: { userId, readAt: null },
    data: { readAt: new Date() },
  })
  return result.count
}

export async function unreadCount(userId: string): Promise<number> {
  return prisma.notification.count({ where: { userId, readAt: null } })
}
