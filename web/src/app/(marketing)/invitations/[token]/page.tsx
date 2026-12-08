import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { getUser } from '@/lib/auth/session'
import { logoutAction } from '@/lib/auth/actions'
import { serverFetch } from '@/lib/api/server'
import { ApiError } from '@/lib/api/types'
import Link from 'next/link'
import { Button } from '@/components/ds/core/Button'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { Field } from '@/components/ds/forms/Field'
import { Input } from '@/components/ds/forms/Input'
import { Checkbox } from '@/components/ds/forms/Checkbox'
import { currentAuthHeaders } from '@/lib/auth/request-context'
import { completeInvitationAction } from './actions'

export const metadata: Metadata = {
  title: 'Team invitation',
  robots: { index: false, follow: false },
}

/**
 * `/invitations/[token]` — where a team invitation email lands (§42).
 *
 * Sits in the marketing group because the recipient is very often signed out,
 * and may not have an account at all. The page therefore has three jobs
 * depending on who is looking:
 *
 *   signed out, new account  → "Set your password and details": the account
 *                              was created when the invitation was sent, so
 *                              this is the only step; completing it signs
 *                              them in and lands on the project they were
 *                              invited to (`?project=`)
 *   signed out, has account  → sign in to accept; a link never signs an
 *                              existing account in
 *   signed in, matching      → one button, which accepts
 *   signed in, other         → say so plainly; the API refuses it anyway
 *
 * The token is only ever POSTed to the API, which compares its HASH. The
 * preview shows the invited address and name to whoever holds the link,
 * which is what the link is for.
 *
 * No `<main>` here: `MarketingShell` already renders one. See the note in
 * `app/not-found.tsx`.
 */

/** `POST /v1/auth/invitation/preview`. */
interface InvitationPreview {
  email: string
  organisation: { name: string }
  hasAccount: boolean
  firstName: string | null
  lastName: string | null
  phone: string | null
}

/** What the accept endpoint returns once it succeeds. */
interface AcceptedInvitation {
  organisation: { id: string; name: string }
  orgRole: string
}

const OUTCOMES: Record<string, string> = {
  used: 'That invitation has already been used. If you are on the team, sign in and you will see it.',
  withdrawn: 'That invitation was withdrawn by the person who sent it.',
  expired: 'That invitation has expired. Ask whoever invited you to send a new one.',
  failedPreview: 'That invitation could not be opened right now. Try again in a moment.',
  mismatch:
    'That invitation was sent to a different email address. Sign in with the address it was sent to, then open the link again.',
  missing: 'That invitation link is not valid. Check you copied the whole link from the email.',
  failed: 'That invitation could not be accepted right now. Try again in a moment.',
}

export default async function InvitationPage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>
  searchParams: Promise<{ outcome?: string; detail?: string; project?: string }>
}) {
  const { token } = await params
  const { outcome, detail, project } = await searchParams
  const user = await getUser()

  /* Signed out: what the link is for, or why it cannot be used. */
  let preview: InvitationPreview | null = null
  let previewProblem: string | undefined
  if (!user) {
    try {
      preview = await serverFetch<InvitationPreview>('auth/invitation/preview', {
        method: 'POST',
        body: { token },
        headers: await currentAuthHeaders(),
      })
    } catch (error) {
      if (!(error instanceof ApiError)) throw error
      previewProblem =
        error.status === 404
          ? OUTCOMES.missing
          : error.status === 409
            ? error.message.includes('expired')
              ? OUTCOMES.expired
              : error.message.includes('withdrawn')
                ? OUTCOMES.withdrawn
                : error.message.includes('already been used')
                  ? OUTCOMES.used
                  : // "cannot be used": the API's own sentence says what to do.
                    error.message
            : OUTCOMES.failedPreview
    }
  }

  /**
   * Accepting is a Server Action rather than something that runs on load: a
   * GET must not change state, and email clients and link scanners routinely
   * fetch URLs before a person ever clicks.
   */
  async function accept() {
    'use server'
    try {
      const result = await serverFetch<AcceptedInvitation>('organisations/invitations/accept', {
        method: 'POST',
        body: { token },
      })
      redirect(`/app/customer/organisation?section=members&notice=joined-${result.organisation.id}`)
    } catch (error) {
      if (!(error instanceof ApiError)) throw error
      /*
        A 403 carries its own message and it is the useful one: the API names
        the address the invitation went to, masked. The generic line here said
        only "a different email address", which is why production logs show
        the same person retrying six times — nothing on the page told them
        which account to use. Passed through rather than mapped to a constant.
      */
      if (error.status === 403 && error.message) {
        redirect(
          `/invitations/${encodeURIComponent(token)}?outcome=mismatch&detail=${encodeURIComponent(
            error.message,
          )}`,
        )
      }
      const code =
        error.status === 404
          ? 'missing'
          : error.status === 403
            ? 'mismatch'
            : error.status === 409
              ? // The API distinguishes used / withdrawn / expired in its
                // message; the page maps them by reading which one it was.
                error.message.includes('expired')
                ? 'expired'
                : error.message.includes('withdrawn')
                  ? 'withdrawn'
                  : 'used'
              : 'failed'
      redirect(`/invitations/${encodeURIComponent(token)}?outcome=${code}`)
    }
  }

  const problem = detail?.trim() ? detail : outcome ? OUTCOMES[outcome] : previewProblem
  const signInHref = `/login?next=${encodeURIComponent(`/invitations/${token}`)}`

  return (
    <div
      style={{
        padding: 'var(--space-11) var(--space-7)',
        display: 'flex',
        justifyContent: 'center',
      }}
    >
      <div
        style={{
          padding: 'var(--space-9)',
          background: 'var(--surface-canvas)',
          border: '1px solid var(--border-default)',
          borderRadius: 'var(--radius-card)',
          boxShadow: 'var(--shadow-md)',
          width: '100%',
          maxWidth: 520,
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--space-5)',
        }}
      >
        <h1 className="c4t-display-sm" style={{ margin: 0 }}>
          {preview && !preview.hasAccount
            ? 'Set your password and details'
            : 'You have been invited to a team'}
        </h1>

        {problem ? (
          <p role="alert" style={{ margin: 0, color: 'var(--status-error-fg)' }}>
            {problem}
          </p>
        ) : null}

        {!user && !preview ? (
          /* Used, withdrawn, expired or unknown: the message above says which. */
          <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
            Already set your password?{' '}
            <Link href="/login" style={{ color: 'var(--text-brand)' }}>
              Sign in
            </Link>
            . Otherwise ask whoever invited you to send a new invitation.
          </p>
        ) : !user && preview?.hasAccount ? (
          <>
            <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
              <strong>{preview.email}</strong> already has a Crowd4Test account. Sign in with it to
              join {preview.organisation.name}.
            </p>
            <Button href={signInHref} variant="primary">
              Sign in to accept
            </Button>
          </>
        ) : !user && preview ? (
          <>
            {/*
              Not a sign-up: the account was created on the invited address
              when the invitation was sent. Setting the password here is what
              signs them in, so nothing else is reachable before it.
            */}
            <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
              Your account for <strong>{preview.email}</strong> is ready. Choose a password and
              check your details to join {preview.organisation.name}.
            </p>
            <form
              action={completeInvitationAction}
              style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}
            >
              <input type="hidden" name="token" value={token} />
              <input type="hidden" name="project" value={project ?? ''} />
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                  gap: 'var(--space-4)',
                }}
              >
                <Field label="First name" htmlFor="firstName" required>
                  <Input
                    id="firstName"
                    name="firstName"
                    autoComplete="given-name"
                    required
                    defaultValue={preview.firstName ?? ''}
                  />
                </Field>
                <Field label="Last name" htmlFor="lastName">
                  <Input
                    id="lastName"
                    name="lastName"
                    autoComplete="family-name"
                    defaultValue={preview.lastName ?? ''}
                  />
                </Field>
              </div>
              <Field label="Phone" htmlFor="phone" hint="Optional.">
                <Input
                  id="phone"
                  name="phone"
                  type="tel"
                  autoComplete="tel"
                  defaultValue={preview.phone ?? ''}
                />
              </Field>
              <Field
                label="Password"
                htmlFor="password"
                required
                hint="12+ characters, mixing upper, lower, a number and a symbol."
              >
                <Input
                  id="password"
                  name="password"
                  type="password"
                  autoComplete="new-password"
                  required
                  minLength={12}
                  iconLeft="lock"
                  showPasswordToggle
                  showStrength
                />
              </Field>
              <Field label="Confirm password" htmlFor="confirmPassword" required>
                <Input
                  id="confirmPassword"
                  name="confirmPassword"
                  type="password"
                  autoComplete="new-password"
                  required
                  minLength={12}
                  iconLeft="lock"
                  showPasswordToggle
                />
              </Field>
              <Checkbox
                id="acceptedTerms"
                name="acceptedTerms"
                required
                label="I accept the"
                labelSuffix={
                  <>
                    <Link href="/legal/terms" style={{ color: 'var(--text-brand)' }}>
                      Terms of Use
                    </Link>{' '}
                    and{' '}
                    <Link href="/legal/privacy" style={{ color: 'var(--text-brand)' }}>
                      Privacy Policy
                    </Link>
                    .
                  </>
                }
                aria-label="I accept the Terms of Use and Privacy Policy"
              />
              <SubmitButton variant="primary" pendingLabel="Saving…">
                Save and continue
              </SubmitButton>
            </form>
          </>
        ) : user ? (
          <>
            <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
              You are signed in as <strong>{user.email}</strong>. Accepting adds this account to the
              team that invited you.
            </p>
            <form action={accept}>
              <SubmitButton variant="primary" pendingLabel="Joining the team…">
                Accept the invitation
              </SubmitButton>
            </form>
            {/*
              A control, not just an instruction.

              This used to say "sign out and sign back in" and stop there —
              but there is no sign-out anywhere in the marketing shell, so the
              reader was told to do something the page gave them no way to do.
              The button signs out and lands them on sign-in with this
              invitation still queued as `next`, so the link survives the
              round trip and they do not have to find the email again.
            */}
            <form action={logoutAction}>
              <input
                type="hidden"
                name="next"
                value={`/login?next=${encodeURIComponent(`/invitations/${token}`)}`}
              />
              <p
                style={{
                  margin: '0 0 var(--space-3)',
                  color: 'var(--text-muted)',
                  fontSize: 'var(--type-body-sm-size)',
                }}
              >
                Invited under a different address? Switch accounts and you will come straight back
                here.
              </p>
              <SubmitButton variant="secondary" pendingLabel="Signing out…">
                Sign out and use another account
              </SubmitButton>
            </form>
          </>
        ) : null}
      </div>
    </div>
  )
}
