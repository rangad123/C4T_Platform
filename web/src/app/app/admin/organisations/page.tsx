import { hasPermission, requirePermission } from '@/lib/auth/session'
import { AdminListPage } from '@/components/admin/AdminListPage'
import { Avatar } from '@/components/admin/Avatar'
import { CountryFlag } from '@/components/admin/CountryFlag'
import { Button } from '@/components/ds/core/Button'
import { ListFilters } from '@/components/admin/ListFilters'
import { StatusBadge } from '@/components/admin/StatusBadge'
import { loadList, parsePage, pageHrefBuilder } from '@/lib/admin/list'
import { formatDate, searchTerm, hasFilter } from '@/lib/admin/format'
import type { TableColumn } from '@/components/ds/admin/Table'
import { ORGANISATION_STATUSES } from '@/lib/domain/enums'

const PAGE_SIZE = 25
const BASE = '/app/admin/organisations'
const STATUSES = ORGANISATION_STATUSES
const SORT_OPTIONS = [
  { value: 'createdAt', label: 'Created' },
  { value: 'updatedAt', label: 'Last updated' },
  { value: 'name', label: 'Name' },
  { value: 'status', label: 'Status' },
] as const
const SORT_FIELDS = SORT_OPTIONS.map((o) => o.value)

interface OrganisationRow {
  id: string
  name: string
  slug: string
  status: string
  industry: string | null
  contactEmail: string | null
  contactPhone: string | null
  city: string | null
  countryCode: string | null
  onboardedAt: string | null
  createdAt: string
  logoFileId: string | null
  _count: { members: number; projects: number }
}

/**
 * `/app/admin/organisations` — every customer organisation on the platform.
 *
 * Defaults to ACTIVE, the same idea as the Testers page defaulting to
 * VERIFIED: a plain "everyone" view was mostly PENDING applications rather
 * than the working customer base. Pick "All statuses" (or "Pending") from
 * the dropdown to see what is waiting on approval.
 *
 * The API scopes this list by caller rather than by permission: an admin sees
 * all organisations, a customer sees only theirs. The route is still gated to
 * ADMIN/SUB_ADMIN by the layout, so reaching this page at all means the wider
 * view — but a sub-admin without `organisation.read` still gets a 403 from the
 * API, which `loadList` turns into the forbidden empty state.
 */
export default async function OrganisationsPage({
  searchParams,
}: {
  searchParams: Promise<{
    status?: string
    search?: string
    page?: string
    sort?: string
    order?: string
  }>
}) {
  const viewer = await requirePermission('organisation.read')

  const params = await searchParams
  // Absent entirely (first load) defaults to ACTIVE. Present but empty means
  // the reader explicitly chose "All statuses" — see the same distinction on
  // the Testers page.
  const status =
    params.status === undefined
      ? 'ACTIVE'
      : STATUSES.includes(params.status as (typeof STATUSES)[number])
        ? params.status
        : undefined
  const search = searchTerm(params.search)
  const sort = SORT_FIELDS.includes(params.sort as (typeof SORT_FIELDS)[number])
    ? params.sort
    : undefined
  const order = params.order === 'asc' ? 'asc' : params.order === 'desc' ? 'desc' : undefined
  const page = parsePage(params.page)

  const result = await loadList<OrganisationRow>('organisations', {
    page,
    limit: PAGE_SIZE,
    query: { status, search, sort, order },
  })

  const columns: readonly TableColumn<OrganisationRow>[] = [
    {
      key: 'name',
      header: 'Organisation',
      render: (row) => (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--space-3)' }}>
          <Avatar name={row.name} fileId={row.logoFileId} size="sm" />
          {row.name}
        </span>
      ),
      renderSecondary: (row) => row.contactEmail ?? row.slug,
    },
    {
      key: 'industry',
      header: 'Industry',
      render: (row) => row.industry ?? '—',
      renderSecondary: (row) => (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--space-2)' }}>
          <CountryFlag countryCode={row.countryCode} size={14} />
          <span>{[row.city, row.countryCode].filter(Boolean).join(', ') || undefined}</span>
        </span>
      ),
    },
    { key: 'status', header: 'Status', render: (row) => <StatusBadge status={row.status} /> },
    {
      key: 'phone',
      header: 'Phone',
      // Owns a `tel:` link — must not be wrapped in the row link.
      interactive: true,
      render: (row) =>
        row.contactPhone ? (
          <a href={`tel:${row.contactPhone}`} style={{ color: 'var(--text-primary)' }}>
            {row.contactPhone}
          </a>
        ) : (
          '—'
        ),
    },
    {
      key: 'members',
      header: 'Members',
      align: 'right',
      render: (row) => row._count.members,
    },
    {
      key: 'projects',
      header: 'Projects',
      align: 'right',
      render: (row) => row._count.projects,
    },
    {
      key: 'onboarded',
      header: 'Onboarded',
      align: 'right',
      render: (row) => formatDate(row.onboardedAt ?? row.createdAt),
    },
  ]

  return (
    <AdminListPage
      eyebrow="Accounts"
      title="Organisations"
      description="Every customer organisation, with the size of its team and how many projects it has run. Approve a pending application, freeze an account, or open one to see its members."
      crumbs={[{ label: 'Organisations' }]}
      result={result}
      columns={columns}
      rowKey={(row) => row.id}
      rowHref={(row) => `${BASE}/${row.id}`}
      hrefFor={pageHrefBuilder(BASE, { status, search, sort, order })}
      filtered={hasFilter([status, search])}
      permission="organisation.read"
      emptyIcon="building-2"
      emptyTitle="No organisations yet"
      emptyDescription="An organisation appears here when a lead is converted, or when you create one directly."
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
              search={{ value: search, placeholder: 'Name, slug or contact email' }}
              selects={[
                {
                  name: 'status',
                  label: 'Status',
                  options: STATUSES,
                  value: status,
                  allLabel: 'All statuses',
                },
              ]}
              sort={{ name: 'sort', orderName: 'order', options: SORT_OPTIONS, value: sort, order }}
            />
          </div>
          <Button href="/app/admin/organisations/plans" variant="secondary" iconLeft="credit-card">
            Plans
          </Button>
          {hasPermission(viewer, 'organisation.write') ? (
            <Button href="/app/admin/organisations/new" variant="primary" iconLeft="plus">
              New organisation
            </Button>
          ) : null}
        </div>
      }
    />
  )
}
