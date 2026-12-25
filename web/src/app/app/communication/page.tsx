import { redirect } from 'next/navigation'
import { requireUser } from '@/lib/auth/session'
import { ROLE_HOME } from '@/lib/api/types'
import { resolveNotificationLink } from '@/lib/notifications/resolve-link'

/**
 * `/app/communication?announcement=` — where a platform-wide announcement's
 * notification points. The bell maps it per portal, but an email links here
 * directly, and nothing served this path: every announcement email's button
 * was a 404. Renders nothing.
 */
export default async function ResolveCommunication({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const user = await requireUser()
  const { announcement } = await searchParams
  redirect(
    typeof announcement === 'string' && announcement
      ? resolveNotificationLink('announcements', announcement, user.role)
      : ROLE_HOME[user.role],
  )
}
