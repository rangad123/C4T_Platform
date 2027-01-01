import { DetailShell } from '@/components/admin/DetailShell'
import { MarkReadOnView } from '@/components/admin/communication/MarkReadOnView'
import { EmptyState } from '@/components/ds/admin/EmptyState'
import { Button } from '@/components/ds/core/Button'
import {
  AssignControl,
  DecisionNotice,
  PriorityControl,
  ReportControls,
  SeverityControl,
  TriageActions,
} from '@/components/triage/decisions'
import { AutoRefresh } from '@/components/triage/run/AutoRefresh'
import { plural } from '@/lib/triage/format'
import { issueSearchParams, loadIssuePage } from '@/lib/triage/load-detail'
import { TriagePrioritySeverity } from './IssueHeader'
import { bugReferences } from './IssueSections'
import { IssueView } from './IssueView'
import type { IssueSlots, Portal } from './types'

const ROOTS = {
  admin: { label: 'Admin', href: '/app/admin' },
  customer: { label: 'Customer', href: '/app/customer' },
} as const

/**
 * The issue page for both portals. The portal file has already checked the role;
 * the API decides everything else (a 404 here is "not yours or gone").
 */
export async function TriageIssuePage({
  portal,
  id,
  searchParams,
}: {
  portal: Portal
  id: string
  searchParams: Record<string, string | string[] | undefined>
}) {
  const basePath = `/app/${portal}/triage`
  const projects = `/app/${portal}/projects`
  const loaded = await loadIssuePage(id, portal, issueSearchParams(searchParams))
  if (loaded.kind !== 'ok') {
    const missing = loaded.kind === 'missing'
    return (
      <DetailShell
        root={ROOTS[portal]}
        crumbs={[{ label: 'Projects', href: projects }, { label: missing ? 'Not found' : 'Error' }]}
        title={missing ? 'Issue not found' : 'Issue unavailable'}
      >
        <EmptyState
          icon="alert-triangle"
          title={missing ? 'This issue was not found' : 'We could not load this issue'}
          description={
            missing
              ? 'The link may be wrong, or the issue was removed. Open Bug triage from a project to see its issues.'
              : 'The triage service did not answer. Refresh in a moment.'
          }
          action={
            <Button href={projects} variant="secondary" iconLeft="arrow-left">
              Back to projects
            </Button>
          }
        />
      </DetailShell>
    )
  }

  const { data, ctx, projectTitle } = loaded
  const { issue, reports } = data.detail
  const workspace = `${basePath}?projectId=${issue.projectId}`
  const testers = new Set(reports.map((r) => r.reportedBy.id)).size
  const slots: IssueSlots = {
    notice: <DecisionNotice ctx={ctx} />,
    actions: <TriageActions ctx={ctx} />,
    assign: <AssignControl ctx={ctx} />,
    severity: <SeverityControl ctx={ctx} />,
    priority: <PriorityControl ctx={ctx} />,
    report: (bugId) => <ReportControls ctx={ctx} bugId={bugId} />,
  }
  const refs = bugReferences(data.detail)

  return (
    <DetailShell
      root={ROOTS[portal]}
      crumbs={[
        { label: 'Projects', href: projects },
        ...(projectTitle
          ? [{ label: projectTitle, href: `${projects}/${issue.projectId}?section=triage` }]
          : []),
        { label: 'Bug triage', href: workspace },
        { label: refs[0] ?? issue.title },
      ]}
      title={issue.title}
      badges={<TriagePrioritySeverity detail={data.detail} />}
      subtitle={`${refs.join(', ')} · ${plural(reports.length, 'report')} from ${plural(testers, 'tester')}`}
    >
      {/* Opening the issue reads its notices, as the bell would (see `MarkReadOnView`). */}
      <MarkReadOnView link={`/app/triage/${issue.id}`} />
      <AutoRefresh
        active={data.detail.runs.some((r) => r.status === 'QUEUED' || r.status === 'RUNNING')}
        projectId={issue.projectId}
        bugIds={reports.map((r) => r.bugId)}
      />
      <IssueView data={data} slots={slots} />
    </DetailShell>
  )
}
