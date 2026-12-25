/**
 * Run with `npx tsx --test tests/tester-apply-gate.test.tsx`.
 *
 * Applying checks the tester first: verified, active, NDA accepted. Find work
 * offered Apply regardless, and the refusal was worded for an admin ("That
 * tester has not accepted the NDA yet"). The page now says the step left and
 * offers Apply only once nothing stands in the way.
 */
import { api, renderPage, viewer } from './page-harness'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

/** The Apply form posts the build id; nothing else on the page does. */
const APPLY_FORM = /name="buildId"/

const build = {
  id: 'b1',
  name: 'Build 1',
  testType: null,
  startDate: null,
  endDate: null,
  targetDevices: [],
  targetBrowsers: [],
  targetCountries: [],
  project: { id: 'p1', title: 'Checkout', summary: null, platformTargets: [] },
  myApplication: null,
  myAssignmentStatus: null,
}

async function page(me: unknown): Promise<string> {
  const { default: Page } = await import('@/app/app/tester/apply/page')
  api.reply('open-builds', [build])
  api.reply('applications', [])
  if (me !== undefined) api.reply('testers/me', me)
  return renderPage(Page({ searchParams: Promise.resolve({}) }))
}

beforeEach(() => {
  api.reset()
  viewer.role = 'TESTER'
})

test('a tester who has not accepted the NDA is told so, and offered no Apply', async () => {
  const html = await page({ status: 'ACTIVE', ndaAcceptedAt: null })
  assert.match(html, /Accept the NDA on your profile before you apply/)
  assert.doesNotMatch(html, APPLY_FORM)
})

test('an unverified tester is told to verify their email', async () => {
  const html = await page({ status: 'PENDING', ndaAcceptedAt: null })
  assert.match(html, /Verify your email address before you apply/)
  assert.doesNotMatch(html, APPLY_FORM)
})

test('a ready tester, or an unreadable profile, still gets Apply', async () => {
  const ready = await page({ status: 'ACTIVE', ndaAcceptedAt: '2026-12-01T00:00:00Z' })
  assert.match(ready, APPLY_FORM)
  assert.doesNotMatch(ready, /One step before you can apply/)
  api.reset()
  assert.match(await page(undefined), APPLY_FORM)
})
