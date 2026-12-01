import { DetailShell } from '@/components/admin/DetailShell'
import { EmptyState } from '@/components/ds/admin/EmptyState'
import { Button } from '@/components/ds/core/Button'
import {
  AnalyseControl,
  AssignControl,
  DecisionNotice,
  MatchReview,
  NextActions,
  RecommendationReview,
  ReportControls,
  RequestInfoControl,
  SeverityPriorityControls,
} from '@/components/triage/decisions'
import { AutoRefresh } from '@/components/triage/run/AutoRefresh'
import { SeenElsewhere } from '@/components/triage/crossproject/SeenElsewhere'
import { JiraPanel } from '@/components/triage/jira/JiraPanel'
import { RegressionSection } from '@/components/triage/regression/RegressionSection'
import { formatDate } from '@/lib/admin/format'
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
    status: <NextActions ctx={ctx} />,
    assign: <AssignControl ctx={ctx} />,
    analyse: <AnalyseControl ctx={ctx} />,
    severityPriority: <SeverityPriorityControls ctx={ctx} />,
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
        { label: 'Projects', href: projects },
        ...(projectTitle
          ? [{ label: projectTitle, href: `${projects}/${issue.projectId}?section=triage` }]
          : []),
        { label: 'Bug triage', href: workspace },
        { label: issue.reference },
      ]}
      title={issue.title}
      badges={<TriagePrioritySeverity detail={data.detail} />}
      subtitle={`${issue.reference} · ${reports.length} ${reports.length === 1 ? 'report' : 'reports'} from ${testers} ${testers === 1 ? 'tester' : 'testers'} · ${issue.assignee ? `Assigned to ${issue.assignee.name}` : 'Unassigned'} · last reported ${formatDate(issue.lastReportedAt)}`}
    >
      <AutoRefresh
        active={data.detail.runs.some((r) => r.status === 'QUEUED' || r.status === 'RUNNING')}
        projectId={issue.projectId}
        bugIds={reports.map((r) => r.bugId)}
      />
      <IssueView data={data} slots={slots} />
    </DetailShell>
  )
}
