import Link from 'next/link'
import { redirect } from 'next/navigation'
import { Topbar } from '@/components/admin/Topbar'
import { ListFilters } from '@/components/admin/ListFilters'
import { Notice } from '@/components/admin/Notice'
import { Table } from '@/components/ds/admin/Table'
import { Pagination } from '@/components/ds/admin/Pagination'
import { EmptyState } from '@/components/ds/admin/EmptyState'
import { titleCase } from '@/lib/admin/format'
import {
  BUG_SEVERITIES,
  TRIAGE_ISSUE_STATUSES,
  TRIAGE_PRIORITIES,
  type IssueListRow,
} from '@/lib/triage/types'
import type { PageMeta } from '@/lib/api/types'
import { PRIORITY_LABELS, SEVERITY_LABELS, statusLabel } from '@/lib/triage/labels'
import { TriageOverview } from './TriageOverview'
import { backlogColumns } from './backlog-columns'
import { loadPickerProjects, loadWorkspace } from './load'
import { parseWorkspaceQuery, workspaceHref, type Portal, type WorkspaceParams } from './query'
import styles from './workspace.module.css'

const ROOTS = {
  admin: { label: 'Admin', href: '/app/admin' },
  customer: { label: 'Customer', href: '/app/customer' },
} as const

const NOTICES = {
  gone: { tone: 'warning', message: 'That issue is no longer available to you.' },
} as const

const DESCRIPTION =
  'Reports grouped into unique issues, in the order we recommend fixing them. Filter, sort or search, then open an issue to decide on it.'

/**
 * The Bug triage workspace, shared by the admin and customer portals. The
 * page has already checked the role; the API decides everything else.
 */
export async function TriageWorkspace({
  portal,
  params,
}: {
  portal: Portal
  params: WorkspaceParams
}) {
  const q = parseWorkspaceQuery(params)
  const base = `/app/${portal}/triage`
  const root = ROOTS[portal]

  if (!q.projectId) {
    const projects = await loadPickerProjects(q.search)
    if ('ok' in projects && projects.ok.length === 1 && !q.search)
      redirect(`${base}?projectId=${projects.ok[0]!.id}`)
    return (
      <>
        <Topbar root={root} crumbs={[{ label: 'Bug triage' }]} />
        <main id="main" className={styles.main}>
          <Header />
          <Notice code={params.notice} notices={NOTICES} />
          <section className={styles.section} aria-labelledby="triage-pick">
            <h2 id="triage-pick" className={styles.sectionTitle}>
              Pick a project
            </h2>
            <ListFilters
              action={base}
              search={{ value: q.search, placeholder: 'Project title or reference' }}
            />
            {'error' in projects ? (
              <EmptyState
                icon="alert-triangle"
                title="Couldn't load your projects"
                description="Refresh in a moment."
              />
            ) : projects.ok.length === 0 ? (
              <EmptyState
                icon="briefcase"
                title="No projects to triage"
                description="Projects you can see appear here."
              />
            ) : (
              <ul className={styles.picker}>
                {projects.ok.map((p) => (
                  <li key={p.id}>
                    <Link className={styles.pickerLink} href={`${base}?projectId=${p.id}`}>
                      <span>{p.title}</span>
                      <span className={styles.ref}>
                        {p.reference} · {titleCase(p.status)}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </main>
      </>
    )
  }

  const projectId = q.projectId
  const data = await loadWorkspace({ ...q, projectId })
  const crumbs = [{ label: 'Bug triage', href: base }, { label: data.projectTitle ?? 'Project' }]
  const denied =
    ('error' in data.insights && data.insights.error === 'denied') ||
    ('error' in data.backlog && data.backlog.error === 'denied')

  const keep = {
    projectId,
    search: q.search,
    status: q.status === 'open' ? undefined : q.status,
    severity: q.severity,
    priority: q.priority,
    sort: q.sort === 'fixOrder' ? undefined : q.sort,
    order: q.order,
  }
  const statusOptions = [
    { value: 'all', label: 'All' },
    ...TRIAGE_ISSUE_STATUSES.map((s) => ({ value: s, label: statusLabel(s).label })),
    ...(q.status.includes(',')
      ? [
          {
            value: q.status,
            label: q.status
              .split(',')
              .map((s) => statusLabel(s).label)
              .join(', '),
          },
        ]
      : []),
  ]

  return (
    <>
      <Topbar root={root} crumbs={crumbs} />
      <main id="main" className={styles.main}>
        <Header title={data.projectTitle} />
        <Notice code={params.notice} notices={NOTICES} />
        {denied ? (
          <EmptyState
            icon="lock"
            title="You cannot see triage for this project."
            description="Ask an administrator or the project manager for access."
          />
        ) : (
          <>
            {'ok' in data.insights ? (
              <TriageOverview insights={data.insights.ok} portal={portal} projectId={projectId} />
            ) : (
              <EmptyState
                icon="alert-triangle"
                title="Couldn't load the overview"
                description="The service is unreachable. Refresh in a moment."
              />
            )}
            <section className={styles.section} aria-labelledby="triage-backlog">
              <h2 id="triage-backlog" className={styles.sectionTitle}>
                Prioritised backlog
              </h2>
              <ListFilters
                action={base}
                hidden={{ projectId }}
                search={{ value: q.search, placeholder: 'Title or reference' }}
                selects={[
                  {
                    name: 'status',
                    label: 'Status',
                    options: statusOptions,
                    value: keep.status,
                    allLabel: 'Open',
                  },
                  {
                    name: 'severity',
                    label: 'Severity',
                    options: BUG_SEVERITIES.map((s) => ({
                      value: s,
                      label: SEVERITY_LABELS[s].label,
                    })),
                    value: q.severity,
                    allLabel: 'All severities',
                  },
                  {
                    name: 'priority',
                    label: 'Priority',
                    options: TRIAGE_PRIORITIES.map((p) => ({
                      value: p,
                      label: PRIORITY_LABELS[p].label,
                    })),
                    value: q.priority,
                    allLabel: 'All priorities',
                  },
                ]}
                sort={{
                  name: 'sort',
                  orderName: 'order',
                  options: [
                    { value: 'lastReportedAt', label: 'Last reported' },
                    { value: 'firstReportedAt', label: 'First reported' },
                  ],
                  value: keep.sort,
                  order: q.order,
                }}
              />
              <p className={styles.muted}>
                Default order is the recommended fix order. Severity and priority filter the value
                shown: a person&apos;s, else the suggested one.
              </p>
              {q.note ? <p className={styles.note}>{q.note}</p> : null}
              {'error' in data.backlog ? (
                <EmptyState
                  icon="alert-triangle"
                  title="Couldn't load the backlog"
                  description="The service is unreachable. Refresh in a moment."
                />
              ) : (
                <BacklogResult
                  backlog={data.backlog.ok}
                  filtered={q.filtered}
                  base={base}
                  hrefFor={(page) =>
                    workspaceHref(portal, { ...keep, page: page > 1 ? page : undefined })
                  }
                />
              )}
            </section>
          </>
        )}
      </main>
    </>
  )
}

function Header({ title }: { title?: string | null }) {
  return (
    <header className={styles.header}>
      <p className={`c4t-eyebrow ${styles.eyebrow}`}>Delivery</p>
      <h1 className={`c4t-display-md ${styles.title}`}>
        {title ? `Bug triage: ${title}` : 'Bug triage'}
      </h1>
      <p className={styles.lede}>{DESCRIPTION}</p>
    </header>
  )
}

function BacklogResult({
  backlog,
  filtered,
  base,
  hrefFor,
}: {
  backlog: { items: IssueListRow[]; meta: PageMeta }
  filtered: boolean
  base: string
  hrefFor: (page: number) => string
}) {
  if (backlog.items.length === 0) {
    return filtered ? (
      <EmptyState variant="inline" icon="search" title="No issues match these filters." />
    ) : (
      <EmptyState
        icon="inbox"
        title="No issues in triage yet."
        description="Reports appear here as testers file them."
      />
    )
  }
  return (
    <>
      <Table
        ariaLabel="Prioritised backlog"
        columns={backlogColumns()}
        rows={backlog.items}
        rowKey={(r) => r.id}
        rowHref={(r) => `${base}/${r.id}`}
      />
      <Pagination
        page={backlog.meta.page}
        totalPages={Math.max(1, backlog.meta.totalPages)}
        total={backlog.meta.total}
        limit={backlog.meta.limit}
        hrefFor={hrefFor}
      />
    </>
  )
}
