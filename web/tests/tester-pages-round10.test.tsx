/**
 * Run with `npx tsx --test tests/tester-pages-round10.test.tsx`.
 *
 * Round 10, tester pages: refusals that lost what was typed or said the wrong
 * thing, failed reads shown as empty, and lists that stopped at 50.
 */
import { api, redirectOf, renderPage, viewer } from './page-harness'
import { beforeEach, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '@/lib/api/types'

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/\s+/g, ' ')

beforeEach(() => {
  api.reset()
  viewer.role = 'TESTER'
})

function refuse(status: number, message: string, details?: unknown) {
  return () => {
    throw new ApiError(status, { error: { code: 'X', message, details } })
  }
}

/** What an action did: the sentence it returned, or where it redirected. */
async function outcome(
  run: () => Promise<unknown>,
): Promise<{ returned?: unknown; redirect?: string }> {
  let returned: unknown
  try {
    returned = await run()
  } catch (error) {
    return { redirect: await redirectOf(() => Promise.reject(error)) }
  }
  return { returned }
}

function form(fields: Record<string, string>): FormData {
  const data = new FormData()
  for (const [key, value] of Object.entries(fields)) data.set(key, value)
  return data
}

const REPORT = {
  projectId: 'p1',
  buildId: 'b2',
  title: 'Checkout button dead',
  description: 'Pressing pay does nothing at all.',
  stepsToReproduce: 'Open the cart, press pay',
  expectedResult: 'The payment page opens',
  actualResult: 'Nothing happens',
  severity: 'HIGH',
  videoUrl: 'https://example.com/recording',
}

// ── 1. A 422 says which rule, not "Validation failed" ─────────────────────────

test("a 422 on a bug report shows the field's sentence, not 'Validation failed'", async () => {
  api.write = refuse(422, 'Validation failed', [
    {
      field: 'videoUrl',
      message: 'Use a web address starting with http:// or https://',
      code: 'custom',
    },
  ])
  const { reportBugAction } = await import('@/app/app/tester/bugs/actions')
  assert.deepEqual(await outcome(() => reportBugAction(form(REPORT))), {
    returned: 'Use a web address starting with http:// or https://',
  })
})

// ── 2. A filed bug lands on the build it was filed on ─────────────────────────

test('a filed bug returns to the Bugs tab of the build it was filed on', async () => {
  const { reportBugAction } = await import('@/app/app/tester/bugs/actions')
  const { redirect } = await outcome(() => reportBugAction(form(REPORT)))
  const url = new URL(redirect!, 'http://x')
  assert.equal(url.pathname, '/app/tester/projects/p1')
  assert.equal(url.searchParams.get('section'), 'bugs')
  assert.equal(url.searchParams.get('buildId'), 'b2')
  assert.equal(url.searchParams.get('notice'), 'reported')
})

// ── 3. A failed activity read is not "nothing has happened" ───────────────────

test('dashboard: a failed activity read says so, an empty one says nothing happened', async () => {
  const { default: Page } = await import('@/app/app/tester/page')
  const render = async () => text(await renderPage(Page({ searchParams: Promise.resolve({}) })))

  const failed = await render()
  assert.match(failed, /Your activity could not be loaded/)
  assert.doesNotMatch(failed, /Nothing has happened yet/)

  api.page('notifications', [], 0)
  assert.match(await render(), /Nothing has happened yet/)
})

// ── 4. The Bugs tab pages past 50 ─────────────────────────────────────────────

function project() {
  return {
    id: 'p1',
    reference: 'PRJ-1',
    title: 'Checkout',
    summary: null,
    instructions: 'Test it',
    status: 'IN_PROGRESS',
    priority: 'MEDIUM',
    platformTargets: [],
    targetCountries: [],
    targetLanguages: [],
    maxTesters: null,
    testersCanSeeOtherBugs: false,
    startDate: null,
    endDate: null,
    progressPercent: 0,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    organisation: { id: 'o1', name: 'Acme', slug: 'acme', status: 'ACTIVE' },
    _count: { bugs: 0, assignments: 1, materials: 0 },
    builds: [{ id: 'b1', name: 'Build 1', isDefault: true, createdAt: '2026-12-01T00:00:00Z' }],
    activeBuildId: 'b1',
    materials: [],
    assignments: [
      {
        buildId: 'b1',
        status: 'ACTIVE',
        invitedAt: '2026-12-01T00:00:00Z',
        respondedAt: '2026-12-01T00:00:00Z',
        completedAt: null,
        notes: null,
        tester: { id: 'u1', firstName: 'Tess', lastName: 'Ter' },
      },
    ],
    myAssignments: [{ buildId: 'b1', status: 'ACTIVE' }],
    contacts: [],
    capabilities: {
      canReadBrief: true,
      canUpdate: false,
      canChangeStatus: false,
      canAssignTesters: false,
      canManageMaterials: false,
      canReportBug: true,
      myAssignmentStatus: 'ACTIVE',
    },
  }
}

function bug(n: number) {
  return {
    id: `bug${n}`,
    reference: `BUG-${n}`,
    title: `Bug number ${n}`,
    severity: 'LOW',
    status: 'NEW',
    type: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    feature: null,
    reportedBy: { id: 'u1', firstName: 'Tess', lastName: 'Ter' },
    project: { id: 'p1', reference: 'PRJ-1', title: 'Checkout' },
    _count: { attachments: 0, comments: 0 },
  }
}

test('the Bugs tab offers the reports past the first 50', async () => {
  const { default: Page } = await import('@/app/app/tester/projects/[id]/page')
  api.reply('projects/p1', project())
  api.page(
    'bugs',
    Array.from({ length: 50 }, (_, i) => bug(i + 1)),
    60,
    1,
    50,
  )
  const html = await renderPage(
    Page({
      params: Promise.resolve({ id: 'p1' }),
      searchParams: Promise.resolve({ section: 'bugs', buildId: 'b1' }),
    }),
  )
  assert.match(text(html), /1–50 of 60/)
  assert.match(html, /bugPage=2/)
})

// ── 5. Bug edit and status refusals keep the input and say why ────────────────

test('an edit refused because the report was triaged returns the reason to the open dialog', async () => {
  api.write = refuse(
    403,
    'This report has already been triaged and can no longer be edited. Add a comment instead.',
  )
  const { updateBugAction } = await import('@/app/app/tester/bugs/[id]/actions')
  const data = form({ id: 'bug1', ...REPORT })
  assert.deepEqual(await outcome(() => updateBugAction(data)), {
    returned:
      'This report has already been triaged and can no longer be edited. Add a comment instead.',
  })
})

test('an edit the API rejects on one field names that field', async () => {
  api.write = refuse(422, 'Validation failed', [
    { field: 'title', message: 'String must contain at least 5 character(s)', code: 'too_small' },
  ])
  const { updateBugAction } = await import('@/app/app/tester/bugs/[id]/actions')
  assert.deepEqual(await outcome(() => updateBugAction(form({ id: 'bug1', ...REPORT }))), {
    returned: 'That was not accepted. Check the Title field.',
  })
})

test('a refused status move returns its reason instead of redirecting', async () => {
  api.write = refuse(409, 'This bug was moved to Reopened by someone else.')
  const { moveBugStatus } = await import('@/app/app/tester/bugs/[id]/actions')
  assert.deepEqual(
    await outcome(() => moveBugStatus(form({ id: 'bug1', status: 'VERIFIED', note: 'Works now' }))),
    { returned: 'This bug was moved to Reopened by someone else.' },
  )
})

// ── 6. Communication refusals say what happened and keep the message ──────────

test('a reply to a conversation closed meanwhile says it is closed and keeps the reply', async () => {
  api.write = refuse(403, 'This conversation is closed')
  const { postMessageAction } = await import('@/app/app/tester/communication/actions')
  assert.deepEqual(
    await outcome(() => postMessageAction(form({ threadId: 't1', body: 'A long reply' }))),
    { returned: 'This conversation is closed' },
  )
})

test('a refused new conversation says why, not "you are not part of that conversation"', async () => {
  api.write = refuse(403, 'You can only message people you work with on a project')
  const { startThreadAction } = await import('@/app/app/tester/communication/actions')
  const data = form({ projectId: 'p1', message: 'Is the staging site down?' })
  data.append('participantIds', 'u9')
  assert.deepEqual(await outcome(() => startThreadAction(data)), {
    returned: 'You can only message people you work with on a project',
  })
})

test('communication: a failed contacts read is not "nobody assigned to talk to"', async () => {
  const { default: Page } = await import('@/app/app/tester/communication/page')
  api.page('communication/threads', [], 0)
  api.page('communication/announcements', [], 0)
  api.page('notifications', [], 0)
  api.page('projects', [{ id: 'p1', reference: 'PRJ-1', title: 'Checkout' }], 1)
  const render = async () =>
    text(await renderPage(Page({ searchParams: Promise.resolve({ projectId: 'p1' }) })))

  const failed = await render()
  assert.match(failed, /could not be loaded/)
  assert.doesNotMatch(failed, /nobody assigned to talk to/)

  api.reply('projects/p1', { contacts: [] })
  assert.match(await render(), /nobody assigned to talk to/)
})

// ── 7. Timesheets: today is India's day ───────────────────────────────────────

test("timesheets: at 01:30 in India the picker offers India's today", async () => {
  const { default: Page } = await import('@/app/app/tester/timesheets/page')
  api.reply('projects/my-assignments', [
    {
      status: 'ACTIVE',
      build: { id: 'b1', name: 'Build 1' },
      project: { id: 'p1', title: 'Checkout' },
    },
  ])
  api.page('timesheets', [], 0)
  // 20:00 UTC on 24 Dec is 01:30 on 25 Dec in India.
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-24T20:00:00Z') })
  try {
    const html = await renderPage(Page({ searchParams: Promise.resolve({}) }))
    assert.match(html, /max="2026-12-25"/)
    assert.match(html, /value="2026-12-25"/)
  } finally {
    mock.timers.reset()
  }
})

// ── 8. New bug: a failed read of the client's questions is said ───────────────

test("new bug: a failed read of the client's extra questions is said, not hidden", async () => {
  const { default: Page } = await import('@/app/app/tester/bugs/new/page')
  api.reply('projects/my-assignments', [
    {
      status: 'ACTIVE',
      build: { id: 'b1', name: 'Build 1' },
      project: { id: 'p1', reference: 'PRJ-1', title: 'Checkout', status: 'IN_PROGRESS' },
    },
  ])
  api.reply('projects/p1/features', [])
  const render = async () =>
    text(
      await renderPage(Page({ searchParams: Promise.resolve({ projectId: 'p1', buildId: 'b1' }) })),
    )

  assert.match(await render(), /extra questions for this build could not be loaded/)

  api.reply('projects/p1/custom-fields', [])
  assert.doesNotMatch(await render(), /could not be loaded/)
})

// ── 9. Ratings: a failed read is not a crash ──────────────────────────────────

test('ratings: a failed read is said on the page instead of the crash screen', async () => {
  const { default: Page } = await import('@/app/app/tester/ratings/page')
  const failed = text(await renderPage(Page()))
  assert.match(failed, /Your ratings could not be loaded/)
  assert.doesNotMatch(failed, /No ratings yet/)

  api.page('ratings/mine', [], 0)
  assert.match(text(await renderPage(Page())), /No ratings yet/)
})

// ── 10. Profile: a generic refusal carries the API's sentence ────────────────

test("profile: a refused role says the API's reason, not 'something was not valid'", async () => {
  api.write = refuse(422, 'Validation failed', [
    { field: 'endDate', message: 'End date cannot be before the start date', code: 'custom' },
  ])
  const { addWorkHistoryAction } = await import('@/app/app/tester/profile/actions')
  const data = form({
    company: 'Acme',
    jobTitle: 'QA',
    startDate: '2024-05-01',
    endDate: '2023-01-01',
  })
  const url = new URL(await redirectOf(() => addWorkHistoryAction(data)), 'http://x')
  assert.equal(url.searchParams.get('notice'), 'invalid')
  assert.equal(url.searchParams.get('detail'), 'End date cannot be before the start date')
  assert.equal(url.searchParams.get('section'), 'work')
})
