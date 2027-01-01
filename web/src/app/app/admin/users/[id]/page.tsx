import Link from 'next/link'
import { notFound } from 'next/navigation'
import { DetailShell } from '@/components/admin/DetailShell'
import { SectionTabs, resolveSection, type SectionTab } from '@/components/admin/SectionTabs'
import { Panel } from '@/components/admin/Panel'
import { Modal } from '@/components/admin/Modal'
import { Notice, type NoticeCopy } from '@/components/admin/Notice'
import { ConfirmSubmit } from '@/components/admin/ConfirmSubmit'
import { DescriptionList } from '@/components/admin/DescriptionList'
import { CountryLabel } from '@/components/admin/CountryFlag'
import { RoleBadge, StatusBadge } from '@/components/admin/StatusBadge'
import { Table, type TableColumn } from '@/components/ds/admin/Table'
import { EmptyState } from '@/components/ds/admin/EmptyState'
import { Badge } from '@/components/ds/core/Badge'
import { Button } from '@/components/ds/core/Button'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { Checkbox } from '@/components/ds/forms/Checkbox'
import { Field } from '@/components/ds/forms/Field'
import { Input } from '@/components/ds/forms/Input'
import { PhoneNumberField } from '@/components/ds/forms/PhoneNumberField'
import { Select } from '@/components/ds/forms/Select'
import { Textarea } from '@/components/ds/forms/Textarea'
import { TrackedForm } from '@/components/ds/forms/TrackedForm'
import { serverFetch, serverFetchOrNull } from '@/lib/api/server'
import { ApiError } from '@/lib/api/types'
import { hasPermission, requirePermission } from '@/lib/auth/session'
import { formatDate, formatMoney, personName, stars, titleCase } from '@/lib/admin/format'
import { owedAmounts, type OtherWallet } from '@/lib/domain/payout-gate'
import {
  archiveUserAccount,
  changeUserRole,
  changeUserStatus,
  resendVerificationEmail,
  setSubAdminPermissions,
  updateUserIdentity,
} from './actions'
import { CountrySelect } from '@/components/ds/forms/CountrySelect'
import { timezoneOptions, withCurrent } from '@/lib/geo/source'
import { ROLES, USER_STATUSES } from '@/lib/domain/enums'
import { AiStudioAccessPanel } from '@/components/admin/AiStudioAccessPanel'
import { isAiStudioCode } from '@/lib/admin/ai-studio-access'

/**
 * `/app/admin/users/[id]` — one account, everything an administrator can change
 * about it, and the §2.2 "Sub-Admin Permissions" editor.
 *
 * The page is deliberately several small forms rather than one big one. Each
 * panel maps to exactly one API call (PATCH the profile, POST the role, POST the
 * status, PUT the grants, DELETE the account), so a rejected write only ever
 * loses the fields in the panel that was submitted, and the audit entry the API
 * records names one intent instead of five.
 *
 * Three permissions are in play and they are not the same thing:
 *
 *   user.read       — see this page at all
 *   user.write      — change the identity, role, status; archive the account
 *   subadmin.manage — read the permission catalogue and edit a sub-admin's grants,
 *                     and anyone's AI Studio access
 *
 * The AI Studio features are edited in their own panel for customers, testers
 * and sub-admins alike, so the sub-admin editor leaves that group out and saves
 * with `scope: 'back_office'`: neither panel's save can wipe the other's grants.
 *
 * A viewer holding only `user.read` gets the same page with every form replaced
 * by the values it would have edited, rather than forms that 403 on submit.
 */

const BASE = '/app/admin/users'

const NOTICES: Record<string, NoticeCopy> = {
  'identity-saved': { tone: 'success', message: 'Identity updated.' },
  'archive-forbidden': { tone: 'error', message: 'This account is not yours to archive.' },
  'archive-blocked': {
    tone: 'error',
    message:
      'This account cannot be archived. It may be the last administrator, or the only owner of a team that has other members: make one of them an owner first.',
  },
  'archive-failed': { tone: 'error', message: 'The account could not be archived. Try again.' },
  'role-saved': { tone: 'success', message: 'Role updated.' },
  'status-saved': { tone: 'success', message: 'Status updated.' },
  'permissions-saved': { tone: 'success', message: 'Permissions updated.' },
  forbidden: {
    tone: 'error',
    message:
      'That is not yours to change. Only an administrator can change an administrator, changing a sub-admin needs the subadmin.manage permission, and you can only grant permissions you hold.',
  },
  invalid: {
    tone: 'error',
    message: 'Something on that form was not valid. Check it and try again.',
  },
  conflict: { tone: 'error', message: 'That could not be changed in its current state.' },
  'last-admin': {
    tone: 'error',
    message:
      'This is the last active administrator, so the account must stay an active administrator.',
  },
  'last-owner': {
    tone: 'error',
    message:
      'This person is the only owner of a team that has other members. Make one of them an owner first.',
  },
  'verification-resent': { tone: 'success', message: 'A new verification email has been sent.' },
  'already-verified': { tone: 'success', message: 'This account has already verified its email.' },
  failed: { tone: 'error', message: 'That did not save. Try again in a moment.' },
}

/**
 * A role change away from tester is refused while the tester is still owed
 * money. The notice names the amount, read from the wallet; a viewer who may
 * not read transactions gets the same sentence without it.
 */
async function testerOwedNotice(userId: string): Promise<NoticeCopy> {
  const next = 'Pay it out before changing their role.'
  const wallet = await serverFetchOrNull<OtherWallet & { otherWallets?: OtherWallet[] }>(
    `transactions/payouts/${userId}`,
  )
  const amounts = wallet ? owedAmounts([wallet, ...(wallet.otherWallets ?? [])], formatMoney) : null
  return {
    tone: 'error',
    message: amounts
      ? `This tester is still owed ${amounts}. ${next}`
      : `This tester is still owed money. ${next}`,
  }
}

const STATUSES = USER_STATUSES

const ROLE_OPTIONS = ROLES.map((role) => ({ value: role, label: titleCase(role) }))
const STATUS_OPTIONS = STATUSES.map((status) => ({ value: status, label: titleCase(status) }))

interface PermissionEntry {
  /** Absent when the API falls back to its in-code catalogue. */
  id?: string
  code: string
  group: string
  label: string
  description?: string
}

interface GrantEntry {
  id?: string
  code: string
  group: string
  label: string
  grantedAt?: string
}

interface UserDetail {
  id: string
  email: string
  role: string
  status: string
  firstName: string | null
  lastName: string | null
  phone: string | null
  countryCode: string | null
  timezone: string | null
  avatarFileId: string | null
  emailVerifiedAt: string | null
  lastLoginAt: string | null
  createdAt: string
  updatedAt: string
  permissions: readonly { permission: { code: string; label: string; group: string } }[]
  orgMemberships: readonly {
    orgRole: string
    organisation: { id: string; name: string; status: string }
  }[]
  /** `ratingAverage` is a Prisma Decimal, which serialises as a string. */
  testerProfile: { id: string; status: string; ratingAverage: number | string | null } | null
  _count: { bugsReported: number; assignments: number; projectsCreated: number }
}

interface MembershipRow {
  id: string
  name: string
  status: string
  orgRole: string
}

const formStyle = {
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 'var(--space-6)',
}

const fieldGridStyle = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
  gap: 'var(--space-5) var(--space-6)',
}

const noteStyle = {
  margin: 0,
  color: 'var(--text-muted)',
  fontSize: 'var(--type-body-sm-size)',
  lineHeight: 1.55,
}

/** Groups the catalogue in the order the API returned it (group, then code). */
function groupCatalogue(catalogue: readonly PermissionEntry[]) {
  const groups: { group: string; items: PermissionEntry[] }[] = []
  for (const entry of catalogue) {
    const bucket = groups.find((candidate) => candidate.group === entry.group)
    if (bucket) bucket.items.push(entry)
    else groups.push({ group: entry.group, items: [entry] })
  }
  return groups
}

function ratingLabel(value: number | string | null): string {
  if (value === null || value === '') return '—'
  const score = Number(value)
  if (!Number.isFinite(score)) return '—'
  return `${stars(score)} ${score.toFixed(1)}`
}

export default async function UserDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{
    section?: string
    edit?: string
    notice?: string
    aiPreset?: string
    aiStudioNotice?: string
    aiStudioReason?: string
  }>
}) {
  const { id } = await params
  const viewer = await requirePermission('user.read', `${BASE}/${id}`)

  let user: UserDetail | null = null
  let loadError: 'forbidden' | 'not_found' | 'unknown' | null = null

  try {
    // `serverFetch` unwraps the `{ data }` envelope — this IS the user.
    user = await serverFetch<UserDetail>(`users/${id}`)
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) loadError = 'not_found'
    else if (err instanceof ApiError && err.status === 403) loadError = 'forbidden'
    else loadError = 'unknown'
  }

  if (loadError === 'not_found') notFound()

  if (loadError !== null || user === null) {
    const forbidden = loadError === 'forbidden'
    return (
      <DetailShell
        crumbs={[{ label: 'Users', href: BASE }, { label: forbidden ? 'Restricted' : 'Error' }]}
        eyebrow="Accounts"
        title={forbidden ? 'Restricted account' : 'Account unavailable'}
      >
        <EmptyState
          icon={forbidden ? 'lock' : 'alert-triangle'}
          title={forbidden ? "You don't have access to this account" : "Couldn't load this account"}
          description={
            forbidden
              ? 'Ask an administrator to grant you the user.read permission.'
              : 'The users service is unreachable. Refresh in a moment.'
          }
          action={
            <Button href={BASE} variant="secondary" iconLeft="arrow-left">
              Back to users
            </Button>
          }
        />
      </DetailShell>
    )
  }

  const canWrite = hasPermission(viewer, 'user.write')
  const canManageSubAdmins = hasPermission(viewer, 'subadmin.manage')
  const isSubAdmin = user.role === 'SUB_ADMIN'
  const isSelf = viewer.id === user.id
  const displayName = personName(user)
  /*
    The API's own rules, so a form is offered only where its save can succeed:
    only an administrator changes an administrator account (`assertMayManage`),
    and a sub-admin's role, status and archive also need subadmin.manage
    (archiving yourself does not). Without these, every save was refused.
  */
  const canEditAccount = canWrite && (viewer.role === 'ADMIN' || user.role !== 'ADMIN')
  const canChangeAccess = canEditAccount && (!isSubAdmin || canManageSubAdmins)
  const canArchive = canEditAccount && (!isSubAdmin || canManageSubAdmins || isSelf)
  const accessNote = !canWrite
    ? null
    : !canEditAccount
      ? 'Only an administrator can change an administrator account.'
      : !canChangeAccess
        ? "Changing a sub-admin's role or status needs the subadmin.manage permission."
        : null

  // The grant set embedded in the detail read needs only user.read, so it stays
  // the fallback when the dedicated permissions endpoints are out of reach.
  const embeddedGrants: GrantEntry[] = user.permissions
    .map((entry) => entry.permission)
    .filter((grant) => !isAiStudioCode(grant.code))

  let catalogue: PermissionEntry[] = []
  let grants: GrantEntry[] = embeddedGrants
  let permissionsError: 'forbidden' | 'unknown' | null = null

  if (isSubAdmin) {
    if (!canManageSubAdmins) {
      permissionsError = 'forbidden'
    } else {
      try {
        const [catalogueResult, grantsResult] = await Promise.all([
          serverFetch<PermissionEntry[]>('users/permissions/catalogue'),
          serverFetch<GrantEntry[]>(`users/${id}/permissions`),
        ])
        catalogue = catalogueResult.filter((entry) => !isAiStudioCode(entry.code))
        grants = grantsResult.filter((grant) => !isAiStudioCode(grant.code))
      } catch (err) {
        permissionsError = err instanceof ApiError && err.status === 403 ? 'forbidden' : 'unknown'
      }
    }
  }

  const grantedCodes = new Set(grants.map((grant) => grant.code))
  const permissionGroups = groupCatalogue(catalogue)
  const permissionsEditable = canManageSubAdmins && !isSelf && permissionGroups.length > 0

  const membershipRows: MembershipRow[] = user.orgMemberships.map((membership) => ({
    id: membership.organisation.id,
    name: membership.organisation.name,
    status: membership.organisation.status,
    orgRole: membership.orgRole,
  }))

  const membershipColumns: readonly TableColumn<MembershipRow>[] = [
    { key: 'name', header: 'Organisation', render: (row) => row.name },
    { key: 'orgRole', header: 'Membership', render: (row) => titleCase(row.orgRole) },
    {
      key: 'status',
      header: 'Status',
      align: 'right',
      render: (row) => <StatusBadge status={row.status} />,
    },
  ]

  /*
    Two of the four sections are conditional — a customer has no permission
    grid, and a read-only viewer gets no danger zone — so the tab set is
    built here rather than declared at module scope. `resolveSection` then
    falls back to Identity if someone lands on `?section=permissions` for an
    account that has none.
  */
  const sections: SectionTab[] = [
    { value: 'identity', label: 'Identity', icon: 'user-check' },
    ...(isSubAdmin
      ? [
          {
            value: 'permissions',
            label: 'Permissions',
            icon: 'shield-check' as const,
            count: grantedCodes.size,
          },
        ]
      : []),
    {
      value: 'organisations',
      label: 'Organisations',
      icon: 'building-2',
      count: membershipRows.length,
    },
    ...(canArchive
      ? [{ value: 'danger', label: 'Danger zone', icon: 'shield-alert' as const }]
      : []),
  ]
  const resolvedParams = await searchParams
  const section = resolveSection(sections, resolvedParams.section)
  const edit = resolvedParams.edit ?? ''

  return (
    <DetailShell
      crumbs={[{ label: 'Users', href: BASE }, { label: displayName }]}
      eyebrow="Accounts"
      title={displayName}
      subtitle={user.email}
      badges={
        <>
          <RoleBadge role={user.role} />
          <StatusBadge status={user.status} />
          {user.emailVerifiedAt === null ? (
            <Badge tone="warning" uppercase={false}>
              Email unverified
            </Badge>
          ) : null}
          {isSelf ? (
            <Badge tone="neutral" uppercase={false}>
              This is you
            </Badge>
          ) : null}
        </>
      }
      tabs={<SectionTabs basePath={`${BASE}/${user.id}`} tabs={sections} active={section} />}
      aside={
        <>
          <Panel
            title="Role"
            description="What this account can sign in as."
            actions={
              canChangeAccess ? (
                <Button
                  href={`${BASE}/${user.id}?section=${section}&edit=role`}
                  variant="primary"
                  size="sm"
                  iconLeft="pencil"
                >
                  Edit
                </Button>
              ) : undefined
            }
          >
            <DescriptionList items={[{ label: 'Role', value: titleCase(user.role) }]} />
            {accessNote ? (
              <p style={{ ...noteStyle, marginTop: 'var(--space-4)' }}>{accessNote}</p>
            ) : null}
          </Panel>

          <AiStudioAccessPanel
            viewer={viewer}
            user={user}
            pagePath={`${BASE}/${user.id}?section=${section}`}
            edit={edit}
            preset={resolvedParams.aiPreset}
            notice={resolvedParams.aiStudioNotice}
            reason={resolvedParams.aiStudioReason}
          />

          {canChangeAccess ? (
            <Modal
              open={edit === 'role'}
              closedHref={`${BASE}/${user.id}?section=${section}`}
              title="Change role"
            >
              <form action={changeUserRole} style={formStyle}>
                <input type="hidden" name="id" value={user.id} />
                <Field
                  label="Role"
                  htmlFor="role"
                  hint="Moving into sub-admin seeds a default read-only grant set. Moving out of it revokes every grant. Between customer and tester, AI Studio features the new role cannot hold are withdrawn."
                >
                  <Select
                    id="role"
                    name="role"
                    defaultValue={user.role}
                    options={ROLE_OPTIONS.filter(
                      (option) =>
                        // As the API checks: only an administrator makes an
                        // administrator, and moving into sub-admin needs subadmin.manage.
                        (option.value !== 'ADMIN' || viewer.role === 'ADMIN') &&
                        (option.value !== 'SUB_ADMIN' || canManageSubAdmins || isSubAdmin),
                    )}
                  />
                </Field>
                <div style={{ display: 'flex', gap: 'var(--space-4)' }}>
                  <SubmitButton variant="primary" pendingLabel="Changing role…">
                    Save changes
                  </SubmitButton>
                  <Button href={`${BASE}/${user.id}?section=${section}`} variant="ghost">
                    Cancel
                  </Button>
                </div>
              </form>
            </Modal>
          ) : null}

          <Panel
            title="Status"
            description="Anything other than active ends every live session for this account."
            actions={
              canChangeAccess ? (
                <Button
                  href={`${BASE}/${user.id}?section=${section}&edit=status`}
                  variant="primary"
                  size="sm"
                  iconLeft="pencil"
                >
                  Edit
                </Button>
              ) : undefined
            }
          >
            <DescriptionList items={[{ label: 'Status', value: titleCase(user.status) }]} />
          </Panel>

          {canChangeAccess ? (
            <Modal
              open={edit === 'status'}
              closedHref={`${BASE}/${user.id}?section=${section}`}
              title="Update status"
            >
              <form action={changeUserStatus} style={formStyle}>
                <input type="hidden" name="id" value={user.id} />
                <Field label="Status" htmlFor="status">
                  <Select
                    id="status"
                    name="status"
                    defaultValue={user.status}
                    options={STATUS_OPTIONS}
                  />
                </Field>
                <Field label="Reason" htmlFor="reason" hint="Optional. Recorded in the audit log.">
                  <Textarea
                    id="reason"
                    name="reason"
                    rows={3}
                    maxLength={1000}
                    placeholder="Why is this changing?"
                  />
                </Field>
                <div style={{ display: 'flex', gap: 'var(--space-4)' }}>
                  <SubmitButton variant="primary" pendingLabel="Updating status…">
                    Save changes
                  </SubmitButton>
                  <Button href={`${BASE}/${user.id}?section=${section}`} variant="ghost">
                    Cancel
                  </Button>
                </div>
              </form>
            </Modal>
          ) : null}

          <Panel title="Account">
            <div style={formStyle}>
              <DescriptionList
                items={[
                  { label: 'Email', value: user.email },
                  {
                    label: 'Email verified',
                    value: user.emailVerifiedAt ? formatDate(user.emailVerifiedAt) : 'Not verified',
                  },
                  {
                    label: 'Last sign-in',
                    value: user.lastLoginAt ? formatDate(user.lastLoginAt) : 'Never',
                  },
                  { label: 'Created', value: formatDate(user.createdAt) },
                  { label: 'Last updated', value: formatDate(user.updatedAt) },
                  { label: 'Timezone', value: user.timezone ?? '' },
                  {
                    label: 'Account id',
                    value: <span style={{ fontFamily: 'var(--font-mono)' }}>{user.id}</span>,
                  },
                ]}
              />
              {canWrite && user.emailVerifiedAt === null ? (
                <form action={resendVerificationEmail}>
                  <input type="hidden" name="id" value={user.id} />
                  <SubmitButton
                    variant="secondary"
                    size="sm"
                    iconLeft="mail"
                    pendingLabel="Sending…"
                  >
                    Resend verification email
                  </SubmitButton>
                </form>
              ) : null}
            </div>
          </Panel>

          <Panel title="Contribution">
            <DescriptionList
              items={[
                { label: 'Bugs reported', value: String(user._count.bugsReported) },
                { label: 'Assignments', value: String(user._count.assignments) },
                { label: 'Projects created', value: String(user._count.projectsCreated) },
                ...(user.testerProfile
                  ? [
                      {
                        label: 'Tester rating',
                        value: ratingLabel(user.testerProfile.ratingAverage),
                      },
                      {
                        label: 'Tester profile',
                        value: (
                          <Link
                            href={`/app/admin/testers/${user.testerProfile.id}`}
                            style={{
                              color: 'var(--text-brand)',
                              textDecoration: 'underline',
                              textUnderlineOffset: 3,
                            }}
                          >
                            {titleCase(user.testerProfile.status)}
                          </Link>
                        ),
                      },
                    ]
                  : []),
              ]}
            />
          </Panel>
        </>
      }
    >
      <Notice
        code={resolvedParams.notice}
        notices={
          resolvedParams.notice === 'tester-owed'
            ? { ...NOTICES, 'tester-owed': await testerOwedNotice(id) }
            : NOTICES
        }
      />

      {section === 'identity' ? (
        <>
          <Panel
            title="Identity"
            description="The name, phone and locale on the account. Email addresses change through account recovery, not here."
            actions={
              canEditAccount ? (
                <Button
                  href={`${BASE}/${user.id}?section=identity&edit=identity`}
                  variant="primary"
                  size="sm"
                  iconLeft="pencil"
                >
                  Edit
                </Button>
              ) : undefined
            }
          >
            <div style={formStyle}>
              <DescriptionList
                items={[
                  { label: 'First name', value: user.firstName ?? '' },
                  { label: 'Last name', value: user.lastName ?? '' },
                  { label: 'Phone', value: user.phone ?? '' },
                  {
                    label: 'Country',
                    value: user.countryCode ? <CountryLabel countryCode={user.countryCode} /> : '',
                  },
                  { label: 'Timezone', value: user.timezone ?? '' },
                ]}
              />
              {!canEditAccount ? (
                <p style={noteStyle}>
                  {canWrite
                    ? 'Only an administrator can change an administrator account.'
                    : 'You can read this account but not change it. Editing needs the user.write permission.'}
                </p>
              ) : null}
            </div>
          </Panel>

          {canEditAccount ? (
            <Modal
              open={edit === 'identity'}
              closedHref={`${BASE}/${user.id}?section=identity`}
              title="Edit identity"
            >
              <TrackedForm action={updateUserIdentity} style={formStyle}>
                <input type="hidden" name="id" value={user.id} />
                <div style={fieldGridStyle}>
                  <Field label="First name" htmlFor="firstName" required>
                    <Input
                      id="firstName"
                      name="firstName"
                      defaultValue={user.firstName ?? ''}
                      maxLength={80}
                      required
                      autoComplete="off"
                    />
                  </Field>
                  <Field label="Last name" htmlFor="lastName">
                    <Input
                      id="lastName"
                      name="lastName"
                      defaultValue={user.lastName ?? ''}
                      maxLength={80}
                      autoComplete="off"
                    />
                  </Field>
                  <PhoneNumberField id="phone" defaultValue={user.phone} />
                  <Field
                    label="Country"
                    htmlFor="countryCode"
                    hint="It can be changed but not cleared."
                  >
                    <CountrySelect id="countryCode" defaultValue={user.countryCode} />
                  </Field>
                  <Field label="Timezone" htmlFor="timezone">
                    <Select
                      id="timezone"
                      name="timezone"
                      defaultValue={user.timezone ?? ''}
                      placeholder="Not set"
                      options={withCurrent(timezoneOptions(), user.timezone)}
                    />
                  </Field>
                </div>
                <div style={{ display: 'flex', gap: 'var(--space-4)' }}>
                  <SubmitButton variant="primary" pendingLabel="Saving…">
                    Save changes
                  </SubmitButton>
                  <Button href={`${BASE}/${user.id}?section=identity`} variant="ghost">
                    Cancel
                  </Button>
                </div>
              </TrackedForm>
            </Modal>
          ) : null}
        </>
      ) : null}

      {/* The tab only exists for a sub-admin, so `section` can never resolve
          here for anyone else — the second test is belt and braces. */}
      {section === 'permissions' && isSubAdmin ? (
        <>
          <Panel
            title="Sub-admin permissions"
            description="What this sub-admin can do in the back office."
            actions={
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--space-3)' }}>
                <Badge tone="accent" uppercase={false}>
                  {grantedCodes.size} granted
                </Badge>
                {permissionsError === null && permissionsEditable ? (
                  <Button
                    href={`${BASE}/${user.id}?section=permissions&edit=permissions`}
                    variant="primary"
                    size="sm"
                    iconLeft="pencil"
                  >
                    Edit
                  </Button>
                ) : null}
              </span>
            }
          >
            {permissionsError !== null ? (
              <div style={formStyle}>
                <EmptyState
                  icon={permissionsError === 'forbidden' ? 'lock' : 'alert-triangle'}
                  title={
                    permissionsError === 'forbidden'
                      ? "You can't edit these permissions"
                      : "Couldn't load the permission catalogue"
                  }
                  description={
                    permissionsError === 'forbidden'
                      ? "Editing a sub-admin's access needs the subadmin.manage permission. Ask an administrator to grant it."
                      : 'The users service is unreachable. Refresh in a moment.'
                  }
                />
                <GrantSummary grants={embeddedGrants} />
              </div>
            ) : (
              <div style={formStyle}>
                {!permissionsEditable ? (
                  <p style={noteStyle}>
                    {isSelf
                      ? 'These are your own permissions, and the API refuses to let anyone edit their own grants. Ask another administrator to change them.'
                      : 'The permission catalogue came back empty, so there is nothing to grant. Seed the permissions table on the API and reload.'}
                  </p>
                ) : null}
                <GrantSummary grants={grants} />
              </div>
            )}
          </Panel>

          {permissionsError === null && permissionsEditable ? (
            <Modal
              open={edit === 'permissions'}
              closedHref={`${BASE}/${user.id}?section=permissions`}
              title="Edit permissions"
            >
              <TrackedForm action={setSubAdminPermissions} style={formStyle}>
                <input type="hidden" name="id" value={user.id} />
                <div
                  style={{
                    maxHeight: '55vh',
                    overflowY: 'auto',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 'var(--space-6)',
                  }}
                >
                  {permissionGroups.map((group) => (
                    <fieldset
                      key={group.group}
                      style={{
                        margin: 0,
                        padding: 0,
                        border: 0,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 'var(--space-4)',
                      }}
                    >
                      <legend
                        className="c4t-eyebrow"
                        style={{ padding: 0, color: 'var(--text-muted)' }}
                      >
                        {group.group}
                      </legend>
                      <div
                        style={{
                          display: 'grid',
                          gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
                          gap: 'var(--space-4) var(--space-6)',
                        }}
                      >
                        {group.items.map((permission) => (
                          <Checkbox
                            key={permission.code}
                            id={`perm-${permission.code}`}
                            name="permissionCodes"
                            value={permission.code}
                            defaultChecked={grantedCodes.has(permission.code)}
                            label={permission.label}
                            description={permission.description}
                          />
                        ))}
                      </div>
                    </fieldset>
                  ))}
                </div>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 'var(--space-5)',
                    flexWrap: 'wrap',
                    paddingTop: 'var(--space-6)',
                    borderTop: '1px solid var(--border-subtle)',
                  }}
                >
                  <SubmitButton variant="primary" pendingLabel="Saving…">
                    Save changes
                  </SubmitButton>
                  <Button href={`${BASE}/${user.id}?section=permissions`} variant="ghost">
                    Cancel
                  </Button>
                  <span style={noteStyle}>
                    This is a full replacement, not a change list. Every unticked box is revoked.
                  </span>
                </div>
              </TrackedForm>
            </Modal>
          ) : null}
        </>
      ) : null}

      {section === 'organisations' ? (
        <>
          <Panel
            title="Organisations"
            description="Customer organisations this account belongs to."
          >
            {membershipRows.length > 0 ? (
              <Table
                ariaLabel="Organisation memberships"
                columns={membershipColumns}
                rows={membershipRows}
                rowKey={(row) => row.id}
                rowHref={(row) => `/app/admin/organisations/${row.id}`}
              />
            ) : (
              <p style={noteStyle}>
                This account is not a member of any organisation. Administrators, sub-admins and
                testers normally are not.
              </p>
            )}
          </Panel>
        </>
      ) : null}

      {section === 'danger' && canArchive ? (
        <Panel
          title="Danger zone"
          description="Archiving is the only removal the platform offers, and it cannot be undone from here."
        >
          <form action={archiveUserAccount} style={formStyle}>
            <input type="hidden" name="id" value={user.id} />
            <div
              style={{
                padding: 'var(--space-5)',
                borderRadius: 'var(--radius-card)',
                background: 'var(--status-error-bg)',
                color: 'var(--status-error-fg)',
                fontSize: 'var(--type-body-sm-size)',
                lineHeight: 1.55,
              }}
            >
              The record is kept for audit and marked deactivated, every live session is revoked,
              and the email address is released so it can be used again. The account then drops out
              of the users list. The last active administrator cannot be archived.
            </div>
            <div>
              <ConfirmSubmit
                iconLeft="shield-alert"
                size="md"
                question={`Deactivate and archive ${displayName}? This cannot be undone from here.`}
                confirmLabel="Yes, archive this account"
                pendingLabel="Archiving…"
              >
                Deactivate and archive this account
              </ConfirmSubmit>
            </div>
          </form>
        </Panel>
      ) : null}
    </DetailShell>
  )
}

/**
 * The current grants as read-only pills.
 *
 * Shown wherever the editor cannot be: a viewer without `subadmin.manage`, and
 * an administrator looking at their own record. Knowing what a sub-admin can do
 * is a `user.read` question; changing it is not.
 */
function GrantSummary({ grants }: { grants: readonly GrantEntry[] }) {
  if (grants.length === 0) {
    return <p style={noteStyle}>This sub-admin holds no permissions yet.</p>
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
      <p className="c4t-eyebrow" style={{ margin: 0, color: 'var(--text-muted)' }}>
        Currently granted
      </p>
      <ul
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 'var(--space-3)',
          listStyle: 'none',
          margin: 0,
          padding: 0,
        }}
      >
        {grants.map((grant) => (
          <li key={grant.code}>
            <Badge tone="neutral" uppercase={false}>
              {grant.label}
            </Badge>
          </li>
        ))}
      </ul>
    </div>
  )
}
