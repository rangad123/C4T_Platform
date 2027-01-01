import { hasPermission, requirePermission } from '@/lib/auth/session'
import { AdminListPage } from '@/components/admin/AdminListPage'
import { Avatar } from '@/components/admin/Avatar'
import { Button } from '@/components/ds/core/Button'
import { ListFilters } from '@/components/admin/ListFilters'
import { StatusBadge, RoleBadge } from '@/components/admin/StatusBadge'
import { loadList, parsePage, pageHrefBuilder } from '@/lib/admin/list'
import { formatDate, personName, searchTerm, hasFilter } from '@/lib/admin/format'
import type { TableColumn } from '@/components/ds/admin/Table'
import { ROLES, USER_STATUSES, isOneOf } from '@/lib/domain/enums'

const PAGE_SIZE = 25
const BASE = '/app/admin/users'
const STATUSES = USER_STATUSES
const SORT_OPTIONS = [
  { value: 'createdAt', label: 'Created' },
  { value: 'email', label: 'Email' },
  { value: 'role', label: 'Role' },
  { value: 'status', label: 'Status' },
  { value: 'lastLoginAt', label: 'Last seen' },
] as const
const SORT_FIELDS = SORT_OPTIONS.map((o) => o.value)

interface UserRow {
  id: string
  email: string
  role: string
  status: string
  firstName: string | null
  lastName: string | null
  countryCode: string | null
  /** Their picture, when they have uploaded one. Absent falls back to initials. */
  avatarFileId: string | null
  emailVerifiedAt: string | null
  lastLoginAt: string | null
  createdAt: string
  orgMemberships: readonly { organisation: { id: string; name: string } }[]
  testerProfile: { id: string; status: string } | null
}

/**
 * `/app/admin/users` — every account on the platform, across all roles.
 *
 * This is the account-level view. Testers get their own page because a tester
 * is an account *plus* a profile, devices, skills and a rating history, none of
 * which fits in this table — so the two lists overlap by design and answer
 * different questions. This one answers "can this person sign in, and as what".
 *
 * "Never" in the last-seen column is a real signal, not a missing value: an
 * account created weeks ago that has never logged in is usually an invitation
 * that was never accepted.
 */
export default async function UsersPage({
  searchParams,
}: {
  searchParams: Promise<{
    role?: string
    status?: string
    search?: string
    page?: string
    sort?: string
    order?: string
  }>
}) {
  const viewer = await requirePermission('user.read')

  const params = await searchParams
  const role = isOneOf(ROLES, params.role as (typeof ROLES)[number]) ? params.role : undefined
  const status = STATUSES.includes(params.status as (typeof STATUSES)[number])
    ? params.status
    : undefined
  const search = searchTerm(params.search)
  const sort = SORT_FIELDS.includes(params.sort as (typeof SORT_FIELDS)[number])
    ? params.sort
    : undefined
  const order = params.order === 'asc' ? 'asc' : params.order === 'desc' ? 'desc' : undefined
  const page = parsePage(params.page)

  const result = await loadList<UserRow>('users', {
    page,
    limit: PAGE_SIZE,
    query: { role, status, search, sort, order },
  })

  const columns: readonly TableColumn<UserRow>[] = [
    {
      key: 'name',
      header: 'Name',
      render: (row) => (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--space-3)' }}>
          <Avatar name={personName(row)} fileId={row.avatarFileId} size="sm" />
          {personName(row)}
        </span>
      ),
      renderSecondary: (row) => row.email,
    },
    { key: 'role', header: 'Role', render: (row) => <RoleBadge role={row.role} /> },
    { key: 'status', header: 'Status', render: (row) => <StatusBadge status={row.status} /> },
    {
      key: 'org',
      header: 'Organisation',
      render: (row) =>
        row.orgMemberships.length > 0 ? (row.orgMemberships[0]?.organisation.name ?? '—') : '—',
      renderSecondary: (row) =>
        row.orgMemberships.length > 1 ? `+${row.orgMemberships.length - 1} more` : undefined,
    },
    {
      key: 'verified',
      header: 'Email',
      render: (row) => (row.emailVerifiedAt ? 'Verified' : 'Unverified'),
    },
    {
      key: 'lastLogin',
      header: 'Last seen',
      align: 'right',
      render: (row) => (row.lastLoginAt ? formatDate(row.lastLoginAt) : 'Never'),
      renderSecondary: (row) => `Joined ${formatDate(row.createdAt)}`,
    },
  ]

  return (
    <AdminListPage
      eyebrow="Accounts"
      title="Users"
      description="Every account and what it can sign in as. Testers also appear on their own page, which adds the profile, devices and rating history this table leaves out."
      crumbs={[{ label: 'Users' }]}
      result={result}
      columns={columns}
      rowKey={(row) => row.id}
      rowHref={(row) => `${BASE}/${row.id}`}
      hrefFor={pageHrefBuilder(BASE, { role, status, search, sort, order })}
      filtered={hasFilter([role, status, search])}
      permission="user.read"
      emptyIcon="user-check"
      emptyTitle="No users match"
      emptyDescription="Every account on the platform is listed here, including administrators."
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
              search={{ value: search, placeholder: 'Name or email' }}
              selects={[
                { name: 'role', label: 'Role', options: ROLES, value: role, allLabel: 'All roles' },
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
          {hasPermission(viewer, 'user.write') ? (
            <Button href="/app/admin/users/new" variant="primary" iconLeft="plus">
              New user
            </Button>
          ) : null}
        </div>
      }
    />
  )
}
