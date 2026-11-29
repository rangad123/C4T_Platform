import { notFound } from 'next/navigation'
import { DetailShell } from '@/components/admin/DetailShell'
import { EmptyState } from '@/components/ds/admin/EmptyState'
import { Button } from '@/components/ds/core/Button'
import {
  AssignControl,
  DecisionNotice,
  EditIssueControl,
  LinkReportControl,
  MatchReview,
  MergeIssueControl,
  RecommendationReview,
  ReportControls,
  RequestInfoControl,
  SeverityPriorityControls,
  StatusActions,
} from '@/components/triage/decisions'
import { SeenElsewhere } from '@/components/triage/crossproject/SeenElsewhere'
import { JiraPanel } from '@/components/triage/jira/JiraPanel'
import { RegressionSection } from '@/components/triage/regression/RegressionSection'
import { issueSearchParams, loadIssuePage } from '@/lib/triage/load-detail'
import { TriagePrioritySeverity } from './IssueHeader'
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
  const loaded = await loadIssuePage(id, portal, issueSearchParams(searchParams))
  if (loaded.kind === 'missing') notFound()
  if (loaded.kind === 'error') {
    return (
      <DetailShell
        root={ROOTS[portal]}
        crumbs={[{ label: 'Bug triage', href: basePath }, { label: 'Error' }]}
        eyebrow="Delivery"
        title="Issue unavailable"
      >
        <EmptyState
          icon="alert-triangle"
          title="We could not load this issue"
          description="The triage service did not answer. Refresh in a moment."
          action={
            <Button href={basePath} variant="secondary" iconLeft="arrow-left">
              Back to bug triage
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
    status: <StatusActions ctx={ctx} />,
    assign: <AssignControl ctx={ctx} />,
    edit: <EditIssueControl ctx={ctx} />,
    severityPriority: <SeverityPriorityControls ctx={ctx} />,
    link: <LinkReportControl ctx={ctx} />,
    merge: <MergeIssueControl ctx={ctx} />,
    requestInfo: <RequestInfoControl ctx={ctx} />,
    recommendation: (rec) => <RecommendationReview ctx={ctx} rec={rec} />,
    match: (match) => <MatchReview ctx={ctx} match={match} />,
    report: (bugId) => <ReportControls ctx={ctx} bugId={bugId} />,
    elsewhere: <SeenElsewhere ctx={ctx} />,
    regression: <RegressionSection ctx={ctx} />,
    jira: <JiraPanel ctx={ctx} />,
  }

  return (
    <DetailShell
      root={ROOTS[portal]}
      crumbs={[
        { label: 'Bug triage', href: basePath },
        ...(projectTitle ? [{ label: projectTitle, href: workspace }] : []),
        { label: issue.reference },
      ]}
      eyebrow="Bug triage"
      title={issue.title}
      badges={<TriagePrioritySeverity detail={data.detail} />}
      subtitle={`${issue.reference} · ${reports.length} ${reports.length === 1 ? 'report' : 'reports'} from ${testers} ${testers === 1 ? 'tester' : 'testers'} · ${issue.assignee ? `Assigned to ${issue.assignee.name}` : 'Unassigned'}`}
    >
      <IssueView data={data} slots={slots} />
    </DetailShell>
  )
}
