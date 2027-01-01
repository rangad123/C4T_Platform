import { Avatar } from '@/components/admin/Avatar'
import { hasPermission, requirePermission } from '@/lib/auth/session'
import { AdminListPage } from '@/components/admin/AdminListPage'
import { Button } from '@/components/ds/core/Button'
import { ListFilters } from '@/components/admin/ListFilters'
import { StatusBadge } from '@/components/admin/StatusBadge'
import { loadList, parsePage, pageHrefBuilder } from '@/lib/admin/list'
import { formatDate, titleCase, searchTerm, hasFilter } from '@/lib/admin/format'
import type { TableColumn } from '@/components/ds/admin/Table'
import { PROJECT_PRIORITIES, PROJECT_STATUSES } from '@/lib/domain/enums'

const PAGE_SIZE = 25
const BASE = '/app/admin/projects'
const STATUSES = PROJECT_STATUSES
const PRIORITIES = PROJECT_PRIORITIES
const SORT_OPTIONS = [
  { value: 'createdAt', label: 'Created' },
  { value: 'updatedAt', label: 'Last updated' },
  { value: 'title', label: 'Title' },
  { value: 'status', label: 'Status' },
  { value: 'priority', label: 'Priority' },
  { value: 'startDate', label: 'Start date' },
  { value: 'endDate', label: 'End date' },
] as const
const SORT_FIELDS = SORT_OPTIONS.map((o) => o.value)

interface ProjectRow {
  id: string
  reference: string
  title: string
  summary: string | null
  status: string
  priority: string
  platformTargets: readonly string[]
  startDate: string | null
  endDate: string | null
  progressPercent: number
  createdAt: string
  organisation: { id: string; name: string; slug: string } | null
  /** The application under test, when one was uploaded. */
  logo: { id: string } | null
  createdBy: { id: string; firstName: string | null; lastName: string | null } | null
  _count: { bugs: number; assignments: number }
  /**
   * People, not roster rows — a tester on two builds of this project counts
   * once here, matching every other headcount on the platform. `_count.
   * assignments` above stays a literal row count for anything that wants it.
   */
  distinctTesterCount: number
}

/**
 * `/app/admin/projects` — every test cycle across all organisations.
 *
 * Progress is rendered as a bar rather than a number because the useful read is
 * comparative — scanning a column of bars finds the stalled project faster than
 * reading a column of percentages.
 */
export default async function ProjectsPage({
  searchParams,
}: {
  searchParams: Promise<{
    status?: string
    priority?: string
    search?: string
    page?: string
    sort?: string
    order?: string
  }>
}) {
  const viewer = await requirePermission('project.read')

  const params = await searchParams
  const status = STATUSES.includes(params.status as (typeof STATUSES)[number])
    ? params.status
    : undefined
  const priority = PRIORITIES.includes(params.priority as (typeof PRIORITIES)[number])
    ? params.priority
    : undefined
  const search = searchTerm(params.search)
  const sort = SORT_FIELDS.includes(params.sort as (typeof SORT_FIELDS)[number])
    ? params.sort
    : undefined
  const order = params.order === 'asc' ? 'asc' : params.order === 'desc' ? 'desc' : undefined
  const page = parsePage(params.page)

  const result = await loadList<ProjectRow>('projects', {
    page,
    limit: PAGE_SIZE,
    query: { status, priority, search, sort, order },
  })

  const columns: readonly TableColumn<ProjectRow>[] = [
    {
      key: 'title',
      header: 'Project',
      render: (row) => (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--space-3)' }}>
          <Avatar name={row.title} fileId={row.logo?.id ?? null} size="sm" shape="rounded" />
          <span>{row.title}</span>
        </span>
      ),
      renderSecondary: (row) => [row.reference, row.organisation?.name].filter(Boolean).join(' · '),
    },
    { key: 'status', header: 'Status', render: (row) => <StatusBadge status={row.status} /> },
    {
      key: 'priority',
      header: 'Priority',
      render: (row) => titleCase(row.priority),
    },
    {
      key: 'progress',
      header: 'Progress',
      width: 140,
      render: (row) => (
        <span
          style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)' }}
          aria-label={`${row.progressPercent}% complete`}
        >
          <span
            aria-hidden="true"
            style={{
              flex: 1,
              height: 6,
              borderRadius: 'var(--radius-full)',
              background: 'var(--surface-sunken)',
              border: '1px solid var(--border-subtle)',
              overflow: 'hidden',
            }}
          >
            <span
              style={{
                display: 'block',
                height: '100%',
                width: `${Math.max(0, Math.min(100, row.progressPercent))}%`,
                background: 'var(--accent-base)',
              }}
            />
          </span>
          <span style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--text-secondary)' }}>
            {row.progressPercent}%
          </span>
        </span>
      ),
    },
    {
      key: 'bugs',
      header: 'Bugs',
      align: 'right',
      render: (row) => row._count.bugs,
    },
    {
      key: 'testers',
      header: 'Testers',
      align: 'right',
      render: (row) => row.distinctTesterCount,
    },
    {
      key: 'start',
      header: 'Started',
      align: 'right',
      render: (row) => formatDate(row.startDate ?? row.createdAt),
    },
  ]

  return (
    <AdminListPage
      eyebrow="Delivery"
      title="Projects"
      description="Every test cycle across all organisations, newest first. Progress is the figure the project owner reported, not a computed one."
      crumbs={[{ label: 'Projects' }]}
      result={result}
      columns={columns}
      rowKey={(row) => row.id}
      rowHref={(row) => `${BASE}/${row.id}`}
      hrefFor={pageHrefBuilder(BASE, { status, priority, search, sort, order })}

      filtered={hasFilter([status, priority, search])}
      permission="project.read"
      emptyIcon="briefcase"
      emptyTitle="No projects yet"
      emptyDescription="A project appears here once a customer submits one, or when you create it on their behalf."
      toolbar={
        <div
          style={{
            display: 'flex',
            gap: 'var(--space-3)',
            alignItems: 'flex-end',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ flex: 1, minWidth: 280 }}>
            <ListFilters
              action={BASE}
              search={{ value: search, placeholder: 'Title or reference' }}
              selects={[
                {
                  name: 'status',
                  label: 'Status',
                  options: STATUSES,
                  value: status,
                  allLabel: 'All statuses',
                },
                {
                  name: 'priority',
                  label: 'Priority',
                  options: PRIORITIES,
                  value: priority,
                  allLabel: 'All priorities',
                },
              ]}
              sort={{ name: 'sort', orderName: 'order', options: SORT_OPTIONS, value: sort, order }}
            />
          </div>
          {hasPermission(viewer, 'project.write') ? (
            <Button href="/app/admin/projects/new" variant="primary" iconLeft="plus">
              New project
            </Button>
          ) : null}
        </div>
      }
    />
  )
}
