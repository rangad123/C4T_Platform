/**
 * Run with `npx tsx --test tests/round12-testing.test.tsx`.
 *
 * Round 12: a closed build offers no new bug or test result but still takes an
 * asked-for re-run; the customer's feature list and bug questions lock with the
 * build details; and the timesheet page says why new days are refused.
 */
import { api, redirectOf, renderPage, viewer } from './page-harness'
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '@/lib/api/types'

const LOCKED = 'This project can no longer be edited. Contact your account manager.'

beforeEach(() => {
  api.reset()
  viewer.role = 'TESTER'
})

function project(status: string, buildStatus: string, capabilities: object) {
  const at = '2026-12-01T00:00:00Z'
  return {
    id: 'p1',
    reference: 'PRJ-1',
    title: 'Checkout',
    summary: null,
    instructions: 'Test it',
    status,
    priority: 'NORMAL',
    platformTargets: [],
    targetCountries: [],
    targetLanguages: [],
    maxTesters: null,
    testersCanSeeOtherBugs: false,
    startDate: null,
    endDate: null,
    progressPercent: 0,
    createdAt: at,
    updatedAt: at,
    organisation: { id: 'o1', name: 'Acme', slug: 'acme', status: 'ACTIVE' },
    _count: { bugs: 0, assignments: 1, materials: 0 },
    distinctTesterCount: 1,
    builds: [{ id: 'b1', name: 'Build 1', isDefault: true, status: buildStatus, createdAt: at }],
    activeBuildId: 'b1',
    materials: [],
    assignments: [],
    myAssignments: [{ buildId: 'b1', status: 'ACTIVE' }],
    contacts: [],
    capabilities,
  }
}

const testCase = (id: string, title: string, awaitingRetest: boolean) => ({
  id,
  title,
  awaitingRetest,
  feature: null,
  description: 'Card payment',
  steps: 'Pay',
  expectedResult: 'Paid',
  createdAt: '2026-12-01T00:00:00Z',
  assignments: [],
  reports: [],
  _count: { reports: 0 },
  scenario: null,
})

async function testerTab(section: string, closed: boolean): Promise<string> {
  const { default: Page } = await import('@/app/app/tester/projects/[id]/page')
  const capabilities = {
    canReadBrief: true,
    canReportBug: !closed,
    canReportRetest: true,
    myAssignmentStatus: 'ACTIVE',
  }
  api.reply('projects/p1', project('IN_PROGRESS', closed ? 'CLOSED' : 'NEW', capabilities))
  api.reply('bugs', [])
  api.reply('test-cases', [
    testCase('tc1', 'Pay with a card', true),
    testCase('tc2', 'Search for an item', false),
  ])
  return renderPage(
    Page({
      params: Promise.resolve({ id: 'p1' }),
      searchParams: Promise.resolve({ section, buildId: 'b1' }),
    }),
  )
}

test('a closed build says so and offers no bug report', async () => {
  const closed = await testerTab('bugs', true)
  assert.match(closed, /This build is closed, so it takes no new bugs or test results/)
  assert.doesNotMatch(closed, /bugs\/new/)
  const open = await testerTab('bugs', false)
  assert.doesNotMatch(open, /This build is closed/)
  assert.match(open, /bugs\/new/)
})

test('a closed build takes only the re-run the team asked for', async () => {
  const closed = await testerTab('testing', true)
  assert.match(closed, /name="testCaseId" value="tc1"/)
  assert.doesNotMatch(closed, /name="testCaseId" value="tc2"/)
  assert.doesNotMatch(closed, /Failed — file a bug/)
  const open = await testerTab('testing', false)
  assert.match(open, /name="testCaseId" value="tc2"/)
  assert.match(open, /Failed — file a bug/)
})

test('the report form opened on a closed build says it is closed', async () => {
  const { default: Page } = await import('@/app/app/tester/bugs/new/page')
  const row = (status: string) => ({
    status: 'ACTIVE',
    build: { id: 'b1', name: 'Build 1', status },
    project: { id: 'p1', reference: 'PRJ-1', title: 'Checkout', status: 'IN_PROGRESS' },
  })
  const open = async (status: string) => {
    api.reply('projects/my-assignments', [row(status)])
    return renderPage(Page({ searchParams: Promise.resolve({ projectId: 'p1', buildId: 'b1' }) }))
  }
  const closed = await open('CLOSED')
  assert.match(closed, /This build is closed/)
  assert.doesNotMatch(closed, /name="stepsToReproduce"/)
  assert.match(await open('NEW'), /name="stepsToReproduce"/)
})

async function customerTab(status: string, section: string, notice?: object): Promise<string> {
  viewer.role = 'CUSTOMER'
  const { default: Page } = await import('@/app/app/customer/projects/[id]/page')
  const capabilities = { canReadBrief: true, canUpdate: true, canManageMaterials: true }
  api.reply('projects/p1', project(status, 'NEW', capabilities))
  api.reply('projects/p1/features', [{ id: 'f1', name: 'Checkout flow', _count: { bugs: 2 } }])
  api.reply('projects/p1/custom-fields', [
    {
      id: 'c1',
      name: 'Order number',
      type: 'TEXT',
      options: [],
      isRequired: false,
      _count: { values: 3 },
    },
  ])
  return renderPage(
    Page({
      params: Promise.resolve({ id: 'p1' }),
      searchParams: Promise.resolve({ section, ...notice }),
    }),
  )
}

test('features and bug questions can be changed before approval and only read after', async () => {
  for (const [section, row, control] of [
    ['features', /Checkout flow/, /name="featureId"|Add feature/],
    ['settings', /Order number/, /name="fieldId"|Add a field/],
  ] as const) {
    const before = await customerTab('SUBMITTED', section)
    assert.match(before, control)
    assert.ok(!before.includes(LOCKED))
    const after = await customerTab('APPROVED', section)
    assert.match(after, row)
    assert.doesNotMatch(after, control)
    assert.ok(after.includes(LOCKED))
  }
  assert.match(await customerTab('APPROVED', 'materials'), /Attach material/)
})

test('a refused change shows the API sentence', async () => {
  const actions = await import('@/app/app/customer/projects/[id]/actions')
  api.write = () => {
    throw new ApiError(403, { error: { code: 'FORBIDDEN', message: LOCKED } })
  }
  const form = new FormData()
  for (const [k, v] of Object.entries({
    id: 'p1',
    buildId: 'b1',
    name: 'Search',
    type: 'TEXT',
    featureId: 'f1',
    fieldId: 'c1',
  }))
    form.set(k, v)
  for (const action of [
    actions.addFeature,
    actions.removeFeature,
    actions.addBugCustomField,
    actions.removeBugCustomField,
    actions.setBugCustomization,
  ]) {
    const url = new URL(await redirectOf(() => action(form)), 'http://localhost')
    assert.equal(url.searchParams.get('detail'), LOCKED)
    const page = await customerTab('DRAFT', 'settings', Object.fromEntries(url.searchParams))
    assert.ok(page.includes(LOCKED), url.search)
  }
})

test('the timesheet page tells a tester without an active profile what they can still do', async () => {
  const { default: Page } = await import('@/app/app/tester/timesheets/page')
  const open = (status: string) => {
    api.reply('projects/my-assignments', [
      {
        status: 'ACTIVE',
        build: { id: 'b1', name: 'Build 1' },
        project: { id: 'p1', title: 'Checkout' },
      },
    ])
    api.reply('timesheets', [])
    api.reply('testers/me', { status })
    return renderPage(Page({ searchParams: Promise.resolve({}) }))
  }
  assert.match(await open('PENDING'), /you can only correct days you already logged/)
  assert.doesNotMatch(await open('ACTIVE'), /you can only correct days/)
})
