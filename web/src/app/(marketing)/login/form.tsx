import Link from 'next/link'
import { Field } from '@/components/ds/forms/Field'
import { Input } from '@/components/ds/forms/Input'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { Icon } from '@/components/ds/core/Icon'
import { AuthDivider, GoogleButton } from '@/components/auth/GoogleButton'
import { loginAction } from '@/lib/auth/actions'

/**
 * The shared sign-in form, rendered by `/login` and by the dialog at
 * `@auth/(.)login`.
 *
 * Two callers, one form. The page handles the already-signed-in redirect and
 * the wrapper chrome; the dialog supplies a backdrop instead; this handles
 * the fields. (An earlier note here said the modal had been removed — it is
 * back, and the reason it was removed the first time is addressed rather than
 * repeated: see the comment on `AuthModal`.)
 *
 * The form is a Server Component bound to `loginAction`. There is no
 * `useFormState`, no client bundle — feedback rides on the `?error=` query
 * parameter the action sets when a submission fails. That keeps the form
 * out of the client-component allowlist and means it works the same with
 * JS disabled.
 *
 * Open-redirect prevention is the action's job, not the page's: the form
 * only echoes `next` back into a hidden field. See `lib/safe-redirect.ts`.
 */

const ERROR_MESSAGES: Record<string, string> = {
  invalid_credentials: 'That email and password did not match. Try again.',
  email_not_verified: 'Verify your email before signing in. Check your inbox for the link we sent.',
  account_locked:
    'This account is temporarily locked after repeated failed attempts. Try again in a few minutes.',
  /*
    `too_many_requests`, not `rate_limited`. The key here has to be the API's
    own error code lowercased — see `lib/auth/actions.ts`, which passes
    `body.error.code.toLowerCase()` straight through. `rate_limited` was never
    a code this app emits, so a rate-limited sign-in fell through to the
    generic "Sign-in failed. Please try again." and read as a wrong password.
    That is the worst possible thing to say here: it invites more attempts,
    and more attempts are exactly what the limiter is counting.
  */
  too_many_requests:
    'Too many sign-in attempts from this device. Your password is fine — wait about 15 minutes and try again.',
  network: 'Could not reach the sign-in service. Check your connection and retry.',
  missing: 'Enter your email and password to continue.',
  google_unavailable:
    'Google sign-in is not configured on this deployment. Use email and password instead.',
  google_failed: 'Google sign-in did not complete. Try again, or use email and password.',
  google_state: 'That sign-in took too long. Try again.',
  google_rejected: 'Google sign-in could not be verified. Try again, or use email and password.',
  google_unverified:
    'Google has not verified this email address, so we cannot use it to sign you in. Use email and password instead.',
  password_not_set: 'This account has no password yet. Use Forgot password to set one.',
  account_unavailable: 'This account is suspended or deactivated. Contact an administrator.',
  google_login_password_required:
    'This account uses Google sign-in. Use the Continue with Google button.',
}

function errorMessage(code: string | undefined): string | null {
  if (!code) return null
  return ERROR_MESSAGES[code] ?? 'Sign-in failed. Please try again.'
}

export default async function LoginForm({
  searchParams,
}: {
  searchParams?: Promise<{ next?: string; error?: string; email?: string; notice?: string }>
} = {}) {
  const params = searchParams
    ? await searchParams
    : { next: undefined, error: undefined, email: undefined, notice: undefined }
  const message = errorMessage(params.error)
  const preservedEmail = params.email ?? ''

  return (
    <div>
      <h1 className="c4t-heading-lg" style={{ marginBottom: 'var(--space-3)' }}>
        Sign in
      </h1>

      {params.notice === 'password_reset' || params.notice === 'email_verified' ? (
        <div
          role="status"
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: 'var(--space-3)',
            padding: 'var(--space-4) var(--space-5)',
            marginBottom: 'var(--space-6)',
            background: 'var(--status-success-bg)',
            color: 'var(--status-success-fg)',
            borderRadius: 'var(--radius-input)',
            fontSize: 'var(--type-body-sm-size)',
            lineHeight: 1.45,
          }}
        >
          <Icon name="check-circle-2" size={18} style={{ flex: 'none', marginTop: 2 }} />
          <span>
            {params.notice === 'email_verified'
              ? 'Your email is verified. Sign in to continue.'
              : 'Your password has been updated. Sign in with your new password.'}
          </span>
        </div>
      ) : null}

      {message ? (
        <div
          role="alert"
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: 'var(--space-3)',
            padding: 'var(--space-4) var(--space-5)',
            marginBottom: 'var(--space-6)',
            background: 'var(--status-error-bg)',
            color: 'var(--status-error-fg)',
            borderRadius: 'var(--radius-input)',
            fontSize: 'var(--type-body-sm-size)',
            lineHeight: 1.45,
          }}
        >
          <Icon name="alert-triangle" size={18} style={{ flex: 'none', marginTop: 2 }} />
          <span>{message}</span>
        </div>
      ) : null}

      <form
        action={loginAction}
        style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}
      >
        <GoogleButton next={params.next ?? undefined} label="Continue with Google" intent="login" />
        <AuthDivider />

        <input type="hidden" name="next" value={params.next ?? ''} />

        <Field label="Email" htmlFor="email" required>
          <Input
            id="email"
            name="email"
            type="email"
            autoComplete="email"
            required
            defaultValue={preservedEmail}
            placeholder="you@company.com"
            iconLeft="mail"
          />
        </Field>

        <Field label="Password" htmlFor="password" required>
          <Input
            id="password"
            name="password"
            type="password"
            autoComplete="current-password"
            required
            iconLeft="lock"
            showPasswordToggle
          />
        </Field>

        <SubmitButton
          variant="primary"
          size="lg"
          fullWidth
          iconRight="arrow-right"
          pendingLabel="Signing in…"
        >
          Sign in
        </SubmitButton>
      </form>

      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginTop: 'var(--space-7)',
          paddingTop: 'var(--space-6)',
          borderTop: '1px solid var(--border-default)',
          fontSize: 'var(--type-body-sm-size)',
          color: 'var(--text-secondary)',
        }}
      >
        {/*
          `Link`, not a bare `<a>`. A plain anchor is a full page load, and an
          intercepting route only fires on a CLIENT-SIDE navigation — so from
          inside the sign-in dialog, "Create an account" tore the whole page
          down and rebuilt it as the standalone register screen. Through
          `Link` it swaps the dialog's contents instead, and the page behind
          stays where it was.

          `/forgot-password` has no intercepting route, so that one still
          lands on its own page — which is right: resetting a password is a
          detour out of signing in, not a step within it.
        */}
        <Link
          href="/forgot-password"
          /* `replace`, for the same reason as the register link below: the
             password screens are the same modal to the reader, so moving
             between them must not stack history entries. */
          replace
          style={{
            color: 'var(--text-brand)',
            textDecoration: 'underline',
            textUnderlineOffset: 3,
          }}
        >
          Forgot password
        </Link>
        <Link
          href="/register"
          /* `replace`, not a push. Sign-in and register are two faces of ONE
             modal, so moving between them should not leave the other on the
             history stack — otherwise closing the register dialog reopens
             sign-in instead of returning to the page underneath. */
          replace
          style={{
            color: 'var(--text-brand)',
            textDecoration: 'underline',
            textUnderlineOffset: 3,
          }}
        >
          Create an account
        </Link>
      </div>
    </div>
  )
}
