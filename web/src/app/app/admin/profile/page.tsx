import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { DetailShell } from '@/components/admin/DetailShell'
import { SectionTabs, resolveSection } from '@/components/admin/SectionTabs'
import { Panel } from '@/components/admin/Panel'
import { Modal } from '@/components/admin/Modal'
import { DescriptionList } from '@/components/admin/DescriptionList'
import { RoleBadge, StatusBadge } from '@/components/admin/StatusBadge'
import { Table, type TableColumn } from '@/components/ds/admin/Table'
import { EmptyState } from '@/components/ds/admin/EmptyState'
import { Badge } from '@/components/ds/core/Badge'
import { Button } from '@/components/ds/core/Button'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { Field } from '@/components/ds/forms/Field'
import { Input } from '@/components/ds/forms/Input'
import { PhoneNumberField } from '@/components/ds/forms/PhoneNumberField'
import { Select } from '@/components/ds/forms/Select'
import { TrackedForm } from '@/components/ds/forms/TrackedForm'
import { requireRole } from '@/lib/auth/session'
import { serverFetch } from '@/lib/api/server'
import { ApiError, type ActiveSession } from '@/lib/api/types'
import { orDash, personName } from '@/lib/admin/format'
import { EmailNotificationsPanel } from '@/components/settings/EmailNotificationsPanel'
import { NotificationTypesPanel } from '@/components/settings/NotificationTypesPanel'
import {
  saveProfile,
  changePassword,
  resendVerificationEmail,
  revokeSession,
  signOutEverywhere,
} from './actions'
import { CountrySelect } from '@/components/ds/forms/CountrySelect'
import { timezoneOptions, withCurrent } from '@/lib/geo/source'

export const metadata: Metadata = {
  title: 'Your profile',
  robots: { index: false, follow: false },
}

/**
 * The admin's own account — `/app/admin/profile`.
 *
 * Agreement §2.2, "Profile Management": the one page in the panel whose subject
 * is the person reading it. Four concerns, four panels, four independent
 * submits — a failed password change must never discard a name edit.
 *
 * WHAT IS DELIBERATELY READ-ONLY HERE. Role and status are shown but not
 * editable. `PATCH users/me` does not accept them (the API's own
 * `updateOwnProfileSchema` omits both), and that is the right shape: an admin
 * demoting or suspending themselves is a lockout, and the API guards the "last
 * active admin" case on `users/:id` precisely because it expects the change to
 * arrive from a user record, not from a self-edit.
 *
 * FEEDBACK. The actions redirect back here with `?ok=` or `?error=` and the
 * banner below turns the code into a sentence. That is the whole feedback
 * channel, so every form on the page stays a Server Component.
 */

const PROFILE_PATH = '/app/admin/profile'

/** Shape of `GET users/me` — the `userSelect` in the API's users.service. */
interface OwnProfile {
  id: string
  email: string
  role: string
  status: string
  firstName: string | null
  lastName: string | null
  phone: string | null
  countryCode: string | null
  timezone: string | null
  emailVerifiedAt: string | null
  lastLoginAt: string | null
  createdAt: string
  updatedAt: string
}

interface Notice {
  tone: 'success' | 'error'
  text: string
}

/**
 * Every code the actions can send back, as a sentence.
 *
 * Kept in the page rather than beside the actions because a `'use server'`
 * module may export nothing but async functions — a map exported from there
 * would unregister all four actions.
 */
const NOTICES: Record<string, Notice> = {
  // Successes
  profile: { tone: 'success', text: 'Your profile has been updated.' },
  password: {
    tone: 'success',
    text: 'Your password has been changed. Every other device has been signed out.',
  },
  session_revoked: { tone: 'success', text: 'That session has been signed out.' },
  email_prefs_on: {
    tone: 'success',
    text: 'Email notifications are on. We will email you when something needs your attention.',
  },
  email_prefs_off: {
    tone: 'success',
    text: 'Email notifications are off. You will still see everything under the bell, and payments and account changes are still emailed.',
  },
  notification_types_saved: {
    tone: 'success',
    text: 'Your notification choices are saved.',
  },
  email_prefs_failed: {
    tone: 'error',
    text: 'That preference could not be saved. Try again in a moment.',
  },
  verification_sent: {
    tone: 'success',
    text: 'If that address needs verifying, a new email is on its way.',
  },
  verification_failed: {
    tone: 'error',
    text: 'Could not send that. Try again in a moment.',
  },

  // Profile failures
  name_required: { tone: 'error', text: 'Enter a first name — it cannot be blank.' },
  country_code: {
    tone: 'error',
    text: 'Give the country as a two-letter code, for example IN or US.',
  },
  profile_invalid: {
    tone: 'error',
    text: 'The API rejected those details. Check the lengths: 80 characters for each name, 32 for the phone number.',
  },
  profile_forbidden: {
    tone: 'error',
    text: 'Your account is not allowed to edit its own profile. Ask another administrator to make the change.',
  },
  profile_failed: {
    tone: 'error',
    text: 'We could not save your profile. Try again in a moment.',
  },

  // Password failures
  password_missing: {
    tone: 'error',
    text: 'Fill in your current password and the new one.',
  },
  password_mismatch: {
    tone: 'error',
    text: 'The two new passwords do not match. Retype them and submit again.',
  },
  password_short: {
    tone: 'error',
    text: 'Your new password must be at least 12 characters.',
  },
  password_reused: {
    tone: 'error',
    text: 'The new password is the same as your current one. Choose a different one.',
  },
  password_wrong: { tone: 'error', text: 'That is not your current password.' },
  password_weak: {
    tone: 'error',
    text: 'That password was rejected. Use at least 12 characters, mixing upper, lower, a number and a symbol.',
  },
  password_google: {
    tone: 'error',
    text: 'This account signs in with Google and has no password to replace. To set one, ask for a reset link on the Forgot password page, /forgot-password.',
  },
  password_limited: { tone: 'error', text: 'Too many wrong passwords. Try again in 15 minutes.' },
  password_failed: {
    tone: 'error',
    text: 'We could not change your password. Try again in a moment.',
  },

  // Session failures
  session_missing: { tone: 'error', text: 'That session has already ended.' },
  session_forbidden: { tone: 'error', text: 'You can only end your own sessions.' },
  session_failed: {
    tone: 'error',
    text: 'We could not end that session. Try again in a moment.',
  },
}

/** `2026-08-14T12:09:18.713Z` → `14 Aug 2026, 12:09`. */
function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

/**
 * A readable device name from a user-agent string.
 *
 * Order is load-bearing: Edge and Opera both claim to be Chrome, and Chrome
 * claims to be Safari, so the narrower tokens have to be tested first. Nothing
 * here is a security decision — it is a label, and the raw string stays on the
 * row underneath it so an admin can always read what the server actually saw.
 */
function deviceLabel(userAgent: string | null): string {
  if (!userAgent) return 'Unknown device'

  const browser = userAgent.includes('Edg/')
    ? 'Edge'
    : /OPR\/|Opera/.test(userAgent)
      ? 'Opera'
      : userAgent.includes('Chrome/')
        ? 'Chrome'
        : userAgent.includes('Firefox/')
          ? 'Firefox'
          : userAgent.includes('Safari/')
            ? 'Safari'
            : null

  const platform = userAgent.includes('Windows NT')
    ? 'Windows'
    : userAgent.includes('Android')
      ? 'Android'
      : /iPhone|iPad|iPod/.test(userAgent)
        ? 'iOS'
        : /Mac OS X|Macintosh/.test(userAgent)
          ? 'macOS'
          : userAgent.includes('Linux')
            ? 'Linux'
            : null

  if (browser && platform) return `${browser} on ${platform}`
  return browser ?? platform ?? 'Unknown device'
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

const SESSION_COLUMNS: readonly TableColumn<ActiveSession>[] = [
  {
    key: 'device',
    header: 'Device',
    render: (session) => (
      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 'var(--space-3)',
          flexWrap: 'wrap',
        }}
      >
        {deviceLabel(session.userAgent)}
        {session.isCurrent ? (
          <Badge tone="accent" uppercase={false}>
            This device
          </Badge>
        ) : null}
      </span>
    ),
    renderSecondary: (session) =>
      session.userAgent ? truncate(session.userAgent, 78) : 'No user-agent was sent',
  },
  {
    key: 'ip',
    header: 'IP address',
    render: (session) =>
      session.ipAddress ? (
        <span style={{ fontFamily: 'var(--font-mono)' }}>{session.ipAddress}</span>
      ) : (
        <span style={{ color: 'var(--text-muted)' }}>—</span>
      ),
  },
  {
    key: 'created',
    header: 'Signed in',
    render: (session) => formatDateTime(session.createdAt),
  },
  {
    key: 'lastUsed',
    header: 'Last used',
    render: (session) => formatDateTime(session.lastUsedAt),
    renderSecondary: (session) => `Expires ${formatDateTime(session.absoluteExpiresAt)}`,
  },
  {
    key: 'revoke',
    header: <span className="c4t-visually-hidden">End session</span>,
    align: 'right',
    render: (session) => (
      /**
       * One form per row rather than one form with a per-row submit value: the
       * `Button` primitive takes no `name`, `value` or `form` prop, and
       * restating the control geometry on a bare `<button>` would duplicate the
       * size scale that the design system owns.
       */
      <form action={revokeSession} style={{ display: 'inline-flex' }}>
        <input type="hidden" name="sessionId" value={session.id} />
        <SubmitButton
          variant="secondary"
          size="sm"
          pendingLabel={session.isCurrent ? 'Signing out…' : 'Ending session…'}
        >
          {session.isCurrent ? 'Sign out here' : 'End session'}
        </SubmitButton>
      </form>
    ),
  },
]

/**
 * IANA zone names straight from the platform's own ICU data, so the list cannot
 * drift from what `Intl` will accept. Computed once per module load, not per
 * request.
 */

/**
 * Contact details, credentials and live sessions are three different jobs,
 * and the last two are what someone reaches for when something is wrong.
 * Tabs put both one click away instead of below a form nobody is editing.
 */
const SECTIONS = [
  { value: 'profile', label: 'Profile', icon: 'user-check' },
  { value: 'password', label: 'Password', icon: 'lock' },
  { value: 'notifications', label: 'Notifications', icon: 'bell' },
  { value: 'sessions', label: 'Active sessions', icon: 'monitor' },
] as const

export default async function AdminProfilePage({
  searchParams,
}: {
  searchParams: Promise<{ ok?: string; error?: string; section?: string; edit?: string }>
}) {
  await requireRole(['ADMIN', 'SUB_ADMIN'], PROFILE_PATH)

  const params = await searchParams
  const section = resolveSection(SECTIONS, params.section)
  const edit = params.edit ?? ''
  const notice = NOTICES[params.error ?? ''] ?? NOTICES[params.ok ?? ''] ?? null

  let profile: OwnProfile | null = null
  let profileError: 'forbidden' | 'unknown' | null = null

  try {
    profile = await serverFetch<OwnProfile>('users/me')
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound()
    else if (error instanceof ApiError && error.status === 403) profileError = 'forbidden'
    else profileError = 'unknown'
  }

  if (!profile) {
    return (
      <DetailShell crumbs={[{ label: 'Your profile' }]} eyebrow="Account" title="Your profile">
        <EmptyState
          icon={profileError === 'forbidden' ? 'lock' : 'alert-triangle'}
          title={
            profileError === 'forbidden'
              ? 'Your account cannot read its own profile'
              : "We couldn't load your profile"
          }
          description={
            profileError === 'forbidden'
              ? 'The API refused the request. Ask another administrator to check your account.'
              : 'The accounts service is unreachable. Refresh in a moment.'
          }
        />
      </DetailShell>
    )
  }

  // Sessions are a second read: a failure there must not blank the profile.
  let sessions: readonly ActiveSession[] = []
  let sessionsFailed = false
  try {
    sessions = await serverFetch<ActiveSession[]>('auth/sessions')
  } catch {
    sessionsFailed = true
  }

  const displayName = personName(profile)
  // Every zone the account might already hold, even one ICU no longer lists.
  const zoneOptions = withCurrent(timezoneOptions(), profile.timezone)

  return (
    <DetailShell
      crumbs={[{ label: 'Your profile' }]}
      eyebrow="Account"
      title={displayName}
      subtitle={profile.email}
      badges={
        <>
          <RoleBadge role={profile.role} />
          <StatusBadge status={profile.status} />
        </>
      }
      tabs={<SectionTabs basePath="/app/admin/profile" tabs={SECTIONS} active={section} />}
      aside={
        <Panel title="Account" description="Set by the platform, not editable from this page.">
          <DescriptionList
            items={[
              { label: 'Email', value: profile.email, wide: true },
              { label: 'Role', value: <RoleBadge role={profile.role} /> },
              { label: 'Status', value: <StatusBadge status={profile.status} /> },
              {
                label: 'Email verified',
                value: profile.emailVerifiedAt
                  ? formatDateTime(profile.emailVerifiedAt)
                  : 'Not verified',
                wide: true,
              },
              {
                label: 'Last sign-in',
                value: formatDateTime(profile.lastLoginAt),
                wide: true,
              },
            ]}
          />
          {!profile.emailVerifiedAt ? (
            <form action={resendVerificationEmail} style={{ marginTop: 'var(--space-5)' }}>
              <input type="hidden" name="email" value={profile.email} />
              <SubmitButton variant="secondary" size="sm" iconLeft="mail" pendingLabel="Sending…">
                Resend verification email
              </SubmitButton>
            </form>
          ) : null}
          <p
            style={{
              margin: 'var(--space-5) 0 0',
              paddingTop: 'var(--space-5)',
              borderTop: '1px solid var(--border-subtle)',
              color: 'var(--text-secondary)',
              fontSize: 'var(--type-body-sm-size)',
              lineHeight: 1.5,
            }}
          >
            Role and status are changed on your record under Users, by another administrator — never
            here. Editing your own would let you lock yourself out of the panel.
          </p>
        </Panel>
      }
    >
      {notice ? (
        <p
          role={notice.tone === 'error' ? 'alert' : 'status'}
          style={{
            margin: 0,
            padding: 'var(--space-4) var(--space-5)',
            borderRadius: 'var(--radius-md)',
            border: '1px solid var(--border-default)',
            background:
              notice.tone === 'error' ? 'var(--status-error-bg)' : 'var(--status-success-bg)',
            color: notice.tone === 'error' ? 'var(--status-error-fg)' : 'var(--status-success-fg)',
            fontSize: 'var(--type-body-sm-size)',
            lineHeight: 1.5,
          }}
        >
          {notice.text}
        </p>
      ) : null}

      {section === 'profile' ? (
        <>
          <Panel
            title="Profile"
            description="How your name and contact details appear across the panel."
            actions={
              <Button
                href={`${PROFILE_PATH}?section=profile&edit=profile`}
                variant="primary"
                size="sm"
                iconLeft="pencil"
              >
                Edit
              </Button>
            }
          >
            <DescriptionList
              items={[
                { label: 'First name', value: orDash(profile.firstName) },
                { label: 'Last name', value: orDash(profile.lastName) },
                { label: 'Phone', value: orDash(profile.phone) },
                { label: 'Country', value: orDash(profile.countryCode) },
                { label: 'Timezone', value: profile.timezone ?? 'Not set', wide: true },
              ]}
            />
          </Panel>

          <Modal
            open={edit === 'profile'}
            closedHref={`${PROFILE_PATH}?section=profile`}
            title="Edit profile"
          >
            <TrackedForm
              action={saveProfile}
              style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-6)' }}
            >
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                  gap: 'var(--space-5)',
                }}
              >
                <Field label="First name" htmlFor="firstName" required>
                  <Input
                    id="firstName"
                    name="firstName"
                    defaultValue={profile.firstName ?? ''}
                    maxLength={80}
                    autoComplete="given-name"
                    required
                  />
                </Field>

                <Field label="Last name" htmlFor="lastName">
                  <Input
                    id="lastName"
                    name="lastName"
                    defaultValue={profile.lastName ?? ''}
                    maxLength={80}
                    autoComplete="family-name"
                  />
                </Field>

                <PhoneNumberField id="phone" defaultValue={profile.phone} />

                <Field label="Country" htmlFor="countryCode">
                  <CountrySelect id="countryCode" defaultValue={profile.countryCode} />
                </Field>

                <Field
                  label="Timezone"
                  htmlFor="timezone"
                  hint="Used for the dates and times shown to you."
                >
                  <Select
                    id="timezone"
                    name="timezone"
                    defaultValue={profile.timezone ?? ''}
                    placeholder="Not set"
                    options={zoneOptions}
                  />
                </Field>
              </div>

              <div style={{ display: 'flex', gap: 'var(--space-4)' }}>
                <SubmitButton variant="primary" pendingLabel="Saving profile…">
                  Save profile
                </SubmitButton>
                <Button href={`${PROFILE_PATH}?section=profile`} variant="ghost">
                  Cancel
                </Button>
              </div>
            </TrackedForm>
          </Modal>
        </>
      ) : null}

      {section === 'notifications' ? (
        <>
          <EmailNotificationsPanel returnTo={`${PROFILE_PATH}?section=notifications`} />
          <NotificationTypesPanel returnTo={`${PROFILE_PATH}?section=notifications`} />
        </>
      ) : null}

      {section === 'password' ? (
        <>
          <Panel
            title="Password"
            description="Changing it keeps you signed in here and signs you out on every other device."
            actions={
              <Button
                href={`${PROFILE_PATH}?section=password&edit=password`}
                variant="primary"
                size="sm"
                iconLeft="lock"
              >
                Change password
              </Button>
            }
          >
            <p
              style={{
                margin: 0,
                color: 'var(--text-muted)',
                fontSize: 'var(--type-body-sm-size)',
              }}
            >
              Not shown here for your own protection — use Change password to set a new one.
            </p>
          </Panel>

          <Modal
            open={edit === 'password'}
            closedHref={`${PROFILE_PATH}?section=password`}
            title="Change password"
          >
            <TrackedForm
              action={changePassword}
              style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}
            >
              <Field label="Current password" htmlFor="currentPassword" required>
                <Input
                  id="currentPassword"
                  name="currentPassword"
                  type="password"
                  autoComplete="current-password"
                  required
                  showPasswordToggle
                />
              </Field>

              <Field
                label="New password"
                htmlFor="newPassword"
                hint="At least 12 characters, mixing upper, lower, a number and a symbol."
                required
              >
                <Input
                  id="newPassword"
                  name="newPassword"
                  type="password"
                  minLength={12}
                  maxLength={200}
                  autoComplete="new-password"
                  required
                  showPasswordToggle
                  showStrength
                />
              </Field>

              <Field label="Confirm new password" htmlFor="confirmPassword" required>
                <Input
                  id="confirmPassword"
                  name="confirmPassword"
                  type="password"
                  minLength={12}
                  maxLength={200}
                  autoComplete="new-password"
                  required
                  showPasswordToggle
                />
              </Field>

              <div style={{ display: 'flex', gap: 'var(--space-4)', marginTop: 'var(--space-1)' }}>
                <SubmitButton variant="primary" pendingLabel="Changing password…">
                  Update password
                </SubmitButton>
                <Button href={`${PROFILE_PATH}?section=password`} variant="ghost">
                  Cancel
                </Button>
              </div>
            </TrackedForm>
          </Modal>
        </>
      ) : null}

      {section === 'sessions' ? (
        <Panel
          title="Active sessions"
          description="Every device holding a live sign-in for your account."
          actions={
            <form action={signOutEverywhere}>
              <SubmitButton
                variant="secondary"
                size="sm"
                iconLeft="log-out"
                pendingLabel="Signing out everywhere…"
              >
                Sign out everywhere, including here
              </SubmitButton>
            </form>
          }
          flush={!sessionsFailed && sessions.length > 0}
        >
          {sessionsFailed ? (
            <EmptyState
              icon="alert-triangle"
              title="We couldn't read your sessions"
              description="The sign-in service did not answer. Refresh in a moment."
            />
          ) : sessions.length === 0 ? (
            <EmptyState
              icon="shield-check"
              title="No live sessions are recorded"
              description="Your current sign-in should appear here. If it does not, the session store is out of step with your cookies — sign out and back in."
            />
          ) : (
            <Table
              columns={SESSION_COLUMNS}
              rows={sessions}
              rowKey={(session) => session.id}
              ariaLabel="Devices where you are signed in"
              /* The panel already draws the frame — drop the table's own so the
                   two hairlines do not stack into one heavy 2px rule. */
              style={{
                border: 'none',
                borderRadius: 'var(--radius-none)',
                background: 'transparent',
              }}
            />
          )}
        </Panel>
      ) : null}
    </DetailShell>
  )
}
