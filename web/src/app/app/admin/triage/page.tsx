import { redirect } from 'next/navigation'
import { requireRole } from '@/lib/auth/session'
import { parseWorkspaceQuery, workspaceHref } from '@/components/triage/workspace/query'
import type { WorkspaceParams } from '@/components/triage/workspace/query'

/** `/app/admin/triage?projectId=`: Bug triage is the project's tab; this keeps old links working. */
export default async function AdminTriagePage({
  searchParams,
}: {
  searchParams: Promise<WorkspaceParams>
}) {
  await requireRole(['ADMIN', 'SUB_ADMIN'])
  const params = await searchParams
  const { projectId } = parseWorkspaceQuery(params)
  redirect(workspaceHref('admin', { projectId, notice: params.notice }))
}
