import type { NotificationType, Prisma } from '@prisma/client'
import { prisma } from '../../lib/prisma.js'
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
          metadata: input.metadata ?? undefined,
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
          metadata: input.metadata ?? undefined,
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
