/**
 * Run with `npx tsx --test tests/tester-project-report-gate.test.tsx`.
 *
 * "Failed — file a bug" on a test case leads to the same report form as
 * "Report a bug", so it follows the same gate (`capabilities.canReportBug`,
 * false while the project is paused or closed). It used to show regardless,
 * and led to a form the API would refuse. "Report result" follows it too:
 * `createTestReport` takes the same two checks as `createBug`.
 */
import { api, renderPage } from './page-harness'
import { test } from 'node:test'
import assert from 'node:assert/strict'

function project(canReportBug: boolean) {
  return {
    id: 'p1',
    reference: 'PRJ-1',
    title: 'Checkout',
    summary: null,
    instructions: 'Test it',
    status: canReportBug ? 'IN_PROGRESS' : 'PAUSED',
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
      canReportBug,
      myAssignmentStatus: 'ACTIVE',
    },
  }
}

const testCase = {
  id: 'tc1',
  feature: null,
  title: 'Pay with a card',
  description: 'Card payment',
  steps: 'Pay',
  expectedResult: 'Paid',
  createdAt: '2026-12-01T00:00:00Z',
  assignments: [{ id: 'a1', assignedAt: '2026-12-01T00:00:00Z' }],
  reports: [],
  _count: { reports: 0 },
  scenario: null,
}

async function testingTab(canReportBug: boolean): Promise<string> {
  const { default: Page } = await import('@/app/app/tester/projects/[id]/page')
  api.reset()
  api.reply('projects/p1', project(canReportBug))
  api.reply('test-cases', [testCase])
  return renderPage(
    Page({
      params: Promise.resolve({ id: 'p1' }),
      searchParams: Promise.resolve({ section: 'testing', buildId: 'b1' }),
    }),
  )
}

test('an open project offers "Failed — file a bug" on a test case', async () => {
  const html = await testingTab(true)
  assert.match(html, /Pay with a card/)
  assert.match(html, /Failed — file a bug/)
  assert.match(html, /Report result/)
})

test('a paused project does not: the report it leads to would be refused', async () => {
  const html = await testingTab(false)
  assert.match(html, /Pay with a card/)
  assert.doesNotMatch(html, /Failed — file a bug/)
})

test('a paused project does not offer "Report result" either: the API refuses results there too', async () => {
  const html = await testingTab(false)
  assert.match(html, /Pay with a card/)
  assert.doesNotMatch(html, /Report result/)
  assert.match(html, /You cannot report results on this build right now/)
})
