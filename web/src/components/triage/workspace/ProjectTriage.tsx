import { Panel } from '@/components/admin/Panel'
import { ListFilters } from '@/components/admin/ListFilters'
import { Notice } from '@/components/admin/Notice'
import { Table } from '@/components/ds/admin/Table'
import { Pagination } from '@/components/ds/admin/Pagination'
import { EmptyState } from '@/components/ds/admin/EmptyState'
import { AutoRefresh } from '@/components/triage/run/AutoRefresh'
import { TriageAllButton, TriageBatchProgress } from '@/components/triage/run/TriageControls'
import { formatDateTime } from '@/lib/admin/format'
import type { SessionUser } from '@/lib/api/types'
import { statusLabel } from '@/lib/triage/labels'
import { statesByIssue, summaryLines, toTriage } from '@/lib/triage/run'
import { TRIAGE_ISSUE_STATUSES } from '@/lib/triage/types'
import { backlogColumns } from './backlog-columns'
import { loadAiKeys, loadWorkspace } from './load'
import { parseWorkspaceQuery, workspaceHref, type Portal, type WorkspaceParams } from './query'
import styles from './workspace.module.css'

/** The project page tab that holds the project's Bug triage. */
export const TRIAGE_TAB = { value: 'triage', label: 'Bug triage', icon: 'list-ordered' } as const

/**
 * Who gets the tab. Mirrors the API's `triageScope`: admins; sub-admins with
 * bug.read or who manage this project; customers (the page is already their
 * organisation's). Testers and users never.
 */
export function seesProjectTriage(
  user: Pick<SessionUser, 'id' | 'role' | 'permissions'>,
  managerIds: readonly string[],
): boolean {
  if (user.role === 'CUSTOMER' || user.role === 'ADMIN') return true
  if (user.role !== 'SUB_ADMIN') return false
  return user.permissions.includes('bug.read') || managerIds.includes(user.id)
}

const NOTICES = {
  gone: { tone: 'warning', message: 'That issue is no longer available to you.' },
} as const

/**
 * The tab body, both portals: what triage has done, then the triaged issues.
 * "Triage all" shows when the API says the reader may run triage.
 */
export async function ProjectTriage({
  portal,
  projectId,
  params,
}: {
  portal: Portal
  projectId: string
  params: WorkspaceParams & { triageError?: string }
}) {
  const q = parseWorkspaceQuery({ ...params, projectId })
  const data = await loadWorkspace({ ...q, projectId })

  if (
    ('error' in data.state && data.state.error === 'denied') ||
    ('error' in data.backlog && data.backlog.error === 'denied')
  ) {
    return (
      <EmptyState
        icon="lock"
        title="You cannot see triage for this project."
        description="Ask an administrator or the project manager for access."
      />
    )
  }

  const tab = workspaceHref(portal, { projectId })
  const keep = {
    projectId,
    search: q.search,
    status: q.status === 'open' ? undefined : q.status,
    severity: q.severity,
    priority: q.priority,
    sort: q.sort === 'fixOrder' ? undefined : q.sort,
    order: q.order,
  }
  const view = 'ok' in data.state ? data.state.ok : null
  const summary = view?.summary ?? null
  const canRun = view?.canRun ?? false
  const byIssue = statesByIssue(view?.bugs ?? [])
  const aiKeys = canRun && summary && toTriage(summary) > 0 ? await loadAiKeys(projectId) : null
  const statusOptions = [
    { value: 'all', label: 'All' },
    ...TRIAGE_ISSUE_STATUSES.map((s) => ({ value: s, label: statusLabel(s).label })),
  ]

  return (
    <div className={styles.section}>
      <AutoRefresh active={canRun && Boolean(summary?.running)} projectId={projectId} />
      <Notice code={params.notice} notices={NOTICES} />
      {canRun && params.triageError ? (
        <p role="alert" className={styles.muted}>
          {params.triageError.slice(0, 300)}
        </p>
      ) : null}
      <Panel
        title="Triage summary"
        actions={
          canRun && summary ? (
            <TriageAllButton projectId={projectId} back={tab} summary={summary} aiKeys={aiKeys} />
          ) : undefined
        }
      >
        <TriageBatchProgress progress={view?.progress ?? null} />
        {summary ? (
          <ul className={styles.summary}>
            {summaryLines(summary, canRun).map((line) => (
              <li key={line}>{line}</li>
            ))}
            {summary.lastAnalysedAt ? (
              <li className={styles.muted}>
                Last AI analysis {formatDateTime(summary.lastAnalysedAt)}.
              </li>
            ) : null}
          </ul>
        ) : (
          <p className={styles.muted}>Couldn&apos;t load the summary. Refresh in a moment.</p>
        )}
        {'ok' in data.activity && data.activity.ok.items.length > 0 ? (
          <>
            <h3 className={styles.subheading}>What triage did, and why</h3>
            <ul className={styles.activity}>
              {data.activity.ok.items.map((item, i) => (
                <li key={`${item.at}-${i}`}>
                  <a className={styles.link} href={`/app/${portal}/triage/${item.issueId}`}>
                    {item.what}
                  </a>
                  <span className={styles.muted}>
                    {formatDateTime(item.at)}
                    {item.why ? ` · Why: ${item.why}` : ''}
                  </span>
                </li>
              ))}
            </ul>
            {data.activity.ok.truncated ? (
              <p className={styles.muted}>Showing the latest {data.activity.ok.items.length}.</p>
            ) : null}
          </>
        ) : null}
      </Panel>

      <ListFilters
        action={tab.split('?')[0]!}
        hidden={{ section: 'triage' }}
        search={{ value: q.search, placeholder: 'Title or reference' }}
        selects={[
          {
            name: 'status',
            label: 'Status',
            options: statusOptions,
            value: keep.status,
            allLabel: 'Open',
          },
        ]}
      />
      {'error' in data.backlog ? (
        <EmptyState
          icon="alert-triangle"
          title="Couldn't load the issues"
          description="The service is unreachable. Refresh in a moment."
        />
      ) : data.backlog.ok.items.length === 0 ? (
        q.filtered ? (
          <EmptyState variant="inline" icon="search" title="No issues match these filters." />
        ) : (
          <EmptyState
            icon="inbox"
            title="No triaged bugs yet."
            description={
              canRun
                ? 'Click Triage on a bug, or Triage all.'
                : 'Bugs appear here once they have been triaged.'
            }
          />
        )
      ) : (
        <>
          <Table
            ariaLabel="Triaged issues"
            columns={backlogColumns(byIssue)}
            rows={data.backlog.ok.items}
            rowKey={(r) => r.id}
            rowHref={(r) => `/app/${portal}/triage/${r.id}`}
          />
          <Pagination
            page={data.backlog.ok.meta.page}
            totalPages={Math.max(1, data.backlog.ok.meta.totalPages)}
            total={data.backlog.ok.meta.total}
            limit={data.backlog.ok.meta.limit}
            hrefFor={(page) =>
              workspaceHref(portal, { ...keep, page: page > 1 ? page : undefined })
            }
          />
        </>
      )}
    </div>
  )
}
