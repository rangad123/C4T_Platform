/**
 * Run with `npx tsx --test tests/tester-round10.test.ts`.
 *
 * Saving a browser the API refused for a reason the tester can fix: a version
 * of another browser, or a browser and version already listed. Both used to
 * end on "That did not save. Try again in a moment.", which fixes neither.
 */
import { api, redirectOf } from './page-harness'
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '@/lib/api/types'

function browserForm(): FormData {
  const data = new FormData()
  data.set('browserRowId', 'row1')
  data.set('browserId', 'chrome')
  data.set('browserVersionId', 'firefox-130')
  return data
}

beforeEach(() => api.reset())

async function noticeAfterEdit(): Promise<string | null> {
  const { updateBrowserAction } = await import('@/app/app/tester/profile/actions')
  const url = new URL(await redirectOf(() => updateBrowserAction(browserForm())), 'http://x')
  return url.searchParams.get('notice')
}

test('a version of another browser says so', async () => {
  api.write = () => {
    throw new ApiError(400, {
      error: {
        code: 'BAD_REQUEST',
        message: 'That version is not a version of the browser you picked',
      },
    })
  }
  assert.equal(await noticeAfterEdit(), 'browser-version-mismatch')
})

test('a browser and version already listed says so on edit', async () => {
  api.write = () => {
    throw new ApiError(409, {
      error: { code: 'CONFLICT', message: 'That browser and version is already on your profile' },
    })
  }
  assert.equal(await noticeAfterEdit(), 'browser-duplicate')
})

test('any other refusal keeps the general notice', async () => {
  api.write = () => {
    throw new ApiError(400, { error: { code: 'BAD_REQUEST', message: 'Invalid input' } })
  }
  assert.equal(await noticeAfterEdit(), 'invalid')
})

/*
 * Emptying "Years of experience" clears it. The action left the field out of
 * the body when blank, so the old number stayed while the page said the
 * profile was up to date.
 */
test('an emptied years-of-experience box is sent as cleared', async () => {
  const bodies = new Map<string, unknown>()
  api.write = (path, options) => {
    bodies.set(path, options.body)
    return undefined
  }
  const data = new FormData()
  data.set('firstName', 'Tess')
  data.set('phoneDialCode', '+91')
  data.set('phoneNumber', '9876543210')
  data.set('experienceYears', '')
  const { updateBasicInfoAction } = await import('@/app/app/tester/profile/actions')
  await redirectOf(() => updateBasicInfoAction(data))
  const body = bodies.get('testers/me') as Record<string, unknown> | undefined
  assert.ok(body, 'the profile half was sent')
  assert.equal(body.experienceYears, '')
})

/*
 * A profile outlives a role change and the roster still links to it. The
 * Verification panel offered to suspend a customer's account from here.
 */
test('the admin tester page offers no status change for someone no longer a tester', async () => {
  const { viewer, renderPage } = await import('./page-harness')
  viewer.role = 'ADMIN'
  const profile = (role: string) => ({
    id: 'tp1',
    status: 'ACTIVE',
    headline: null,
    bio: null,
    experienceYears: null,
    city: null,
    countryCode: null,
    ratingAverage: null,
    ratingCount: 0,
    bugsReportedCount: 0,
    bugsAcceptedCount: 0,
    projectsCompletedCount: 0,
    verifiedAt: null,
    ndaAcceptedAt: null,
    linkedinUrl: null,
    resumeFile: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    user: {
      id: 'u9',
      email: 'c@example.com',
      firstName: 'Cora',
      lastName: 'Stomer',
      status: 'ACTIVE',
      avatarFileId: null,
      phone: null,
      timezone: null,
      role,
      lastLoginAt: null,
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    devices: [],
    browsers: [],
    skills: [],
    languages: [],
    workHistory: [],
  })
  const { default: Page } = await import('@/app/app/admin/testers/[id]/page')
  const render = async (role: string) => {
    api.reply('testers/tp1', profile(role))
    return renderPage(
      Page({ params: Promise.resolve({ id: 'tp1' }), searchParams: Promise.resolve({}) }),
    )
  }
  try {
    const asTester = await render('TESTER')
    assert.match(asTester, /edit=verification/)
    const asCustomer = await render('CUSTOMER')
    assert.doesNotMatch(asCustomer, /edit=verification/)
    assert.match(asCustomer, /no longer a tester/)
  } finally {
    viewer.role = 'TESTER'
  }
})
