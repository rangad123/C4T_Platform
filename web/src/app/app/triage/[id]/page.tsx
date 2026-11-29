import { redirect } from 'next/navigation'
import { requireUser } from '@/lib/auth/session'
import { resolveNotificationLink } from '@/lib/notifications/resolve-link'

/**
 * `/app/triage/[id]`: where TRIAGE notifications point. The issue lives at
 * `/app/{admin,customer}/triage/:id`; see `resolve-link.ts`. Renders nothing.
 */
export default async function ResolveTriageIssue({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser()
  const { id } = await params
  redirect(resolveNotificationLink('triage', id, user.role))
}
