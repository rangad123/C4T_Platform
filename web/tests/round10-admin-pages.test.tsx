/**
 * Run with `npx tsx --test tests/round10-admin-pages.test.tsx`.
 *
 * Round 10, admin pages: refusals that emptied forms, forms the API always
 * refuses, and failed reads shown as "nothing here".
 */
import { api, redirectOf, renderPage, viewer } from './page-harness'
import { ApiError } from '@/lib/api/types'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const none = { searchParams: Promise.resolve({}) }

const refuse = (status: number, message: string, details?: unknown) => () => {
  throw new ApiError(status, { error: { code: 'X', message, details } } as never)
}

function asSubAdmin(...permissions: string[]) {
  viewer.role = 'SUB_ADMIN'
  viewer.permissions = permissions
}

beforeEach(() => {
  api.reset()
  viewer.role = 'ADMIN'
  viewer.permissions = []
})

// ── New account ─────────────────────────────────────────────────────────────

function accountForm(role = 'SUB_ADMIN') {
  const form = new FormData()
  form.set('email', 'new@example.com')
  form.set('password', 'Long-enough-password-1')
  form.set('role', role)
  form.set('firstName', 'Nia')
  return form
}

test('new account: a refusal returns the API reason instead of emptying the form', async () => {
  const { createAccount } = await import('@/app/app/admin/users/new/actions')

  api.write = refuse(
    403,
    'You are limited to your assigned projects, so any sub-admin you set up must keep project.scope_to_assigned',
  )
  assert.match(String(await createAccount(accountForm())), /must keep project.scope_to_assigned/)

  api.write = refuse(422, 'Validation failed', [
    { field: 'password', message: 'Include a symbol', code: 'custom' },
  ])
  assert.match(String(await createAccount(accountForm('TESTER'))), /password: Include a symbol/)

  // A 400 used to reach the crash screen.
  api.write = refuse(400, 'Unknown permission code(s): old.code')
  assert.match(String(await createAccount(accountForm())), /Unknown permission code/)

  api.write = refuse(409, 'An account with this email already exists')
  assert.equal(await createAccount(accountForm()), 'An account with this email already exists.')
})

test('new account: a sub-admin is not offered the administrator role', async () => {
  const { default: Page } = await import('@/app/app/admin/users/new/page')
  asSubAdmin('user.write', 'subadmin.manage')
  api.reply('users/permissions/catalogue', [])
  // Props are passed for the old page, which read `searchParams`.
  const html = await renderPage(Reflect.apply(Page, null, [none]))
  assert.doesNotMatch(html, /<option value="ADMIN"/)
  assert.match(html, /<option value="SUB_ADMIN"/)
})

// ── Account detail ──────────────────────────────────────────────────────────

function account(role: string) {
  return {
    id: 'u2',
    email: 'a@example.com',
    role,
    status: 'ACTIVE',
    firstName: 'Ada',
    lastName: 'Min',
    phone: null,
    countryCode: null,
    timezone: null,
    avatarFileId: null,
    emailVerifiedAt: '2026-12-01T00:00:00Z',
    lastLoginAt: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    permissions: [],
    orgMemberships: [],
    testerProfile: null,
    _count: { bugsReported: 0, assignments: 0, projectsCreated: 0 },
  }
}

const detail = (section?: string) => ({
  params: Promise.resolve({ id: 'u2' }),
  searchParams: Promise.resolve(section ? { section } : {}),
})

test('account detail: a sub-admin is offered no change to an administrator account', async () => {
  const { default: Page } = await import('@/app/app/admin/users/[id]/page')
  asSubAdmin('user.read', 'user.write')
  api.reply('users/u2', account('ADMIN'))
  const html = await renderPage(Page(detail()))
  assert.doesNotMatch(html, /edit=role/)
  assert.doesNotMatch(html, /edit=status/)
  assert.doesNotMatch(html, /edit=identity/)
  assert.doesNotMatch(html, /section=danger/)
  assert.match(text(html), /Only an administrator can change an administrator account/)
})

test('account detail: without subadmin.manage a sub-admin account offers identity only', async () => {
  const { default: Page } = await import('@/app/app/admin/users/[id]/page')
  asSubAdmin('user.read', 'user.write')
  api.reply('users/u2', account('SUB_ADMIN'))
  const html = await renderPage(Page(detail()))
  assert.match(html, /edit=identity/)
  assert.doesNotMatch(html, /edit=role/)
  assert.doesNotMatch(html, /edit=status/)
  assert.doesNotMatch(html, /section=danger/)
  assert.match(text(html), /needs the subadmin.manage permission/)
})

test('account detail: an administrator still gets every control', async () => {
  const { default: Page } = await import('@/app/app/admin/users/[id]/page')
  api.reply('users/u2', account('SUB_ADMIN'))
  api.reply('users/permissions/catalogue', [])
  api.reply('users/u2/permissions', [])
  const html = await renderPage(Page(detail()))
  for (const href of ['edit=role', 'edit=status', 'edit=identity', 'section=danger'])
    assert.match(html, new RegExp(href))
})

// ── Manager detail ──────────────────────────────────────────────────────────

const manager = { ...account('SUB_ADMIN'), id: 'm1' }
const managerPage = { params: Promise.resolve({ id: 'm1' }), searchParams: Promise.resolve({}) }

test('manager detail: a failed project read is not "No projects yet"', async () => {
  const { default: Page } = await import('@/app/app/admin/managers/[id]/page')
  api.reply('users/m1', manager)
  api.reply('managers/m1/assignable-projects', [])
  const page = text(await renderPage(Page(managerPage)))
  assert.match(page, /Projects could not be loaded/)
  assert.doesNotMatch(page, /No projects yet/)
})

test('manager detail: assign and unassign need manager.write', async () => {
  const { default: Page } = await import('@/app/app/admin/managers/[id]/page')
  asSubAdmin('manager.read')
  api.reply('users/m1', manager)
  api.reply('managers/m1/projects', [
    {
      project: {
        id: 'p1',
        reference: 'PRJ-1',
        title: 'Checkout',
        status: 'IN_PROGRESS',
        priority: 'MEDIUM',
        organisation: null,
        _count: { bugs: 0, assignments: 0 },
      },
    },
  ])
  api.reply('managers/m1/assignable-projects', [
    { id: 'p2', reference: 'PRJ-2', title: 'Search', status: 'APPROVED' },
  ])
  const page = text(await renderPage(Page(managerPage)))
  assert.match(page, /Checkout/)
  assert.doesNotMatch(page, /Unassign/)
  assert.doesNotMatch(page, /Assign a project/)

  viewer.permissions = ['manager.read', 'manager.write']
  const writer = text(await renderPage(Page(managerPage)))
  assert.match(writer, /Unassign/)
  assert.match(writer, /Assign a project/)
})

test('manager detail: every assignable project the API sent is offered, not the first 50', async () => {
  const { default: Page } = await import('@/app/app/admin/managers/[id]/page')
  api.reply('users/m1', manager)
  api.reply('managers/m1/projects', [])
  api.reply(
    'managers/m1/assignable-projects',
    Array.from({ length: 80 }, (_, i) => ({
      id: `p${i}`,
      reference: `PRJ-${i}`,
      title: `Project ${i}`,
      status: 'APPROVED',
    })),
  )
  const html = await renderPage(Page(managerPage))
  assert.match(html, /PRJ-79/)
  assert.doesNotMatch(text(html), /Use the Projects page/)
})

// ── Leads ───────────────────────────────────────────────────────────────────

test('lead notes: the textarea holds the API limit of 4,000 characters', async () => {
  const { default: Page } = await import('@/app/app/admin/leads/[id]/page')
  api.reply('leads/l1', {
    id: 'l1',
    firstName: 'Lee',
    lastName: 'D',
    email: 'lee@example.com',
    phone: null,
    company: 'Acme',
    teamSize: null,
    message: null,
    heardAbout: null,
    marketingConsent: false,
    status: 'NEW',
    notes: null,
    sourcePath: null,
    convertedOrgId: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    convertedOrg: null,
  })
  const html = await renderPage(
    Page({
      params: Promise.resolve({ id: 'l1' }),
      searchParams: Promise.resolve({ edit: 'notes' }),
    }),
  )
  assert.match(
    html,
    /<textarea[^>]*name="notes"[^>]*maxLength="4000"|<textarea[^>]*maxLength="4000"[^>]*name="notes"/,
  )
})

// ── Organisations ───────────────────────────────────────────────────────────

test('new organisation: a refusal returns the API reason instead of emptying the form', async () => {
  const { createOrganisationAction } = await import('@/lib/admin/organisation-actions')
  const form = new FormData()
  form.set('name', 'Acme')
  form.set('contactEmail', 'ops@acme.test')
  form.set('ownerUserId', 'ckxtester0000000000000000')

  api.write = refuse(400, 'A tester account cannot own a customer organisation')
  assert.match(String(await createOrganisationAction(form)), /tester account cannot own/)

  api.write = refuse(422, 'Validation failed', [
    { field: 'website', message: 'Invalid url', code: 'invalid_string' },
  ])
  assert.match(String(await createOrganisationAction(form)), /website: Invalid url/)
})

function organisation() {
  return {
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
    onboardedAt: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    logoFileId: null,
    notes: null,
    members: [],
    _count: { projects: 0, transactions: 0 },
  }
}

test('organisation: member, notes and archive actions return to their own tab', async () => {
  const actions = await import('@/app/app/admin/organisations/[id]/actions')
  const form = new FormData()
  form.set('id', 'o1')
  form.set('userId', 'u9')
  form.set('orgRole', 'MEMBER')
  form.set('notes', 'Called them')
  form.set('confirm', 'nope')

  assert.match(await redirectOf(() => actions.addOrganisationMember(form)), /section=members/)
  assert.match(await redirectOf(() => actions.saveMemberRole(form)), /section=members/)
  assert.match(await redirectOf(() => actions.removeOrganisationMember(form)), /section=members/)
  assert.match(await redirectOf(() => actions.saveOrganisationNotes(form)), /section=notes/)
  // A refused archive is returned, so the form it was typed into stays open and says why.
  assert.match((await actions.archiveOrganisation(form)) ?? '', /Nothing was archived/)
})

test('organisation: the member picker offers customers even when testers fill the first 100 accounts', async () => {
  const { default: Page } = await import('@/app/app/admin/organisations/[id]/page')
  api.reply('organisations/o1', organisation())
  const testers = Array.from({ length: 100 }, (_, i) => ({
    id: `t${i}`,
    email: `a${String(i).padStart(3, '0')}@testers.test`,
    firstName: null,
    lastName: null,
    role: 'TESTER',
  }))
  const customer = {
    id: 'c1',
    email: 'zed@acme.test',
    firstName: 'Zed',
    lastName: null,
    role: 'CUSTOMER',
  }
  api.reply('users', (request: string) => {
    const role = new URL(request, 'http://api.test/').searchParams.get('role')
    if (role === 'CUSTOMER') return [customer]
    if (role === 'USER') return []
    return testers // what a read of every role returns: the first 100 by email
  })
  const page = text(
    await renderPage(
      Page({
        params: Promise.resolve({ id: 'o1' }),
        searchParams: Promise.resolve({ section: 'members' }),
      }),
    ),
  )
  assert.match(page, /zed@acme\.test/)
})

// ── Catalog ─────────────────────────────────────────────────────────────────

test('catalog: without catalog.write the add forms are not offered', async () => {
  const { default: Page } = await import('@/app/app/admin/catalog/page')
  asSubAdmin('tester.read')
  api.reply('catalog', {
    professions: [],
    industries: [],
    heardAboutSources: [],
    brands: [{ id: 'b1', name: 'Pixel', isActive: true }],
    deviceModels: [],
    operatingSystems: [],
    browsers: [],
    networks: [],
    skillCategories: [],
  })
  const page = text(await renderPage(Page(none)))
  assert.match(page, /Changing them needs the catalog.write permission/)
  assert.doesNotMatch(page, /Add model|Add brand/)

  viewer.permissions = ['tester.read', 'catalog.write']
  assert.match(text(await renderPage(Page(none))), /Add model.*Add brand/)
})

// ── "New" buttons and announcements ────────────────────────────────────────

test('lists: a "New" button is shown only with the permission its page needs', async () => {
  asSubAdmin('user.read', 'organisation.read', 'lead.read', 'blog.read', 'project.read')
  const pages: [string, RegExp][] = [
    ['@/app/app/admin/users/page', /users\/new/],
    ['@/app/app/admin/organisations/page', /organisations\/new/],
    ['@/app/app/admin/leads/page', /leads\/new/],
    ['@/app/app/admin/blog/page', /blog\/new|blog\/categories/],
    ['@/app/app/admin/projects/page', /projects\/new/],
  ]
  for (const [path, link] of pages) {
    const { default: Page } = await import(path)
    viewer.permissions = [
      'user.read',
      'organisation.read',
      'lead.read',
      'blog.read',
      'project.read',
    ]
    assert.doesNotMatch(await renderPage(Page(none)), link, path)
    // The same page with every write permission does show it.
    viewer.permissions.push(
      'user.write',
      'organisation.write',
      'lead.write',
      'blog.write',
      'blog.manage_categories',
      'project.write',
    )
    assert.match(await renderPage(Page(none)), link, path)
  }
})

test('announcements: without announcement.write there is no compose and no row link', async () => {
  const { default: Page } = await import('@/app/app/admin/communication/announcements/page')
  asSubAdmin('communication.read')
  api.reply('communication/announcements', [
    {
      id: 'a1',
      title: 'Maintenance',
      body: 'Sunday',
      audience: 'ALL',
      project: null,
      author: null,
      publishedAt: '2026-12-01T00:00:00Z',
      expiresAt: null,
    },
  ])
  const html = await renderPage(Page(none))
  assert.match(text(html), /Maintenance/)
  assert.doesNotMatch(html, /announcements\/new/)
  assert.doesNotMatch(html, /announcements\/a1/)

  viewer.permissions = ['communication.read', 'announcement.write']
  const writer = await renderPage(Page(none))
  assert.match(writer, /announcements\/new/)
  assert.match(writer, /announcements\/a1/)
})

// ── Dashboard ──────────────────────────────────────────────────────────────

const stats = {
  projects: { byStatus: {}, newLast30Days: 0 },
  bugs: { byStatus: {}, bySeverity: {}, openCritical: 0, newLast30Days: 0 },
  testers: { byStatus: {} },
  organisations: { byStatus: {} },
  users: { byRole: {} },
  leads: null,
  finance: null,
  payouts: null,
}

test('dashboard: a failed activity read is not "Nothing has happened yet"', async () => {
  const { default: Page } = await import('@/app/app/admin/page')
  api.reply('stats/admin', stats)
  const page = text(await renderPage(Page(none)))
  assert.match(page, /Your activity could not be loaded/)
  assert.doesNotMatch(page, /Nothing has happened yet/)
})

test('dashboard: the summary claims nothing about leads or payouts the viewer cannot see', async () => {
  const { default: Page } = await import('@/app/app/admin/page')
  api.reply('stats/admin', stats)
  api.reply('notifications', [])
  const page = text(await renderPage(Page(none)))
  assert.match(page, /Nothing urgent right now — no critical bugs\./)
  assert.doesNotMatch(page, /nobody owed a payout|no leads waiting/)
})
