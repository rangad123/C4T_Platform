/**
 * Run with `npx tsx --test tests/round10-testing.test.tsx`.
 *
 * Round 10, testing lane: the test-case controls, materials, the review queue's links, the build
 * report's results, the timesheet day picker and the Test reports tab's paging.
 */
import { api, redirectOf, renderPage, viewer } from './page-harness'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '@/lib/api/types'

function form(fields: Record<string, string>): FormData {
  const data = new FormData()
  for (const [key, value] of Object.entries(fields)) data.set(key, value)
  return data
}

const refusal = (status: number, message: string) =>
  new ApiError(status, { error: { code: 'REFUSED', message } })

// ─── Test cases on the admin project page ───────────────────────────────────

test('a test case is offered only to testers accepted or active on the build who do not hold it', async () => {
  const { testersToAssign } = await import('@/app/app/admin/projects/[id]/constants')
  const row = (id: string, status: string) => ({ status, tester: { id } })
  const roster = [
    row('invited', 'INVITED'),
    row('accepted', 'ACCEPTED'),
    row('active', 'ACTIVE'),
    row('holds-it', 'ACTIVE'),
    row('declined', 'DECLINED'),
    row('removed', 'REMOVED'),
    row('done', 'COMPLETED'),
  ]
  assert.deepEqual(
    testersToAssign(roster, new Set(['holds-it'])).map((r) => r.tester.id),
    ['accepted', 'active'],
  )
})

test('a refused test-case assignment says why in the API words, on the same page of cases', async () => {
  const { assignTestCase } = await import('@/app/app/admin/projects/[id]/actions')
  api.reset()
  api.write = () => {
    throw refusal(400, 'Every tester must have an accepted or active assignment on this build')
  }
  const url = new URL(
    await redirectOf(() =>
      assignTestCase(
        form({ id: 'p1', testCaseId: 'tc1', testerId: 't1', buildId: 'b2', casePage: '2' }),
      ),
    ),
    'http://localhost',
  )
  assert.equal(url.searchParams.get('notice'), 'test-case-assign-refused')
  assert.equal(
    url.searchParams.get('detail'),
    'Every tester must have an accepted or active assignment on this build',
  )
  assert.equal(url.searchParams.get('buildId'), 'b2')
  assert.equal(url.searchParams.get('casePage'), '2')
})

// ─── Materials ──────────────────────────────────────────────────────────────

test('removing a material stays on the build it was removed from, in both portals', async () => {
  const admin = await import('@/app/app/admin/projects/[id]/actions')
  const customer = await import('@/app/app/customer/projects/[id]/actions')
  api.reset()
  for (const removeMaterial of [admin.removeMaterial, customer.removeMaterial]) {
    const url = new URL(
      await redirectOf(() => removeMaterial(form({ id: 'p1', materialId: 'm1', buildId: 'b2' }))),
      'http://localhost',
    )
    assert.equal(url.searchParams.get('section'), 'materials')
    assert.equal(url.searchParams.get('buildId'), 'b2')
    assert.equal(url.searchParams.get('notice'), 'material-removed')
  }
})

test('attaching a material with neither a link nor a document says so on the admin page', async () => {
  const { addMaterial } = await import('@/app/app/admin/projects/[id]/actions')
  api.reset()
  let writes = 0
  api.write = () => {
    writes += 1
    return undefined
  }
  const url = new URL(
    await redirectOf(() => addMaterial(form({ id: 'p1', title: 'Build 4.2', buildId: 'b2' }))),
    'http://localhost',
  )
  assert.equal(writes, 0)
  assert.equal(url.searchParams.get('notice'), 'material-empty')
  assert.equal(url.searchParams.get('buildId'), 'b2')
})

// ─── The testing review queue ───────────────────────────────────────────────

test('a review row opens its own build of the project, and a decline note is not called required', async () => {
  const { default: Page } = await import('@/app/app/admin/testing/page')
  api.reset()
  viewer.role = 'ADMIN'
  try {
    api.reply('applications', [
      {
        id: 'ap1',
        status: 'PENDING',
        message: null,
        decisionNote: null,
        decidedAt: null,
        createdAt: '2026-12-01T00:00:00Z',
        tester: { id: 't1', firstName: 'Tess', lastName: 'Ter' },
        build: { id: 'b2', name: 'Release 2' },
        project: { id: 'p1', reference: 'PRJ-1', title: 'Checkout' },
      },
    ])
    api.reply('timesheets', [
      {
        id: 'ts1',
        workDate: '2026-12-01T00:00:00Z',
        minutes: 90,
        description: null,
        status: 'PENDING',
        approvedMinutes: null,
        reviewNote: null,
        createdAt: '2026-12-01T00:00:00Z',
        tester: { id: 't1', firstName: 'Tess', lastName: 'Ter' },
        build: { id: 'b2', name: 'Release 2' },
        project: { id: 'p1', reference: 'PRJ-1', title: 'Checkout' },
      },
    ])
    const applications = await renderPage(
      Page({ searchParams: Promise.resolve({ section: 'applications' }) }),
    )
    assert.match(applications, /href="\/app\/admin\/projects\/p1\?section=testers&amp;buildId=b2"/)
    assert.match(applications, /Note \(optional\)/)
    assert.doesNotMatch(applications, /required to decline/)

    const timesheets = await renderPage(
      Page({ searchParams: Promise.resolve({ section: 'timesheets' }) }),
    )
    assert.match(timesheets, /href="\/app\/admin\/projects\/p1\?section=testing&amp;buildId=b2"/)
    assert.match(timesheets, /required to reject/)
  } finally {
    viewer.role = 'TESTER'
  }
})

// ─── The build report ───────────────────────────────────────────────────────

test('the build report lists only approved executions, as its totals count them', async () => {
  const { approvedResults } = await import('@/lib/reports/build-report-data')
  const report = (id: string, reviewStatus: string, result: string) => ({
    id,
    result,
    notes: null,
    devices: null,
    browsers: null,
    createdAt: '2026-12-01T00:00:00Z',
    reviewStatus,
    tester: { id: 't1', firstName: 'Tess', lastName: 'Ter' },
    linkedBug: null,
  })
  const [tc] = approvedResults([
    {
      id: 'tc1',
      feature: null,
      title: 'Pay with a card',
      expectedResult: 'Paid',
      createdAt: '2026-12-01T00:00:00Z',
      assignments: [],
      reports: [
        report('r1', 'APPROVED', 'FAIL'),
        report('r2', 'REJECTED', 'PASS'),
        report('r3', 'PENDING', 'PASS'),
      ],
    },
  ])
  assert.deepEqual(
    tc!.reports.map((r) => r.id),
    ['r1'],
  )
})

// ─── Timesheets ─────────────────────────────────────────────────────────────

test('the day picker goes as far as the API takes: one day past today in UTC', async () => {
  const { default: Page } = await import('@/app/app/tester/timesheets/page')
  api.reset()
  api.reply('projects/my-assignments', [
    {
      status: 'ACTIVE',
      build: { id: 'b1', name: 'Build 1' },
      project: { id: 'p1', title: 'Checkout' },
    },
  ])
  api.reply('timesheets', [])
  const html = await renderPage(Page({ searchParams: Promise.resolve({}) }))
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  assert.match(html, new RegExp(`max="${tomorrow}"`))
})

// ─── Paging the Test reports tab ────────────────────────────────────────────

test('a tester reaches the cases past the first page, and a result lands back on that page', async () => {
  const { default: Page } = await import('@/app/app/tester/projects/[id]/page')
  const { reportTestResult } = await import('@/app/app/tester/projects/[id]/actions')
  api.reset()
  api.reply('projects/p1', {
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
      canManageTestCases: false,
      canReportBug: true,
      myAssignmentStatus: 'ACTIVE',
    },
  })
  const asked: string[] = []
  api.reply('test-cases', (path: string) => {
    asked.push(path)
    return {
      data: [
        {
          id: 'tc51',
          feature: null,
          title: 'The fifty-first case',
          description: 'Card payment',
          steps: 'Pay',
          expectedResult: 'Paid',
          createdAt: '2026-12-01T00:00:00Z',
          assignments: [],
          reports: [],
          _count: { reports: 0 },
          scenario: null,
        },
      ],
      meta: { page: 2, limit: 50, total: 60, totalPages: 2, hasNext: false, hasPrev: true },
    }
  })
  const html = await renderPage(
    Page({
      params: Promise.resolve({ id: 'p1' }),
      searchParams: Promise.resolve({ section: 'testing', buildId: 'b1', casePage: '2' }),
    }),
  )
  assert.equal(new URL(asked[0]!, 'http://api.test/').searchParams.get('page'), '2')
  assert.match(html, /The fifty-first case/)
  assert.match(html, /51–60 of 60/)
  assert.match(html, /name="casePage" value="2"/)

  const back = new URL(
    await redirectOf(() =>
      reportTestResult(
        form({ id: 'p1', testCaseId: 'tc51', buildId: 'b1', result: 'PASS', casePage: '2' }),
      ),
    ),
    'http://localhost',
  )
  assert.equal(back.searchParams.get('casePage'), '2')
  assert.equal(back.searchParams.get('notice'), 'result-saved')
})
