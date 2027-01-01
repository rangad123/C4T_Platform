import { notFound } from 'next/navigation'
import { DetailShell } from '@/components/admin/DetailShell'
import { Notice, type NoticeCopy } from '@/components/admin/Notice'
import { SectionTabs, resolveSection } from '@/components/admin/SectionTabs'
import { Modal } from '@/components/admin/Modal'
import { LiveGetForm, LiveFormStatus } from '@/components/admin/LiveGetForm'
import { ConfirmSubmit } from '@/components/admin/ConfirmSubmit'
import { Panel } from '@/components/admin/Panel'
import { DescriptionList } from '@/components/admin/DescriptionList'
import { StatusBadge } from '@/components/admin/StatusBadge'
import { Table, type TableColumn } from '@/components/ds/admin/Table'
import { EmptyState } from '@/components/ds/admin/EmptyState'
import { Button } from '@/components/ds/core/Button'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { Field } from '@/components/ds/forms/Field'
import { Input } from '@/components/ds/forms/Input'
import { PhoneNumberField } from '@/components/ds/forms/PhoneNumberField'
import { Select } from '@/components/ds/forms/Select'
import { Textarea } from '@/components/ds/forms/Textarea'
import { serverFetch, serverFetchPage } from '@/lib/api/server'
import { ApiError } from '@/lib/api/types'
import { hasPermission, requireRole } from '@/lib/auth/session'
import { Avatar } from '@/components/admin/Avatar'
import { CountryLabel } from '@/components/admin/CountryFlag'
import { formatDate, formatMoney, personName, searchTerm, titleCase } from '@/lib/admin/format'
import {
  addOrganisationMember,
  archiveOrganisation,
  removeOrganisationMember,
  saveMemberRole,
  saveOrganisationNotes,
  saveOrganisationProfile,
  saveOrganisationStatus,
} from './actions'
import { LocationSelect } from '@/components/ds/forms/LocationSelect'
import { countryOptions, stateCodeForName } from '@/lib/geo/source'
import { loadTermOptions, withStored } from '@/lib/catalog/target-options'
import { ORGANISATION_STATUSES, ORG_MEMBER_ROLES } from '@/lib/domain/enums'

/**
 * `/app/admin/organisations/[id]` — one customer organisation (§2.2).
 *
 * Five concerns, five panels, five separate writes: identity, internal notes,
 * members, status and archival. Splitting them means a rejected save only ever
 * costs the reader the fields in that one panel, and every submit maps to
 * exactly one API call.
 *
 * The API gates the profile, status, member and archive writes on
 * `organisation.write` and `organisation.delete`. This page mirrors that:
 * without the grant it renders the same values read-only instead of offering
 * a control that would 403.
 */

const BASE = '/app/admin/organisations'
const STATUS_OPTIONS = ORGANISATION_STATUSES.map((value) => ({
  value,
  label: titleCase(value),
}))
const MEMBER_ROLE_OPTIONS = ORG_MEMBER_ROLES.map((value) => ({
  value,
  label: titleCase(value),
}))

/** Roles that may hold a customer-organisation membership. */
const ELIGIBLE_MEMBER_ROLES: readonly string[] = ['CUSTOMER', 'USER']

interface OrganisationMember {
  orgRole: string
  joinedAt: string | null
  user: {
    id: string
    email: string
    firstName: string | null
    lastName: string | null
    status: string
  }
}

interface OrganisationDetail {
  id: string
  name: string
  slug: string
  status: string
  website: string | null
  industry: string | null
  contactEmail: string | null
  contactPhone: string | null
  addressLine1: string | null
  addressLine2: string | null
  city: string | null
  state: string | null
  postalCode: string | null
  countryCode: string | null
  taxId: string | null
  onboardedAt: string | null
  createdAt: string
  updatedAt: string
  logoFileId: string | null
  notes: string | null
  members: OrganisationMember[]
  _count: { projects: number; transactions: number }
}

interface AccountOption {
  id: string
  email: string
  firstName: string | null
  lastName: string | null
  role: string
}

/**
 * Every notice an action on this page can hand back, keyed by the `?notice=`
 * code the Server Action redirects with.
 *
 * The copy is written here rather than passed through the URL on purpose: a
 * message assembled from a query string is a message an attacker can put in
 * front of an admin, and the API's own wording is not always the wording the
 * reader needs.
 */
const NOTICES: Record<string, NoticeCopy> = {
  created: { tone: 'success', message: 'Organisation created. Add its owner below.' },
  'profile-saved': { tone: 'success', message: 'Profile saved.' },
  'status-saved': { tone: 'success', message: 'Status updated.' },
  'notes-saved': { tone: 'success', message: 'Internal notes saved.' },
  'member-added': { tone: 'success', message: 'Member added.' },
  'member-role-saved': { tone: 'success', message: 'Member role updated.' },
  'member-removed': { tone: 'success', message: 'Member removed.' },
  'member-missing-account': {
    tone: 'warning',
    message: 'Choose an account before adding a member.',
  },
  'member-exists': { tone: 'warning', message: 'That account is already a member here.' },
  'member-invalid': {
    tone: 'error',
    message:
      'That account cannot join a customer organisation. Tester accounts are held apart from customer teams.',
  },
  'last-owner': {
    tone: 'warning',
    message:
      'An organisation has to keep at least one owner. Promote another member first, then change this one.',
  },
  'archive-unconfirmed': {
    tone: 'warning',
    message: 'Nothing was archived. Type ARCHIVE in the confirmation field to go ahead.',
  },
  'archive-blocked': {
    tone: 'warning',
    message:
      'This organisation still has projects in flight. Close or cancel them, then archive the account.',
  },
  invalid: {
    tone: 'error',
    message: 'The API rejected those values. Check the highlighted formats and save again.',
  },
  'forbidden-write': {
    tone: 'error',
    message: 'That change needs the organisation.write permission, so nothing was saved.',
  },
  'forbidden-delete': {
    tone: 'error',
    message: 'Archiving needs the organisation.delete permission, so nothing was archived.',
  },
  missing: { tone: 'error', message: 'That record is no longer there. Reload the page.' },
  failed: {
    tone: 'error',
    message: 'The organisations service did not accept that change. Try again in a moment.',
  },
}

function accountLabel(account: AccountOption): string {
  const name = personName(account)
  return name === account.email ? account.email : `${name} — ${account.email}`
}

/**
 * Accounts that could be added to this organisation.
 *
 * `GET users` is gated on `user.read`, which an admin holding only
 * `organisation.write` will not have — so a failure is a state, not a crash:
 * the panel falls back to accepting a pasted account id.
 *
 * Testers and staff accounts are filtered out. The API only refuses testers,
 * but binding an admin account to a customer team is never the intent, and the
 * shorter list is the one worth reading.
 */
async function loadAccounts(
  search: string | undefined,
): Promise<{ accounts: AccountOption[]; available: boolean }> {
  try {
    /*
      One read per eligible role. Reading 100 accounts of every role and then
      dropping the rest left a platform with hundreds of testers showing few or
      no customers here, although the hint promises the first 100 of them.
    */
    const pages = await Promise.all(
      ELIGIBLE_MEMBER_ROLES.map((role) =>
        serverFetchPage<AccountOption>('users', {
          query: { limit: 100, sort: 'email', order: 'asc', role, search },
        }),
      ),
    )
    return {
      accounts: pages
        .flatMap((page) => page.data)
        .sort((a, b) => a.email.localeCompare(b.email))
        .slice(0, 100),
      available: true,
    }
  } catch {
    return { accounts: [], available: false }
  }
}

/**
 * Four unrelated jobs share this record: correcting the billing profile,
 * managing who can sign in, reading the internal notes, and archiving.
 * Only one of them is ever the reason you opened the page, so they get
 * tabs rather than 800 lines of scroll. Archiving in particular is safer
 * behind a deliberate click than sitting at the bottom of the profile.
 */
const SECTIONS = [
  { value: 'profile', label: 'Profile', icon: 'building-2' },
  { value: 'members', label: 'Members', icon: 'users' },
  { value: 'work', label: 'Work history', icon: 'briefcase' },
  { value: 'billing', label: 'Billing settings', icon: 'credit-card' },
  { value: 'notes', label: 'Internal notes', icon: 'file-text' },
  { value: 'danger', label: 'Danger zone', icon: 'shield-alert' },
] as const

export default async function OrganisationDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ notice?: string; q?: string; section?: string; edit?: string }>
}) {
  const user = await requireRole(['ADMIN', 'SUB_ADMIN'])

  const { id } = await params
  const { notice, q, section: rawSection, edit } = await searchParams
  const section = resolveSection(SECTIONS, rawSection)
  const accountSearch = searchTerm(q)

  let organisation: OrganisationDetail | null = null
  let loadError: 'forbidden' | 'unknown' | null = null

  try {
    organisation = await serverFetch<OrganisationDetail>(`organisations/${id}`)
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound()
    if (error instanceof ApiError && error.status === 403) loadError = 'forbidden'
    else loadError = 'unknown'
  }

  if (loadError || !organisation) {
    return (
      <DetailShell
        crumbs={[
          { label: 'Organisations', href: BASE },
          { label: loadError === 'forbidden' ? 'Restricted' : 'Unavailable' },
        ]}
        eyebrow="Accounts"
        title="Organisation"
      >
        {loadError === 'forbidden' ? (
          <EmptyState
            icon="lock"
            title="You don't have access to this organisation"
            description="Ask an administrator to grant you the organisation.read permission."
            action={
              <Button href={BASE} variant="secondary" iconLeft="arrow-left">
                Back to organisations
              </Button>
            }
          />
        ) : (
          <EmptyState
            icon="alert-triangle"
            title="Couldn't load this organisation"
            description="The organisations service is unreachable. Refresh in a moment."
            action={
              <Button href={BASE} variant="secondary" iconLeft="arrow-left">
                Back to organisations
              </Button>
            }
          />
        )}
      </DetailShell>
    )
  }

  const canWrite = hasPermission(user, 'organisation.write')
  const canArchive = hasPermission(user, 'organisation.delete')
  const countries = countryOptions()
  /* Resolved on the server so the city list loads on first paint. The record
     stores the state's NAME; the city lookup needs its ISO code. */
  const orgStateCode = organisation.countryCode
    ? stateCodeForName(organisation.countryCode, organisation.state ?? '')
    : null
  const detailHref = `${BASE}/${organisation.id}`
  const closedHref = section === SECTIONS[0].value ? detailHref : `${detailHref}?section=${section}`
  const profileModalOpen = edit === 'profile'

  const profileItems = [
    { label: 'Name', value: organisation.name },
    { label: 'Slug', value: organisation.slug },
    { label: 'Website', value: organisation.website },
    { label: 'Industry', value: organisation.industry },
    { label: 'Contact email', value: organisation.contactEmail },
    { label: 'Contact phone', value: organisation.contactPhone },
    { label: 'Address line 1', value: organisation.addressLine1, wide: true },
    { label: 'Address line 2', value: organisation.addressLine2, wide: true },
    { label: 'City', value: organisation.city },
    { label: 'State', value: organisation.state },
    { label: 'Postal code', value: organisation.postalCode },
    {
      label: 'Country',
      value: organisation.countryCode ? (
        <CountryLabel countryCode={organisation.countryCode} />
      ) : null,
    },
    { label: 'Tax id', value: organisation.taxId },
  ]

  const memberIds = new Set(organisation.members.map((member) => member.user.id))
  // Only the members tab's picker uses these.
  const { accounts, available: accountsAvailable } =
    section === 'members' && canWrite
      ? await loadAccounts(accountSearch)
      : { accounts: [], available: true }
  const candidates = accounts.filter((account) => !memberIds.has(account.id))

  const memberColumns: readonly TableColumn<OrganisationMember>[] = [
    {
      key: 'member',
      header: 'Member',
      render: (member) => personName(member.user),
      renderSecondary: (member) => member.user.email,
    },
    {
      key: 'account',
      header: 'Account',
      render: (member) => <StatusBadge status={member.user.status} />,
    },
    {
      key: 'joined',
      header: 'Joined',
      render: (member) => formatDate(member.joinedAt),
    },
    {
      key: 'manage',
      header: 'Org role',
      render: (member) =>
        canWrite ? (
          <span style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)' }}>
            <form
              action={saveMemberRole}
              style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)' }}
            >
              <input type="hidden" name="id" value={organisation.id} />
              <input type="hidden" name="userId" value={member.user.id} />
              <label className="c4t-visually-hidden" htmlFor={`role-${member.user.id}`}>
                Organisation role for {personName(member.user)}
              </label>
              <Select
                id={`role-${member.user.id}`}
                name="orgRole"
                defaultValue={member.orgRole}
                options={MEMBER_ROLE_OPTIONS}
                style={{ width: 150, minHeight: 44 }}
              />
              <SubmitButton variant="secondary" pendingLabel="Saving…">
                Save role
              </SubmitButton>
            </form>
            <form action={removeOrganisationMember}>
              <input type="hidden" name="id" value={organisation.id} />
              <input type="hidden" name="userId" value={member.user.id} />
              <ConfirmSubmit
                iconLeft=""
                size="md"
                question={`Remove ${personName(member.user)} from ${organisation.name}?`}
              >
                Remove
              </ConfirmSubmit>
            </form>
          </span>
        ) : (
          titleCase(member.orgRole)
        ),
    },
  ]

  const owners = organisation.members.filter((member) => member.orgRole === 'OWNER')

  /* Profession and industry are catalog lists now — see
     `lib/catalog/target-options`. Values are names, matching what
     these columns have always stored. */
  const terms = await loadTermOptions()
  return (
    <DetailShell
      crumbs={[{ label: 'Organisations', href: BASE }, { label: organisation.name }]}
      eyebrow="Accounts"
      title={organisation.name}
      badges={<StatusBadge status={organisation.status} />}
      subtitle={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--space-3)' }}>
          <Avatar name={organisation.name} fileId={organisation.logoFileId} size="md" />
          <span>
            {organisation.slug}
            {organisation.contactEmail ? ` · ${organisation.contactEmail}` : ''}
          </span>
        </span>
      }
      tabs={<SectionTabs basePath={detailHref} tabs={SECTIONS} active={section} />}
      aside={
        <>
          <Panel
            title="Status"
            description="Where this account sits in onboarding. Moving it to active stamps the onboarding date if it has none."
          >
            {canWrite ? (
              <form
                action={saveOrganisationStatus}
                style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}
              >
                <input type="hidden" name="id" value={organisation.id} />
                <Field
                  label="Account status"
                  htmlFor="status"
                  hint="Archived here still lists the account. To retire it, use the danger zone."
                >
                  <Select
                    id="status"
                    name="status"
                    defaultValue={organisation.status}
                    options={STATUS_OPTIONS}
                  />
                </Field>
                <SubmitButton variant="primary" fullWidth pendingLabel="Saving status…">
                  Save status
                </SubmitButton>
              </form>
            ) : (
              <ReadOnlyHint
                items={[{ label: 'Account status', value: titleCase(organisation.status) }]}
                permission="organisation.write"
              />
            )}
          </Panel>

          <Panel
            title="Wallet"
            description="Top-ups, funds locked per build, and this organisation's plan."
          >
            <Button
              href={`${BASE}/${organisation.id}/wallet`}
              variant="secondary"
              iconLeft="banknote"
              fullWidth
            >
              Open wallet
            </Button>
          </Panel>

          {canWrite ? (
            <Panel title="Bug tracker" description="The Jira site this organisation's bugs go to.">
              <Button
                href={`${BASE}/${organisation.id}/bug-tracker`}
                variant="secondary"
                iconLeft="plug"
                fullWidth
              >
                Open bug tracker
              </Button>
            </Panel>
          ) : null}

          <Panel title="Record" description="What the platform knows about this account.">
            <DescriptionList
              items={[
                { label: 'Slug', value: organisation.slug },
                { label: 'Created', value: formatDate(organisation.createdAt) },
                { label: 'Onboarded', value: formatDate(organisation.onboardedAt) },
                { label: 'Last updated', value: formatDate(organisation.updatedAt) },
                { label: 'Members', value: organisation.members.length },
                { label: 'Owners', value: owners.length },
                { label: 'Projects', value: organisation._count.projects },
                { label: 'Transactions', value: organisation._count.transactions },
              ]}
            />
          </Panel>
        </>
      }
    >
      <Notice code={notice} notices={NOTICES} />

      {section === 'profile' ? (
        <>
          <Panel
            title="Profile"
            description="The billing and contact details we hold for this organisation."
            actions={
              canWrite ? (
                <Button
                  href={`${detailHref}?section=${section}&edit=profile`}
                  variant="primary"
                  size="sm"
                >
                  Edit
                </Button>
              ) : undefined
            }
          >
            {canWrite ? (
              <DescriptionList items={profileItems} />
            ) : (
              <ReadOnlyHint items={profileItems} permission="organisation.write" />
            )}
          </Panel>
        </>
      ) : null}

      {section === 'profile' && canWrite ? (
        <Modal open={profileModalOpen} closedHref={closedHref} title="Edit profile">
          <form
            action={saveOrganisationProfile}
            style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-6)' }}
          >
            <input type="hidden" name="id" value={organisation.id} />

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                gap: 'var(--space-5)',
              }}
            >
              <Field label="Name" htmlFor="name" required>
                <Input
                  id="name"
                  name="name"
                  defaultValue={organisation.name}
                  required
                  minLength={2}
                  maxLength={160}
                />
              </Field>

              <Field
                label="Slug"
                htmlFor="slug"
                hint="Derived from the name when the record was created. The API does not accept changes."
              >
                <Input id="slug" name="slug" defaultValue={organisation.slug} disabled />
              </Field>

              <Field label="Website" htmlFor="website" hint="Include https://. Blank clears it.">
                <Input
                  id="website"
                  name="website"
                  type="url"
                  defaultValue={organisation.website ?? ''}
                  maxLength={255}
                  placeholder="https://example.com"
                />
              </Field>

              <Field label="Industry" htmlFor="industry">
                <Select
                  id="industry"
                  name="industry"
                  defaultValue={organisation.industry ?? ''}
                  options={withStored(terms.industries, organisation.industry)}
                  placeholder="Not specified"
                />
              </Field>

              <Field
                label="Contact email"
                htmlFor="contactEmail"
                hint="Blank keeps the address on file — the API cannot clear this field."
              >
                <Input
                  id="contactEmail"
                  name="contactEmail"
                  type="email"
                  defaultValue={organisation.contactEmail ?? ''}
                  maxLength={255}
                />
              </Field>

              <PhoneNumberField
                id="contactPhone"
                name="contactPhone"
                label="Contact phone"
                defaultValue={organisation.contactPhone}
              />

              <Field label="Address line 1" htmlFor="addressLine1" style={{ gridColumn: '1 / -1' }}>
                <Input
                  id="addressLine1"
                  name="addressLine1"
                  defaultValue={organisation.addressLine1 ?? ''}
                  maxLength={255}
                />
              </Field>

              <Field label="Address line 2" htmlFor="addressLine2" style={{ gridColumn: '1 / -1' }}>
                <Input
                  id="addressLine2"
                  name="addressLine2"
                  defaultValue={organisation.addressLine2 ?? ''}
                  maxLength={255}
                />
              </Field>

              {/*
                One picker for all three, replacing a city text box, a state
                text box and a country field that asked for a two-letter code
                from memory. The order is the picker's — country first,
                because the other two depend on it.
              */}
              <LocationSelect
                countryOptions={countries}
                defaultCountry={organisation.countryCode}
                defaultState={organisation.state}
                defaultCity={organisation.city}
                defaultStateCode={orgStateCode}
                idPrefix="org"
              />

              <Field label="Postal code" htmlFor="postalCode">
                <Input
                  id="postalCode"
                  name="postalCode"
                  defaultValue={organisation.postalCode ?? ''}
                  maxLength={20}
                />
              </Field>

              <Field label="Tax id" htmlFor="taxId" hint="GSTIN or the local equivalent.">
                <Input
                  id="taxId"
                  name="taxId"
                  defaultValue={organisation.taxId ?? ''}
                  maxLength={40}
                />
              </Field>
            </div>

            <div>
              <SubmitButton variant="primary" pendingLabel="Saving profile…">
                Save profile
              </SubmitButton>
            </div>
          </form>
        </Modal>
      ) : null}

      {section === 'notes' ? (
        <>
          <Panel
            title="Internal notes"
            description="Visible to admin-side roles only. The customer never sees this."
          >
            {canWrite ? (
              <form
                action={saveOrganisationNotes}
                style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}
              >
                <input type="hidden" name="id" value={organisation.id} />
                <Field label="Notes" htmlFor="notes" hint="Up to 4,000 characters.">
                  <Textarea
                    id="notes"
                    name="notes"
                    defaultValue={organisation.notes ?? ''}
                    rows={5}
                    maxLength={4000}
                    placeholder="Who introduced this account, what they test, and anything the next admin should know."
                  />
                </Field>
                <div>
                  <SubmitButton variant="secondary" pendingLabel="Saving notes…">
                    Save notes
                  </SubmitButton>
                </div>
              </form>
            ) : (
              <ReadOnlyHint
                items={[{ label: 'Notes', value: organisation.notes, wide: true }]}
                permission="organisation.write"
              />
            )}
          </Panel>
        </>
      ) : null}

      {section === 'members' ? (
        <>
          <Panel
            title="Members"
            description="Who can sign in for this organisation. An owner can edit the profile and submit projects; a member can only work inside them."
            flush
          >
            {organisation.members.length > 0 ? (
              <Table
                ariaLabel="Organisation members"
                columns={memberColumns}
                rows={organisation.members}
                rowKey={(member) => member.user.id}
                style={{ border: 'none', borderRadius: 0 }}
              />
            ) : (
              <p
                style={{
                  margin: 0,
                  padding: 'var(--space-6)',
                  color: 'var(--text-secondary)',
                  fontSize: 'var(--type-body-sm-size)',
                }}
              >
                No members yet. Add an owner so someone can sign in and submit projects for this
                account.
              </p>
            )}

            {canWrite ? (
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 'var(--space-5)',
                  padding: 'var(--space-6)',
                  borderTop: '1px solid var(--border-subtle)',
                  background: 'var(--surface-sunken)',
                }}
              >
                <h3
                  style={{
                    margin: 0,
                    fontSize: 'var(--type-body-md-size)',
                    fontWeight: 'var(--fw-semibold)',
                    color: 'var(--text-primary)',
                  }}
                >
                  Add a member
                </h3>

                {accountsAvailable ? (
                  <>
                    <LiveGetForm
                      action={detailHref}
                      style={{ display: 'flex', alignItems: 'flex-end', gap: 'var(--space-4)' }}
                    >
                      <Field
                        label="Find an account"
                        htmlFor="q"
                        hint="The picker holds the first 100 customer and unassigned accounts. Search to reach the rest."
                        style={{ flex: 1 }}
                      >
                        <Input
                          id="q"
                          name="q"
                          defaultValue={accountSearch ?? ''}
                          placeholder="Name or email"
                          iconLeft="search"
                        />
                      </Field>
                      {/* The GET rebuilds the URL from this form's fields alone, so the
                        active section has to ride along or searching for an account
                        would bounce back to the profile tab. */}
                      <input type="hidden" name="section" value="members" />
                      <LiveFormStatus />
                    </LiveGetForm>

                    <form
                      action={addOrganisationMember}
                      style={{
                        display: 'flex',
                        alignItems: 'flex-end',
                        gap: 'var(--space-4)',
                        flexWrap: 'wrap',
                      }}
                    >
                      <input type="hidden" name="id" value={organisation.id} />
                      <Field label="Account" htmlFor="userId" style={{ flex: 1 }}>
                        <Select
                          id="userId"
                          name="userId"
                          required
                          placeholder={
                            candidates.length > 0
                              ? 'Choose an account'
                              : 'No matching account is free to join'
                          }
                          options={candidates.map((account) => ({
                            value: account.id,
                            label: accountLabel(account),
                          }))}
                        />
                      </Field>
                      <Field label="Org role" htmlFor="orgRole">
                        <Select
                          id="orgRole"
                          name="orgRole"
                          defaultValue="MEMBER"
                          options={MEMBER_ROLE_OPTIONS}
                          style={{ width: 150 }}
                        />
                      </Field>
                      <SubmitButton variant="primary" iconLeft="plus" pendingLabel="Adding…">
                        Add member
                      </SubmitButton>
                    </form>
                  </>
                ) : (
                  <form
                    action={addOrganisationMember}
                    style={{
                      display: 'flex',
                      alignItems: 'flex-end',
                      gap: 'var(--space-4)',
                      flexWrap: 'wrap',
                    }}
                  >
                    <input type="hidden" name="id" value={organisation.id} />
                    <Field
                      label="Account id"
                      htmlFor="userId"
                      hint="Browsing accounts needs the user.read permission. Paste the account id instead."
                      style={{ flex: 1 }}
                    >
                      <Input id="userId" name="userId" required placeholder="Account id" />
                    </Field>
                    <Field label="Org role" htmlFor="orgRole">
                      <Select
                        id="orgRole"
                        name="orgRole"
                        defaultValue="MEMBER"
                        options={MEMBER_ROLE_OPTIONS}
                        style={{ width: 150 }}
                      />
                    </Field>
                    <SubmitButton variant="primary" iconLeft="plus" pendingLabel="Adding…">
                      Add member
                    </SubmitButton>
                  </form>
                )}
              </div>
            ) : null}
          </Panel>
        </>
      ) : null}

      {section === 'work' ? <WorkHistory organisationId={organisation.id} /> : null}

      {section === 'billing' ? <BillingSettings organisationId={organisation.id} /> : null}

      {section === 'danger' ? (
        <>
          <Panel
            title="Danger zone"
            description="Archiving keeps the record. It sets the status to archived, hides the account from the lists, and the API refuses while projects are still in flight."
          >
            {canArchive ? (
              <form
                action={archiveOrganisation}
                style={{
                  display: 'flex',
                  alignItems: 'flex-end',
                  gap: 'var(--space-4)',
                  flexWrap: 'wrap',
                }}
              >
                <input type="hidden" name="id" value={organisation.id} />
                <Field
                  label="Type ARCHIVE to confirm"
                  htmlFor="confirm"
                  hint="Nothing is deleted. An admin can restore the record through the API."
                  style={{ flex: 1 }}
                >
                  <Input id="confirm" name="confirm" required placeholder="ARCHIVE" />
                </Field>
                <SubmitButton
                  variant="secondary"
                  iconLeft="shield-alert"
                  pendingLabel="Archiving…"
                  style={{ color: 'var(--status-error-fg)' }}
                >
                  Archive this organisation
                </SubmitButton>
              </form>
            ) : (
              <p
                style={{
                  margin: 0,
                  color: 'var(--text-secondary)',
                  fontSize: 'var(--type-body-sm-size)',
                }}
              >
                Archiving needs the organisation.delete permission. Ask an administrator to grant
                it.
              </p>
            )}
          </Panel>
        </>
      ) : null}
    </DetailShell>
  )
}

interface OrgProjectRow {
  id: string
  reference: string
  title: string
  status: string
  priority: string
  createdAt: string
  _count: { bugs: number; assignments: number }
  /** People on the project, the count `maxTesters` is held to: declined and removed left out. */
  distinctTesterCount: number
}

/**
 * §22 "Work History" — the projects this organisation has raised, and
 * (through each project's own build count) the test cycles run against
 * them. Reuses `GET /v1/projects?organisationId=`, the exact same read the
 * Projects list already scopes with — no second project store, no second
 * query.
 */
async function WorkHistory({ organisationId }: { organisationId: string }) {
  let rows: OrgProjectRow[] = []
  let failed = false
  try {
    const result = await serverFetchPage<OrgProjectRow>('projects', {
      query: { organisationId, limit: 100, sort: 'createdAt', order: 'desc' },
    })
    rows = result.data
  } catch {
    failed = true
  }

  const columns: readonly TableColumn<OrgProjectRow>[] = [
    {
      key: 'title',
      header: 'Project',
      render: (row) => row.title,
      renderSecondary: (row) => row.reference,
    },
    { key: 'status', header: 'Status', render: (row) => <StatusBadge status={row.status} /> },
    { key: 'priority', header: 'Priority', render: (row) => titleCase(row.priority) },
    { key: 'bugs', header: 'Bugs', align: 'right', render: (row) => row._count.bugs },
    { key: 'testers', header: 'Testers', align: 'right', render: (row) => row.distinctTesterCount },
    { key: 'raised', header: 'Raised', align: 'right', render: (row) => formatDate(row.createdAt) },
  ]

  return (
    <Panel
      title="Work history"
      description="Every project this organisation has raised, across every status. Open one to see its builds."
      flush
    >
      {failed ? (
        <div style={{ padding: 'var(--space-6)' }}>
          <p
            style={{
              margin: 0,
              color: 'var(--text-secondary)',
              fontSize: 'var(--type-body-sm-size)',
            }}
          >
            The projects service is unreachable. Refresh in a moment.
          </p>
        </div>
      ) : rows.length === 0 ? (
        <EmptyState
          icon="briefcase"
          title="No projects yet"
          description="A project raised for this organisation will appear here."
        />
      ) : (
        <Table
          ariaLabel="Work history"
          columns={columns}
          rows={rows}
          rowKey={(row) => row.id}
          rowHref={(row) => `/app/admin/projects/${row.id}`}
          style={{ border: 'none', borderRadius: 0 }}
        />
      )}
    </Panel>
  )
}

interface OrgTransactionRow {
  id: string
  reference: string
  type: string
  amountMinor: string
  currency: string
  occurredAt: string
}

/**
 * §22 "Billing Settings" — this organisation's OWN customer-side ledger
 * (invoices, payments, refunds). Explicitly NOT the Transactions module —
 * that was scoped to tester payouts only (§4 of the previous brief), and
 * customer invoices moved offline. The underlying `CUSTOMER_*` transaction
 * types and rows were kept, not deleted, specifically so this view could
 * still show them here instead.
 */
async function BillingSettings({ organisationId }: { organisationId: string }) {
  let rows: OrgTransactionRow[] = []
  let failed = false
  try {
    const result = await serverFetchPage<OrgTransactionRow>('transactions', {
      query: {
        organisationId,
        type: 'CUSTOMER_INVOICE,CUSTOMER_PAYMENT,REFUND',
        limit: 100,
        sort: 'occurredAt',
        order: 'desc',
      },
    })
    rows = result.data
  } catch {
    failed = true
  }

  const columns: readonly TableColumn<OrgTransactionRow>[] = [
    {
      key: 'reference',
      header: 'Transaction',
      render: (row) => row.reference,
      renderSecondary: (row) => titleCase(row.type),
    },
    {
      key: 'amount',
      header: 'Amount',
      align: 'right',
      render: (row) => formatMoney(row.amountMinor, row.currency),
    },
    // The day the money moved (a top-up's "Received on"), not the day it was typed in.
    { key: 'date', header: 'Date', align: 'right', render: (row) => formatDate(row.occurredAt) },
  ]

  return (
    <Panel
      title="Billing settings"
      description="This organisation's own invoices, payments and refunds. Customer invoicing is handled offline — this is a read of the underlying record, not a place to raise a new one. Not to be confused with the Transactions module, which covers tester payouts only."
      flush
    >
      {failed ? (
        <div style={{ padding: 'var(--space-6)' }}>
          <p
            style={{
              margin: 0,
              color: 'var(--text-secondary)',
              fontSize: 'var(--type-body-sm-size)',
            }}
          >
            The transactions service is unreachable. Refresh in a moment.
          </p>
        </div>
      ) : rows.length === 0 ? (
        <EmptyState
          icon="credit-card"
          title="No billing activity yet"
          description="An invoice, payment or refund recorded against this organisation will appear here."
        />
      ) : (
        <Table
          ariaLabel="Billing settings"
          columns={columns}
          rows={rows}
          rowKey={(row) => row.id}
          rowHref={(row) => `/app/admin/transactions/${row.id}`}
          style={{ border: 'none', borderRadius: 0 }}
        />
      )}
    </Panel>
  )
}

/**
 * The read-only half of a panel, for a reader without the write grant.
 *
 * Same values, same order, no controls — and one line naming the permission
 * that would turn them back into a form. Hiding the panel entirely would leave
 * a reader wondering whether the organisation has no profile at all.
 */
function ReadOnlyHint({
  items,
  permission,
}: {
  items: readonly { label: string; value: React.ReactNode; wide?: boolean }[]
  permission: string
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}>
      <DescriptionList items={items} />
      <p
        style={{
          margin: 0,
          color: 'var(--text-muted)',
          fontSize: 'var(--type-body-sm-size)',
        }}
      >
        Editing needs the {permission} permission. Ask an administrator to grant it.
      </p>
    </div>
  )
}

export function generateMetadata() {
  return { title: 'Organisation' }
}
