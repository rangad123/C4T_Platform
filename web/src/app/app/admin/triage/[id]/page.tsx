import { TriageIssuePage } from '@/components/triage/detail/TriageIssuePage'
import { requireRole } from '@/lib/auth/session'

/** `/app/admin/triage/[id]`: one triage issue. Testers never reach it (layout gate + API 404). */
export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  await requireRole(['ADMIN', 'SUB_ADMIN'])
  const [{ id }, sp] = await Promise.all([params, searchParams])
  return <TriageIssuePage portal="admin" id={id} searchParams={sp} />
}
