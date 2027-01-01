/**
 * Run with `npx tsx --test tests/customer-project-page.test.tsx`.
 *
 * A customer may change the brief and the priority only while the project is
 * a draft or submitted: past that, `updateProject` answers 403 "This project
 * can no longer be edited". The page offered both forms at every status, and
 * offered a Progress field the API drops for customers, so a changed figure
 * came back "saved" and unchanged.
 */
import { api, redirectOf, renderPage, viewer } from './page-harness'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '@/lib/api/types'

function project(status: string, organisationStatus = 'ACTIVE') {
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
    organisation: { id: 'o1', name: 'Acme', slug: 'acme', status: organisationStatus },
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

async function tab(status: string, section: string, edit?: string): Promise<string> {
  viewer.role = 'CUSTOMER'
  const { default: Page } = await import('@/app/app/customer/projects/[id]/page')
  api.reset()
  api.reply('projects/p1', project(status))
  return renderPage(
    Page({
      params: Promise.resolve({ id: 'p1' }),
      searchParams: Promise.resolve({ section, ...(edit ? { edit } : {}) }),
    }),
  )
}

test('a draft offers the brief and priority forms, without a Progress field', async () => {
  const build = await tab('DRAFT', 'build')
  assert.match(build, /Save priority/)
  assert.doesNotMatch(build, /name="progressPercent"/)
  const dashboard = await tab('DRAFT', 'dashboard', 'brief')
  assert.match(dashboard, /edit=brief/)
  assert.match(dashboard, /Edit the brief/)
})

test('a suspended organisation is told why a draft cannot be submitted, and may still drop it', async () => {
  const { default: Page } = await import('@/app/app/customer/projects/[id]/page')
  const draft = (organisationStatus: string) => {
    api.reset()
    api.reply('projects/p1', project('DRAFT', organisationStatus))
    return renderPage(
      Page({
        params: Promise.resolve({ id: 'p1' }),
        searchParams: Promise.resolve({ section: 'build' }),
      }),
    )
  }
  const suspended = await draft('SUSPENDED')
  assert.match(suspended, /Your organisation is suspended/)
  assert.doesNotMatch(suspended, /Change status/)
  assert.match(suspended, /Cancel this project/)
  assert.match(await draft('ACTIVE'), /Change status/)
})

test('a project in progress offers neither, since the API refuses both', async () => {
  assert.doesNotMatch(await tab('IN_PROGRESS', 'build'), /Save priority/)
  const dashboard = await tab('IN_PROGRESS', 'dashboard', 'brief')
  assert.doesNotMatch(dashboard, /edit=brief/)
  assert.doesNotMatch(dashboard, /Edit the brief/)
})

test('a refused brief save shows the API sentence, not "try again"', async () => {
  const { updateProjectBrief } = await import('@/app/app/customer/projects/[id]/actions')
  api.write = () => {
    throw new ApiError(400, {
      error: { code: 'BAD_REQUEST', message: 'End date must be on or after the start date' },
    })
  }
  const form = new FormData()
  form.set('id', 'p1')
  form.set('title', 'Checkout')
  const url = new URL(await redirectOf(() => updateProjectBrief(form)), 'http://localhost')
  assert.equal(url.searchParams.get('notice'), 'brief-save-failed')
  const detail = url.searchParams.get('detail')
  assert.equal(detail, 'End date must be on or after the start date')

  viewer.role = 'CUSTOMER'
  const { default: Page } = await import('@/app/app/customer/projects/[id]/page')
  api.reply('projects/p1', project('DRAFT'))
  const page = await renderPage(
    Page({
      params: Promise.resolve({ id: 'p1' }),
      searchParams: Promise.resolve({ notice: 'brief-save-failed', detail: detail! }),
    }),
  )
  assert.match(page, /End date must be on or after the start date/)
  assert.doesNotMatch(page, /The brief could not be saved/)
})

test('Settings: an unreadable build shows no on/off state and offers no toggle', async () => {
  const page = await tab('DRAFT', 'settings')
  // The settings panel itself is there; only the toggle is held back.
  assert.match(page, /Turning this off hides the extra questions/)
  assert.doesNotMatch(page, /Turn the extra questions (on|off)/)
  assert.doesNotMatch(page, />Off</)
  assert.doesNotMatch(page, /Fields configured.{0,400}>0</s)
})
