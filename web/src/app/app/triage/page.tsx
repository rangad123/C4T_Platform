import { redirect } from 'next/navigation'
import { requireUser } from '@/lib/auth/session'
import { ROLE_HOME } from '@/lib/api/types'
import { resolveNotificationLink } from '@/lib/notifications/resolve-link'

/**
 * `/app/triage?projectId=`: the "issues are waiting for your review" link.
 * Lands on the project's triage workspace for this role. Renders nothing.
 */
export default async function ResolveTriageProject({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const user = await requireUser()
  const { projectId } = await searchParams
  redirect(
    typeof projectId === 'string' && projectId
      ? resolveNotificationLink('triageProject', projectId, user.role)
      : ROLE_HOME[user.role],
  )
}
