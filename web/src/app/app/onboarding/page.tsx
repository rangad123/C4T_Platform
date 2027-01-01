import type { Metadata } from 'next'
import { AuthCard, AuthPage } from '@/components/auth/AuthCard'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { logoutAction } from '@/lib/auth/actions'
import { requireRole } from '@/lib/auth/session'

export const metadata: Metadata = {
  title: 'Account not set up',
  robots: { index: false, follow: false },
}

/**
 * Where a USER account lands (`ROLE_HOME.USER`): an account that is neither a
 * customer nor a tester yet. Admin-created "User" accounts and the legacy
 * platform's developer accounts are this role. The page did not exist, so
 * signing in showed "Page not found" with no way to sign out (Proxy sends a
 * signed-in visitor from /login back here). Anyone else is sent to their own
 * home by `requireRole`.
 */
export default async function OnboardingPage() {
  const user = await requireRole(['USER'], '/app/onboarding')

  return (
    <AuthPage>
      <AuthCard>
        <h1 className="c4t-heading-lg" style={{ marginBottom: 'var(--space-3)' }}>
          Your account is not set up yet
        </h1>
        <p
          style={{
            color: 'var(--text-secondary)',
            fontSize: 'var(--type-body-sm-size)',
            marginBottom: 'var(--space-6)',
          }}
        >
          {user.email} is not on a customer team or a tester yet. Ask the person who invited you to
          add you to their team, or ask a Crowd4Test administrator to set your account up.
        </p>
        <form action={logoutAction}>
          <SubmitButton variant="secondary" size="lg" fullWidth pendingLabel="Signing out…">
            Sign out
          </SubmitButton>
        </form>
      </AuthCard>
    </AuthPage>
  )
}
