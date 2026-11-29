/**
 * The "Triage" tab of the Reports pages (PHASE_4_DESIGN §5). Presentational only: the page fetches
 * GET /v1/triage/report and passes it in. Counts, area names and test-case titles only; no names, no report text.
 * No download, CSV or export control: browser print is the only "export" (memory c4t-no-csv-export).
 */
import { KpiCard } from '@/components/admin/KpiCard'
import { DescriptionList } from '@/components/admin/DescriptionList'
import { Table } from '@/components/ds/admin/Table'
import { KIND_WORDS } from '@/components/triage/detail/text'
import { formatDate } from '@/lib/admin/format'
import { PRIORITY_LABELS, SEVERITY_LABELS, STATUS_LABELS } from '@/lib/triage/labels'
import type { TriageReport } from '@/lib/triage/types'

const pct = (rate: number) => `${Math.round(rate * 100)}%`
const num = (x: number | null, unit: string) => (x === null ? 'Not enough data' : `${x} ${unit}`)

const GRID = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
  gap: 'var(--space-4)',
} as const

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
      <h3 className="c4t-heading-sm" style={{ margin: 0 }}>
        {title}
      </h3>
      {children}
    </section>
  )
}

/** Context that nobody needs in order to act: closed until asked for. */
function Collapsed({ summary, children }: { summary: string; children: React.ReactNode }) {
  return (
    <details>
      <summary className="c4t-heading-sm" style={{ cursor: 'pointer', width: 'fit-content' }}>
        {summary}
      </summary>
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--space-6)',
          marginTop: 'var(--space-3)',
        }}
      >
        {children}
      </div>
    </details>
  )
}

function Counts<K extends string>({
  counts,
  labels,
}: {
  counts: Record<K, number>
  labels: Record<K, { label: string }>
}) {
  return (
    <DescriptionList
      items={(Object.keys(labels) as K[]).map((k) => ({
        label: labels[k].label,
        value: String(counts[k] ?? 0),
      }))}
    />
  )
}

export function TriageReportView({
  report,
  workspaceHref,
}: {
  report: TriageReport
  /** The project's triage workspace, the target of the tiles. */
  workspaceHref: string
}) {
  const { intake, flow, decisions, retest, jira } = report
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-6)' }}>
      <p style={{ margin: 0, color: 'var(--text-muted)' }}>
        {formatDate(String(report.window.from))} to {formatDate(String(report.window.to))}
      </p>

      <div style={GRID}>
        <KpiCard icon="bug" label="Reports" value={intake.reports} href={workspaceHref} />
        <KpiCard
          icon="layout-grid"
          label="Unique issues"
          value={intake.issues}
          href={workspaceHref}
        />
        <KpiCard
          icon="link-2"
          label="Duplicates"
          value={`${intake.duplicateReports} (${pct(intake.duplicateRate)})`}
          href={workspaceHref}
        />
      </div>

      <Section title="Intake">
        <DescriptionList
          items={[
            { label: 'Joined an issue automatically', value: String(intake.autoAttached) },
            { label: 'Came back after a fix', value: String(flow.recurredAfterFix) },
            { label: 'Reopened after a fix', value: pct(flow.reopenRate) },
          ]}
        />
      </Section>

      <Section title="How long it takes">
        <DescriptionList
          items={[
            { label: 'Median time to confirm', value: num(flow.medianHoursToConfirm, 'hours') },
            { label: 'Median time to fix', value: num(flow.medianDaysToFix, 'days') },
            { label: 'Median time to verify', value: num(flow.medianDaysToVerify, 'days') },
          ]}
        />
      </Section>

      <Section title="Issues by status (created in this window)">
        <Counts counts={report.byStatus} labels={STATUS_LABELS} />
      </Section>
      <Collapsed summary="Breakdown of open issues">
        <Section title="Open issues by priority">
          <Counts counts={report.byPriority} labels={PRIORITY_LABELS} />
        </Section>
        <Section title="Open issues by severity">
          <Counts counts={report.bySeverity} labels={SEVERITY_LABELS} />
        </Section>
      </Collapsed>

      <Section title="Decisions">
        <DescriptionList
          items={[
            { label: 'Severity set by a person', value: String(decisions.severityOverrides) },
            { label: 'Priority set by a person', value: String(decisions.priorityOverrides) },
            { label: 'Not a bug', value: String(decisions.notABug) },
          ]}
        />
        <Table
          ariaLabel="AI suggestions"
          columns={[
            { key: 'kind', header: 'AI suggestion', render: (r) => KIND_WORDS[r.kind] ?? r.kind },
            { key: 'accepted', header: 'Accepted', align: 'right', render: (r) => r.accepted },
            { key: 'rejected', header: 'Rejected', align: 'right', render: (r) => r.rejected },
            { key: 'open', header: 'Not reviewed', align: 'right', render: (r) => r.open },
          ]}
          rows={decisions.ai}
          rowKey={(r) => r.kind}
          emptyState={
            <p style={{ margin: 0, color: 'var(--text-muted)' }}>
              No AI suggestions in this window.
            </p>
          }
        />
      </Section>

      <Section title="Retesting">
        <DescriptionList
          items={[
            { label: 'Sent for retesting', value: String(retest.rounds) },
            { label: 'Verified', value: String(retest.verified) },
            { label: 'Reopened', value: String(retest.reopened) },
            { label: 'Waiting', value: String(retest.pending) },
            { label: 'Failed re-runs', value: String(retest.failedExecutions) },
          ]}
        />
        {report.repeatCatchers.length > 0 ? (
          <Table
            ariaLabel="Test cases that catch issues repeatedly"
            columns={[
              {
                key: 'title',
                header: 'Test case that catches issues repeatedly',
                render: (r) => r.title,
              },
              { key: 'catches', header: 'Failures', align: 'right', render: (r) => r.catches },
            ]}
            rows={report.repeatCatchers}
            rowKey={(r) => r.testCaseId}
          />
        ) : null}
      </Section>

      {report.areas.length > 0 ? (
        <Section title="Areas with the most issues">
          <Table
            ariaLabel="Areas with the most issues"
            columns={[
              { key: 'area', header: 'Area', render: (r) => r.area },
              { key: 'issues', header: 'Issues', align: 'right', render: (r) => r.issueCount },
              { key: 'reports', header: 'Reports', align: 'right', render: (r) => r.reportCount },
              {
                key: 'reopened',
                header: 'Reopened',
                align: 'right',
                render: (r) => r.reopenedCount,
              },
            ]}
            rows={report.areas}
            rowKey={(r) => r.area}
          />
        </Section>
      ) : null}

      <Section title="Jira">
        <DescriptionList
          items={[
            { label: 'Issues in Jira', value: String(jira.issuesInJira) },
            { label: 'Done in Jira', value: String(jira.doneInJira) },
            { label: 'Done in Jira, still open here', value: String(jira.doneInJiraOpenHere) },
          ]}
        />
      </Section>

      <Collapsed summary="Week by week">
        <Table
          ariaLabel="Week by week"
          columns={[
            { key: 'week', header: 'Week of', render: (r) => formatDate(String(r.weekStart)) },
            { key: 'reports', header: 'Reports', align: 'right', render: (r) => r.reports },
            { key: 'issues', header: 'New issues', align: 'right', render: (r) => r.issues },
            { key: 'fixed', header: 'Fixed', align: 'right', render: (r) => r.fixed },
          ]}
          rows={report.weekly}
          rowKey={(r) => String(r.weekStart)}
        />
      </Collapsed>
    </div>
  )
}
