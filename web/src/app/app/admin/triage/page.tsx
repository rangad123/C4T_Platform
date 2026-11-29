import { requireRole } from '@/lib/auth/session'
import { TriageWorkspace } from '@/components/triage/workspace/TriageWorkspace'
import type { WorkspaceParams } from '@/components/triage/workspace/query'

/** `/app/admin/triage?projectId=`: a project's Bug triage (Overview, issue list); without a project it redirects to Projects. */
export default async function AdminTriagePage({
  searchParams,
}: {
  searchParams: Promise<WorkspaceParams>
}) {
  await requireRole(['ADMIN', 'SUB_ADMIN'])
  return <TriageWorkspace portal="admin" params={await searchParams} />
}
