import { redirect } from 'next/navigation'
import { requireUser } from '@/lib/auth/session'
import { resolveNotificationLink, toQuery } from '@/lib/notifications/resolve-link'

/**
 * `/app/projects/[id]` — where project notifications point.
 *
 * Portal-agnostic by necessity: a project status change notifies customers
 * and admins together, and they read it at different paths. See
 * `resolve-link.ts`. The query (`section`, `buildId`) is carried through, so
 * an email for a project announcement or test report opens that section, as
 * the bell does. Renders nothing.
 */
export default async function ResolveProject({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const user = await requireUser()
  const { id } = await params
  redirect(resolveNotificationLink('projects', id, user.role, toQuery(await searchParams)))
}
