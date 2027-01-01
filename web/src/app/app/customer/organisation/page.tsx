import { DetailShell } from '@/components/admin/DetailShell'
import { Notice, type NoticeCopy } from '@/components/admin/Notice'
import { SectionTabs, resolveSection } from '@/components/admin/SectionTabs'
import { Modal } from '@/components/admin/Modal'
import { ConfirmSubmit } from '@/components/admin/ConfirmSubmit'
import { Panel } from '@/components/admin/Panel'
import { DescriptionList } from '@/components/admin/DescriptionList'
import { StatusBadge } from '@/components/admin/StatusBadge'
import { Table, type TableColumn } from '@/components/ds/admin/Table'
import { Button } from '@/components/ds/core/Button'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { Field } from '@/components/ds/forms/Field'
import { Input } from '@/components/ds/forms/Input'
import { PhoneNumberField } from '@/components/ds/forms/PhoneNumberField'
import { Select } from '@/components/ds/forms/Select'
import { TrackedForm } from '@/components/ds/forms/TrackedForm'
import { serverFetchOrNull } from '@/lib/api/server'
import { requireRole } from '@/lib/auth/session'
import { CountryLabel } from '@/components/admin/CountryFlag'
import { formatDate, personName, titleCase } from '@/lib/admin/format'
import { EmptyState } from '@/components/ds/admin/EmptyState'
import { Badge } from '@/components/ds/core/Badge'
import { LocationSelect } from '@/components/ds/forms/LocationSelect'
import { countryOptions, stateCodeForName } from '@/lib/geo/source'
import {
  createOwnOrganisationAction,
  removeOrgMemberAction,
  updateOrgMemberAction,
  updateOrgProfileAction,
  inviteTeamMemberAction,
  revokeInvitationAction,
} from './actions'
import { INVITE_NOTICES, InviteTeamMemberForm } from './InviteTeamMemberForm'
import { loadTermOptions, withStored } from '@/lib/catalog/target-options'
import { ORG_MEMBER_ROLES } from '@/lib/domain/enums'
import { isSuspended, SUSPENDED_NOTICE } from '@/lib/suspended-organisation'

const ROOT = { label: 'Customer', href: '/app/customer' }
const DETAIL_PATH = '/app/customer/organisation'
const MEMBER_ROLE_OPTIONS = ORG_MEMBER_ROLES.map((value) => ({ value, label: titleCase(value) }))

const SECTIONS = [
  { value: 'profile', label: 'Profile', icon: 'building-2' },
  { value: 'members', label: 'Members', icon: 'users' },
] as const

interface MyOrganisation {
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
  orgRole: string
}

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
  members: OrganisationMember[]
  _count: { projects: number }
}

const NOTICES: Record<string, NoticeCopy> = {
  'organisation-created': { tone: 'success', message: 'Organisation created.' },
  'already-member': {
    tone: 'warning',
    message: 'You already belong to an organisation. Reload the page.',
  },
  'profile-saved': { tone: 'success', message: 'Profile saved.' },
  'member-role-saved': { tone: 'success', message: 'Member role updated.' },
  'member-removed': { tone: 'success', message: 'Member removed.' },
  'last-owner': {
    tone: 'warning',
    message: 'Your organisation needs at least one owner. Promote another member first.',
  },
  invalid: {
    tone: 'error',
    message: 'Those values were not accepted. Check the highlighted fields.',
  },
  'forbidden-write': { tone: 'error', message: 'Only an owner can make that change.' },
  'email-not-verified': {
    tone: 'error',
    message: 'Verify your email address before changing billing details or inviting people.',
  },
  missing: { tone: 'error', message: 'That record is no longer there. Reload the page.' },
  failed: { tone: 'error', message: 'That did not save. Try again in a moment.' },
  ...INVITE_NOTICES,
  ...SUSPENDED_NOTICE,
}

/** A row of `GET /v1/organisations/:id/invitations`. */
interface InvitationRow {
  id: string
  email: string
  orgRole: string
  message: string | null
  expiresAt: string
  createdAt: string
  state: 'PENDING' | 'ACCEPTED' | 'REVOKED' | 'EXPIRED'
  invitedBy: { id: string; firstName: string | null; lastName: string | null } | null
}

/** Tone per invitation state, so the table reads at a glance. */
const INVITATION_TONE: Record<InvitationRow['state'], 'success' | 'warning' | 'neutral'> = {
  ACCEPTED: 'success',
  PENDING: 'warning',
  EXPIRED: 'neutral',
  REVOKED: 'neutral',
}

/**
 * `/app/customer/organisation` — the customer's own organisation.
 *
 * `GET /organisations/mine` returns each org the caller belongs to with
 * their own `orgRole` attached, so gating the edit forms on `orgRole ===
 * 'OWNER'` needs no second lookup. Seed data guarantees exactly one org for
 * the demo account. Inviting someone who already has an account adds them to
 * a second organisation; the oldest membership (the API's order) is treated
 * as the org here, and the projects list shows both organisations' projects.
 *
 * "Add member" invites by name and email (`InviteTeamMemberForm`); there is
 * no user picker, because `GET /users` is an admin-only, platform-wide
 * directory that would let one customer search other users' names and emails.
 */
export default async function CustomerOrganisationPage({
  searchParams,
}: {
  searchParams: Promise<{ notice?: string; section?: string; edit?: string }>
}) {
  await requireRole(['CUSTOMER'])
  const { notice, section: rawSection, edit } = await searchParams
  const section = resolveSection(SECTIONS, rawSection)

  const mine = await serverFetchOrNull<readonly MyOrganisation[]>('organisations/mine')
  const organisation = mine?.[0]

  if (!organisation) {
    return (
      <>
        <DetailShell
          root={ROOT}
          crumbs={[{ label: 'Organisation' }]}
          eyebrow="Account"
          title="Organisation"
        >
          <Notice code={notice} notices={NOTICES} />
          {mine === null ? (
            <p style={{ color: 'var(--text-secondary)' }}>
              Your organisation could not be loaded. Refresh in a moment.
            </p>
          ) : (
            /* A customer who signed up with Google has none: Google gives no
               company name. Naming it here makes them its owner. */
            <Panel
              title="Name your organisation"
              description="You are not attached to an organisation yet. You need one to create projects, and you become its owner."
            >
              <form
                action={createOwnOrganisationAction}
                style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}
              >
                <Field label="Name" htmlFor="name" required>
                  <Input id="name" name="name" required minLength={2} maxLength={160} />
                </Field>
                <div>
                  <SubmitButton variant="primary">Create organisation</SubmitButton>
                </div>
              </form>
            </Panel>
          )}
        </DetailShell>
      </>
    )
  }

  const isOwner = organisation.orgRole === 'OWNER'
  const suspended = isSuspended(organisation)
  const canInvite = isOwner && !suspended
  /* Resolved server-side so the city list loads on first paint: the record
     stores the state's NAME, and the city lookup needs its ISO code. */
  const orgStateCode = organisation.countryCode
    ? stateCodeForName(organisation.countryCode, organisation.state ?? '')
    : null
  const closedHref =
    section === SECTIONS[0].value ? DETAIL_PATH : `${DETAIL_PATH}?section=${section}`
  const profileModalOpen = edit === 'profile'

  const [detail, invitations] = await Promise.all([
    serverFetchOrNull<OrganisationDetail>(`organisations/${organisation.id}`),
    // Only an owner can act on these, but everyone on the team can see who is
    // pending — it stops two owners inviting the same person twice.
    section === 'members'
      ? serverFetchOrNull<readonly InvitationRow[]>(`organisations/${organisation.id}/invitations`)
      : Promise.resolve(null),
  ])
  const members = detail?.members ?? []
  const owners = members.filter((m) => m.orgRole === 'OWNER')

  const profileItems = [
    { label: 'Name', value: organisation.name },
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

  const invitationColumns: readonly TableColumn<InvitationRow>[] = [
    {
      key: 'email',
      header: 'Invited',
      render: (row) => row.email,
      renderSecondary: (row) =>
        row.invitedBy
          ? `by ${personName(row.invitedBy)} on ${formatDate(row.createdAt)}`
          : formatDate(row.createdAt),
    },
    { key: 'role', header: 'Org role', render: (row) => titleCase(row.orgRole) },
    {
      key: 'state',
      header: 'Status',
      render: (row) => (
        <Badge tone={INVITATION_TONE[row.state]} uppercase={false}>
          {titleCase(row.state)}
        </Badge>
      ),
      /* An expiry only means something while the invitation could still be
         used, so it is shown for pending rows and nothing else. */
      renderSecondary: (row) =>
        row.state === 'PENDING' ? `Expires ${formatDate(row.expiresAt)}` : undefined,
    },
    {
      key: 'action',
      header: 'Action',
      align: 'right',
      render: (row) =>
        isOwner && (row.state === 'PENDING' || row.state === 'EXPIRED') ? (
          <div
            style={{
              display: 'flex',
              gap: 'var(--space-3)',
              justifyContent: 'flex-end',
              flexWrap: 'wrap',
            }}
          >
            {/* A new link, valid for another 14 days; the old one stops working. */}
            {canInvite ? (
              <form action={inviteTeamMemberAction}>
                <input type="hidden" name="id" value={organisation.id} />
                <input type="hidden" name="email" value={row.email} />
                <input type="hidden" name="orgRole" value={row.orgRole} />
                <SubmitButton variant="secondary" size="sm" pendingLabel="Resending…">
                  Resend
                </SubmitButton>
              </form>
            ) : null}
            {row.state === 'PENDING' ? (
              <form action={revokeInvitationAction}>
                <input type="hidden" name="id" value={organisation.id} />
                <input type="hidden" name="invitationId" value={row.id} />
                <ConfirmSubmit
                  iconLeft=""
                  question={`Withdraw the invitation to ${row.email}?`}
                  confirmLabel="Yes, withdraw"
                  pendingLabel="Withdrawing…"
                >
                  Withdraw
                </ConfirmSubmit>
              </form>
            ) : null}
          </div>
        ) : (
          '—'
        ),
    },
  ]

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
    { key: 'joined', header: 'Joined', render: (member) => formatDate(member.joinedAt) },
    {
      key: 'manage',
      header: 'Org role',
      render: (member) =>
        isOwner ? (
          <span style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)' }}>
            {titleCase(member.orgRole)}
            <Button
              href={`${DETAIL_PATH}?section=members&edit=member:${member.user.id}`}
              variant="primary"
              size="sm"
              iconLeft="pencil"
            >
              Edit role
            </Button>
            <form action={removeOrgMemberAction}>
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

  /* Profession and industry are catalog lists now — see
     `lib/catalog/target-options`. Values are names, matching what
     these columns have always stored. */
  const terms = await loadTermOptions()
  return (
    <DetailShell
      root={ROOT}
      crumbs={[{ label: 'Organisation' }]}
      eyebrow="Account"
      title={organisation.name}
      badges={<StatusBadge status={organisation.status} />}
      subtitle={organisation.slug}
      tabs={<SectionTabs basePath={DETAIL_PATH} tabs={SECTIONS} active={section} />}
    >
      <Notice code={notice ?? (suspended ? 'org-suspended' : undefined)} notices={NOTICES} />

      {section === 'profile' ? (
        <>
          <Panel
            title="Profile"
            description="The billing and contact details we hold for your organisation."
            actions={
              isOwner ? (
                <Button
                  href={`${DETAIL_PATH}?section=profile&edit=profile`}
                  variant="primary"
                  size="sm"
                >
                  Edit
                </Button>
              ) : undefined
            }
          >
            <DescriptionList items={profileItems} />
          </Panel>
          <Panel title="Record" description="What the platform knows about your account.">
            <DescriptionList
              items={[
                // A failed read is not an empty team: no number rather than a 0.
                { label: 'Members', value: detail ? members.length : '—' },
                { label: 'Owners', value: detail ? owners.length : '—' },
                { label: 'Projects', value: detail?._count.projects ?? '—' },
              ]}
            />
          </Panel>
          <Panel title="Bug tracker" description="Send bugs to your own Jira project.">
            <Button href={`${DETAIL_PATH}/bug-tracker`} variant="secondary" iconLeft="plug">
              {isOwner ? 'Set up Jira' : 'View Jira setup'}
            </Button>
          </Panel>
        </>
      ) : null}

      {section === 'profile' && isOwner ? (
        <Modal open={profileModalOpen} closedHref={closedHref} title="Edit profile">
          <TrackedForm
            action={updateOrgProfileAction}
            keepInputOnRefusal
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
                hint="Cannot be cleared once set."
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
              <Field label="Address line 1" htmlFor="addressLine1">
                <Input
                  id="addressLine1"
                  name="addressLine1"
                  defaultValue={organisation.addressLine1 ?? ''}
                  maxLength={255}
                />
              </Field>
              <Field label="Address line 2" htmlFor="addressLine2">
                <Input
                  id="addressLine2"
                  name="addressLine2"
                  defaultValue={organisation.addressLine2 ?? ''}
                  maxLength={255}
                />
              </Field>
              {/* Country, state and city as one dependent picker. The
                  country was a two-letter code typed from memory; state and
                  city were free text. */}
              <LocationSelect
                countryOptions={countryOptions()}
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
              <Field label="Tax id" htmlFor="taxId">
                <Input
                  id="taxId"
                  name="taxId"
                  defaultValue={organisation.taxId ?? ''}
                  maxLength={40}
                />
              </Field>
            </div>
            <div>
              <SubmitButton variant="primary" pendingLabel="Saving…">
                Save profile
              </SubmitButton>
            </div>
          </TrackedForm>
        </Modal>
      ) : null}

      {section === 'members' ? (
        <>
          <Panel
            title="Members"
            description="Who can sign in for your organisation. An owner can edit the profile and submit projects; a member can only work inside them."
            flush
            actions={
              canInvite ? (
                <Button
                  href={`${DETAIL_PATH}?section=members&edit=add-member`}
                  variant="primary"
                  size="sm"
                  iconLeft="plus"
                >
                  Add member
                </Button>
              ) : undefined
            }
          >
            {members.length > 0 ? (
              <Table
                ariaLabel="Organisation members"
                columns={memberColumns}
                rows={members}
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
                {detail ? 'No members yet.' : 'Members could not be loaded. Refresh in a moment.'}
              </p>
            )}
          </Panel>

          {canInvite ? (
            <Modal
              open={edit === 'add-member'}
              closedHref={`${DETAIL_PATH}?section=members`}
              title="Add member"
            >
              {/* §42 — invite by name and email. An address that already has an
                  account is added straight away; the old account-id form is gone. */}
              <InviteTeamMemberForm
                organisationId={organisation.id}
                cancelHref={`${DETAIL_PATH}?section=members`}
              />
            </Modal>
          ) : null}

          {/* One dialog per member, opened by `?edit=member:<userId>`. */}
          {isOwner
            ? members.map((member) => (
                <Modal
                  key={`edit-role-${member.user.id}`}
                  open={edit === `member:${member.user.id}`}
                  closedHref={`${DETAIL_PATH}?section=members`}
                  title={`Edit role — ${personName(member.user)}`}
                >
                  <form
                    action={updateOrgMemberAction}
                    style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}
                  >
                    <input type="hidden" name="id" value={organisation.id} />
                    <input type="hidden" name="userId" value={member.user.id} />
                    <Field label="Organisation role" htmlFor={`role-${member.user.id}`}>
                      <Select
                        id={`role-${member.user.id}`}
                        name="orgRole"
                        defaultValue={member.orgRole}
                        options={MEMBER_ROLE_OPTIONS}
                      />
                    </Field>
                    <div style={{ display: 'flex', gap: 'var(--space-4)' }}>
                      <SubmitButton variant="primary" pendingLabel="Saving…">
                        Save changes
                      </SubmitButton>
                      <Button href={`${DETAIL_PATH}?section=members`} variant="ghost">
                        Cancel
                      </Button>
                    </div>
                  </form>
                </Modal>
              ))
            : null}
        </>
      ) : null}

      {/* ── Pending and past invitations (§41) ──────────────────────────── */}
      {section === 'members' ? (
        <Panel
          title="Invitations"
          description="People invited by email who have not joined yet, and the ones who have."
          flush
        >
          {invitations === null ? (
            <p style={{ margin: 0, padding: 'var(--space-6)', color: 'var(--text-secondary)' }}>
              Invitations could not be loaded. Refresh in a moment.
            </p>
          ) : invitations.length === 0 ? (
            <div style={{ padding: 'var(--space-6)' }}>
              <EmptyState
                icon="message-square"
                title="No invitations yet"
                description="Invite a colleague by email above and it appears here until they join."
              />
            </div>
          ) : (
            <Table
              ariaLabel="Team invitations"
              columns={invitationColumns}
              rows={[...invitations]}
              rowKey={(row) => row.id}
              style={{ border: 'none', borderRadius: 0 }}
            />
          )}
        </Panel>
      ) : null}
    </DetailShell>
  )
}
