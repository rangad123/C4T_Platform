import { requireRole } from '@/lib/auth/session'
import { TriageWorkspace } from '@/components/triage/workspace/TriageWorkspace'
import type { WorkspaceParams } from '@/components/triage/workspace/query'

/** `/app/customer/triage`: the same workspace, on the organisation's projects. */
export default async function CustomerTriagePage({
  searchParams,
}: {
  searchParams: Promise<WorkspaceParams>
}) {
  await requireRole(['CUSTOMER'])
  return <TriageWorkspace portal="customer" params={await searchParams} />
}
