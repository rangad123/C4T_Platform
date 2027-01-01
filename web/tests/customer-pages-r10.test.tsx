/**
 * Run with `npx tsx --test tests/customer-pages-r10.test.tsx`.
 *
 * Round 10, customer pages lane: gates that disagreed with the API, refusals
 * that threw away what was typed, failed reads shown as empty, and dashboard
 * counts whose link led to a different list.
 */
import { api, redirectOf, renderPage, viewer } from './page-harness'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '@/lib/api/types'

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

function form(values: Record<string, string>): FormData {
  const data = new FormData()
  for (const [k, v] of Object.entries(values)) data.set(k, v)
  return data
}

const refuse = (status: number, message: string, details?: unknown) => () => {
  throw new ApiError(status, { error: { code: 'X', message, details } })
}

beforeEach(() => {
  api.reset()
  viewer.role = 'CUSTOMER'
})

// ─── Project page: Rename ────────────────────────────────────────────────────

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
    builds: [{ id: 'b1', name: 'Build 1', isDefault: true, createdAt: '2026-12-01T00:00:00Z' }],
    activeBuildId: 'b1',
    materials: [],
    assignments: [],
    contacts: [],
    capabilities: {
      canReadBrief: true,
      canUpdate: true,
      canChangeStatus: true,
      canAssignTesters: false,
      canManageMaterials: true,
      canReportBug: false,
      canInviteTeam: false,
    },
  }
}

async function projectPage(status: string, query: Record<string, string> = {}) {
  const { default: Page } = await import('@/app/app/customer/projects/[id]/page')
  api.reply('projects/p1', project(status))
  return renderPage(
    Page({ params: Promise.resolve({ id: 'p1' }), searchParams: Promise.resolve(query) }),
  )
}

test('Rename is offered only while the API lets a customer edit the build', async () => {
  const draft = await projectPage('DRAFT', { section: 'build', edit: 'rename-build' })
  assert.match(draft, /edit=rename-build/)
  assert.match(draft, /Save name/)

  // Live: `updateBuild` answers 403 "This project can no longer be edited".
  const live = await projectPage('IN_PROGRESS', { section: 'build', edit: 'rename-build' })
  assert.doesNotMatch(live, /edit=rename-build/)
  assert.doesNotMatch(live, /Save name/)
  // Adding a new build stays open.
  assert.match(live, /edit=new-build/)
})

test('a refused rename says why, not "try again in a moment"', async () => {
  const { renameBuild } = await import('@/app/app/customer/projects/[id]/actions')
  const sentence = 'This project can no longer be edited. Contact your account manager.'
  api.write = refuse(403, sentence)
  const to = new URL(
    await redirectOf(() => renameBuild(form({ id: 'p1', buildId: 'b1', name: 'RC 2' }))),
    'http://x',
  )
  assert.equal(to.searchParams.get('notice'), 'build-rename-failed')
  assert.equal(to.searchParams.get('detail'), sentence)

  const page = text(
    await projectPage('DRAFT', {
      section: 'build',
      notice: 'build-rename-failed',
      detail: sentence,
    }),
  )
  assert.match(page, /can no longer be edited/)
  assert.doesNotMatch(page, /could not be renamed. Try again/)
})

// ─── Organisation ────────────────────────────────────────────────────────────

const myOrg = {
  id: 'o1',
  name: 'Acme',
  slug: 'acme',
  status: 'ACTIVE',
  website: null,
  industry: null,
  contactEmail: null,
  contactPhone: null,
  addressLine1: null,
  addressLine2: null,
  city: null,
  state: null,
  postalCode: null,
  countryCode: null,
  taxId: null,
  orgRole: 'OWNER',
}

async function organisationPage(section?: string) {
  const { default: Page } = await import('@/app/app/customer/organisation/page')
  api.reply('organisations/mine', [myOrg])
  return text(await renderPage(Page({ searchParams: Promise.resolve(section ? { section } : {}) })))
}

test('organisation: a failed members read is not "Members 0" or "No members yet"', async () => {
  const profile = await organisationPage()
  assert.match(profile, /Members — Owners —/)
  assert.doesNotMatch(profile, /Members 0/)

  const members = await organisationPage('members')
  assert.match(members, /Members could not be loaded/)
  assert.doesNotMatch(members, /No members yet/)

  api.reply('organisations/o1', { members: [], _count: { projects: 2 } })
  assert.match(await organisationPage('members'), /No members yet/)
})

test('organisation: a refused profile save keeps the dialog and names the fields', async () => {
  const { updateOrgProfileAction } = await import('@/app/app/customer/organisation/actions')
  api.write = refuse(422, 'Validation failed', [
    { field: 'website', message: 'Invalid url', code: 'invalid_string' },
    { field: 'contactEmail', message: 'Invalid email', code: 'invalid_string' },
  ])
  const said = await updateOrgProfileAction(form({ id: 'o1', name: 'Acme', website: 'acme' }))
  assert.equal(said, 'Check Website, Contact email: not accepted as entered.')

  api.write = refuse(403, 'Only an owner can change this')
  assert.equal(
    await updateOrgProfileAction(form({ id: 'o1', name: 'Acme' })),
    'Only an owner can make that change.',
  )

  api.write = () => undefined
  assert.match(
    await redirectOf(() => updateOrgProfileAction(form({ id: 'o1', name: 'Acme' }))),
    /notice=profile-saved/,
  )
})

test('bug tracker: a failed connection read is a sentence, not the crash screen', async () => {
  const { default: Page } = await import('@/app/app/customer/organisation/bug-tracker/page')
  api.reply('organisations/mine', [{ id: 'o1', name: 'Acme', orgRole: 'OWNER' }])
  const page = text(await renderPage(Page({ searchParams: Promise.resolve({}) })))
  assert.match(page, /Your Jira connection could not be loaded/)
})

// ─── Communication ───────────────────────────────────────────────────────────

test('a reply refused because the thread closed keeps the text and says so', async () => {
  const { postMessageAction } = await import('@/app/app/customer/communication/actions')
  const reply = form({ threadId: 't1', body: 'Any news on the checkout crash?' })

  api.write = refuse(403, 'This conversation is closed')
  const closed = await postMessageAction(reply)
  assert.match(closed ?? '', /has been closed/)
  assert.doesNotMatch(closed ?? '', /not part of/)

  api.write = refuse(404, 'Conversation not found')
  assert.equal(await postMessageAction(reply), 'You are not part of that conversation.')

  api.write = refuse(500, 'connection reset')
  assert.equal(await postMessageAction(reply), 'That could not be sent. Try again in a moment.')

  api.write = () => undefined
  assert.match(await redirectOf(() => postMessageAction(reply)), /thread=t1&notice=sent/)
})

test('a refused new conversation keeps the message and shows the API sentence', async () => {
  const { startThreadAction } = await import('@/app/app/customer/communication/actions')
  const data = form({ projectId: 'p1', subject: 'Scope', message: 'Can we add Safari?' })
  data.append('participantIds', 'u2')
  api.write = refuse(403, 'You do not have access to that project')
  assert.equal(await startThreadAction(data), 'You do not have access to that project')
})

test('communication: an unreadable project is not "nobody assigned to talk to"', async () => {
  const { default: Page } = await import('@/app/app/customer/communication/page')
  api.reply('communication/threads', [])
  api.reply('communication/announcements', [])
  api.reply('notifications', [])
  api.reply('projects', [{ id: 'p1', reference: 'PRJ-1', title: 'Checkout' }])
  const render = async () =>
    text(await renderPage(Page({ searchParams: Promise.resolve({ projectId: 'p1' }) })))

  const failed = await render()
  assert.match(failed, /That project could not be loaded/)
  assert.doesNotMatch(failed, /nobody assigned/)

  api.reply('projects/p1', { contacts: [] })
  assert.match(await render(), /nobody assigned/)
})

// ─── Dashboard counts and the lists behind them ─────────────────────────────

test('"Open bugs" and "Critical bugs" link to the open bugs they count', async () => {
  const { default: Page } = await import('@/app/app/customer/page')
  api.reply('stats/customer', { projects: { IN_PROGRESS: 1 }, openBugs: 3, openCriticalBugs: 1 })
  api.reply('projects', [])
  const page = await renderPage(Page({ searchParams: Promise.resolve({}) }))
  assert.match(page, /href="\/app\/customer\/bugs\?status=OPEN"/)
  assert.match(page, /href="\/app\/customer\/bugs\?status=OPEN&amp;severity=CRITICAL"/)
})

test('the bug list asks the API for open bugs when filtered to Open', async () => {
  const { default: Page } = await import('@/app/app/customer/bugs/page')
  const asked: string[] = []
  api.reply('bugs', (path: string) => {
    asked.push(path)
    return []
  })
  await renderPage(
    Page({ searchParams: Promise.resolve({ status: 'OPEN', severity: 'CRITICAL' }) }),
  )
  const sent = new URL(asked[0]!, 'http://x').searchParams
  assert.equal(sent.get('open'), 'true')
  assert.equal(sent.get('status'), null)
  assert.equal(sent.get('severity'), 'CRITICAL')
})
