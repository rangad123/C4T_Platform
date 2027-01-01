/**
 * Run with `npx tsx --test tests/auth-round10-pages.test.tsx`. Where a USER
 * account (neither a customer nor a tester yet) lands after signing in:
 * `ROLE_HOME.USER` named a page that did not exist, so it was "Page not
 * found" with no way to sign out.
 */
import { api, renderPage, viewer } from './page-harness'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ROLE_HOME } from '@/lib/api/types'

test('a USER account lands on a page that says what to do and lets them sign out', async () => {
  api.reset()
  viewer.role = 'USER'
  assert.equal(ROLE_HOME.USER, '/app/onboarding')
  const { default: OnboardingPage } = await import('@/app/app/onboarding/page')
  const html = await renderPage(OnboardingPage())
  assert.match(html, /Your account is not set up yet/)
  assert.match(html, /t@example.com/)
  assert.match(html, /Sign out/)
})
