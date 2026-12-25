/**
 * Run with `npx tsx --test tests/build-forms-round8-review.test.tsx`.
 *
 * Two review findings on round 8's build forms:
 * - The customer's "extra bug questions" on/off button saves the build, which the API refuses a customer
 *   once the project is past SUBMITTED (decision 8), so it is offered only while the build may be edited.
 * - A new build starts on "Same as the project" for "testers can see others' bugs" (decision 17). The
 *   New build forms copied the current build's choice instead.
 */
import { api, renderPage, viewer } from './page-harness'
import { test } from 'node:test'
import assert from 'node:assert/strict'

function project(status: string) {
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
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    organisation: { id: 'o1', name: 'Acme', slug: 'acme', status: 'ACTIVE' },
    _count: { bugs: 0, assignments: 0, materials: 0 },
    distinctTesterCount: 0,
    builds: [
      {
        id: 'b1',
        name: 'Build 1',
        isDefault: true,
        createdAt: '2026-12-01T00:00:00Z',
        testersCanSeeOtherBugs: true,
      },
    ],
    activeBuildId: 'b1',
    materials: [],
    assignments: [],
    contacts: [],
    managers: [],
    capabilities: {
      canReadBrief: true,
      canUpdate: true,
      canChangeStatus: true,
      canAssignTesters: true,
      canManageMaterials: true,
      canReportBug: false,
      canInviteTeam: false,
    },
  }
}

/** The current build has its own "yes", which a new build must not copy. */
const build = {
  id: 'b1',
  projectId: 'p1',
  name: 'Build 1',
  isDefault: true,
  status: 'ACTIVE',
  testType: null,
  description: null,
  appUrl: null,
  releaseNotes: null,
  instructions: null,
  specialRequirements: null,
  targetDevices: [],
  targetBrowsers: [],
  targetOperatingSystems: [],
  targetCountries: [],
  targetLanguages: [],
  maxTesters: null,
  testersCanSeeOtherBugs: true,
  startDate: null,
  endDate: null,
  testDocumentFileId: null,
  bugCustomizationEnabled: false,
  testDocument: null,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  _count: { assignments: 0, bugs: 0, materials: 0, features: 0, testCases: 0 },
  capabilities: { canUpdate: true },
}

async function render(
  who: 'customer' | 'admin',
  status: string,
  searchParams: Record<string, string>,
): Promise<string> {
  viewer.role = who === 'customer' ? 'CUSTOMER' : 'ADMIN'
  const { default: Page } = await import(`@/app/app/${who}/projects/[id]/page`)
  api.reset()
  api.reply('projects/p1', project(status))
  api.reply('projects/p1/builds/b1', build)
  return renderPage(
    Page({ params: Promise.resolve({ id: 'p1' }), searchParams: Promise.resolve(searchParams) }),
  )
}

/** The option the select with this id starts on. */
function selectedOption(html: string, id: string): string | undefined {
  const select = html.match(new RegExp(`<select[^>]*id="${id}"[\\s\\S]*?</select>`))?.[0]
  assert.ok(select, `the page has a select with id ${id}`)
  return select.match(/<option[^>]*value="([^"]*)"[^>]*selected/)?.[1]
}

test('customer: the extra-questions button shows while the build may be edited', async () => {
  for (const status of ['DRAFT', 'SUBMITTED']) {
    assert.match(
      await render('customer', status, { section: 'settings' }),
      /Turn the extra questions on/,
    )
  }
})

test('customer: a live project offers no extra-questions button, since the API refuses it', async () => {
  for (const status of ['APPROVED', 'IN_PROGRESS', 'PAUSED']) {
    assert.doesNotMatch(
      await render('customer', status, { section: 'settings' }),
      /Turn the extra questions (on|off)/,
    )
  }
})

for (const who of ['customer', 'admin'] as const) {
  test(`${who}: a new build starts on "Same as the project" for others' bugs`, async () => {
    const html = await render(who, 'IN_PROGRESS', { edit: 'new-build' })
    assert.equal(selectedOption(html, 'new-build-testersCanSeeOtherBugs'), 'inherit')
  })
}
