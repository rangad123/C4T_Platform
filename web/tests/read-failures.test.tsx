/**
 * Run with `npx tsx --test tests/read-failures.test.tsx`.
 *
 * A read that failed is not an empty list. Each page here used to answer a
 * down API with its "nothing yet" state — "No build to log time against",
 * "No open bugs right now" — which tells the reader something false and, on
 * the tester pages, points them away from work they actually have.
 */
import { api, renderPage, viewer } from './page-harness'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const none = { searchParams: Promise.resolve({}) }

beforeEach(() => {
  api.reset()
  viewer.role = 'TESTER'
})

test('timesheets: no builds read is a load failure, not "no build to log time against"', async () => {
  const { default: Page } = await import('@/app/app/tester/timesheets/page')
  api.reply('timesheets', [])
  const page = text(await renderPage(Page(none)))
  assert.match(page, /Your builds could not be loaded/)
  assert.doesNotMatch(page, /No build to log time against/)

  api.reply('projects/my-assignments', [])
  assert.match(text(await renderPage(Page(none))), /No build to log time against/)
})

test('new bug: a failed assignments read does not say there is no project to report against', async () => {
  const { default: Page } = await import('@/app/app/tester/bugs/new/page')
  const page = text(await renderPage(Page(none)))
  assert.match(page, /Your projects could not be loaded/)
  assert.doesNotMatch(page, /No project to report against/)

  api.reply('projects/my-assignments', [])
  assert.match(text(await renderPage(Page(none))), /No project to report against/)
})

test('tester dashboard: failed reads show as failures, never as zero or "nothing waiting"', async () => {
  const { default: Page } = await import('@/app/app/tester/page')
  api.reply('transactions/summary/mine', {
    currency: 'INR',
    earnedTotalMinor: '50000',
    earnedApprovedMinor: '50000',
    paidOutMinor: '0',
    tdsDeductedMinor: '0',
  })
  api.reply('notifications', [])
  const page = text(await renderPage(Page(none)))
  assert.match(page, /Your invitations could not be loaded/)
  assert.doesNotMatch(page, /Nothing waiting on you right now/)
  assert.match(page, /Your projects could not be loaded/)
  assert.doesNotMatch(page, /No projects yet/)
  assert.match(page, /Your transactions could not be loaded/)
  assert.doesNotMatch(page, /No transactions yet/)
  assert.match(page, /Your payout status could not be loaded/)
  assert.doesNotMatch(page, /Available to withdraw ₹\s?0/)
})

test('customer dashboard: a failed counts read is not "no open bugs right now"', async () => {
  viewer.role = 'CUSTOMER'
  const { default: Page } = await import('@/app/app/customer/page')
  api.reply('projects', [])
  api.reply('organisations/mine', [])
  const page = text(await renderPage(Page(none)))
  assert.match(page, /could not be loaded/)
  assert.doesNotMatch(page, /No open bugs right now/)

  api.reply('stats/customer', { projects: {}, openBugs: 0, openCriticalBugs: 0 })
  assert.match(text(await renderPage(Page(none))), /No open bugs right now/)
})

test('communication: a failed inbox read is not "nothing here yet"', async () => {
  for (const portal of ['tester', 'customer'] as const) {
    api.reset()
    viewer.role = portal.toUpperCase()
    const { default: Page } =
      portal === 'tester'
        ? await import('@/app/app/tester/communication/page')
        : await import('@/app/app/customer/communication/page')
    api.reply('communication/announcements', [])
    api.reply('notifications', [])
    const page = text(await renderPage(Page(none)))
    assert.match(page, /Your inbox could not be loaded/, portal)
    assert.doesNotMatch(page, /Nothing here yet/, portal)
    assert.match(page, /Your projects could not be loaded/, portal)
    assert.doesNotMatch(page, /You need (to be on )?a project/, portal)
  }
})

test('organisation pages: a failed read is not "you are not attached to an organisation"', async () => {
  viewer.role = 'CUSTOMER'
  const { default: Organisation } = await import('@/app/app/customer/organisation/page')
  const { default: BugTracker } = await import('@/app/app/customer/organisation/bug-tracker/page')
  for (const [name, Page] of [
    ['organisation', Organisation],
    ['bug tracker', BugTracker],
  ] as const) {
    api.reset()
    const page = text(await renderPage(Page(none)))
    assert.match(page, /Your organisation could not be loaded/, name)
    assert.doesNotMatch(page, /not attached to an organisation/, name)

    api.reply('organisations/mine', [])
    assert.match(text(await renderPage(Page(none))), /not attached to an organisation/, name)
  }
})

test('a crowdtester profile: failed work history is not "has not worked on your projects"', async () => {
  viewer.role = 'CUSTOMER'
  const { default: Page } = await import('@/app/app/customer/crowdtesters/[id]/page')
  api.reply('testers/discover/t1', {
    id: 't1',
    displayName: 'Tess T.',
    avatarFileId: null,
    headline: null,
    bio: null,
    profession: null,
    city: null,
    countryCode: null,
    ratingAverage: null,
    ratingCount: 0,
    bugsAcceptedCount: 0,
    projectsCompletedCount: 0,
    experienceYears: null,
    skills: [],
    devices: [],
    browsers: [],
  })
  const work = () =>
    renderPage(
      Page({
        params: Promise.resolve({ id: 't1' }),
        searchParams: Promise.resolve({ section: 'work' }),
      }),
    ).then(text)
  const page = await work()
  assert.match(page, /Their work history could not be loaded/)
  assert.doesNotMatch(page, /has not worked on any of your projects/)

  api.reply('testers/discover/t1/engagements', [])
  assert.match(await work(), /has not worked on any of your projects/)
})

test('tester dashboard: a failed standing read is not "Not rated yet" and zero bugs', async () => {
  const { default: Page } = await import('@/app/app/tester/page')
  const page = text(await renderPage(Page(none)))
  assert.doesNotMatch(page, /Not rated yet/)
  assert.doesNotMatch(page, /Bugs accepted 0 /)
  assert.match(page, /Bugs accepted — /)

  api.reply('testers/me', {
    ratingAverage: null,
    ratingCount: 0,
    bugsAcceptedCount: 0,
    projectsCompletedCount: 0,
  })
  const fresh = text(await renderPage(Page(none)))
  assert.match(fresh, /Not rated yet/)
  assert.match(fresh, /Bugs accepted 0 /)
})

test('admin templates: a failed read is not "no templates yet"', async () => {
  viewer.role = 'ADMIN'
  const { default: Page } = await import('@/app/app/admin/communication/templates/page')
  const page = text(await renderPage(Page(none)))
  assert.match(page, /Templates could not be loaded/)
  assert.doesNotMatch(page, /No templates yet/)

  api.reply('communication/templates', [])
  assert.match(text(await renderPage(Page(none))), /No templates yet/)
})
