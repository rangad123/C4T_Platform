/**
 * Run with `npx tsx --test tests/round9-pages.test.tsx`.
 *
 * Round 9, pages lane: admin and customer pages that refused or misreported.
 */
import { api, redirectOf, renderPage, viewer } from './page-harness'
import { ApiError } from '@/lib/api/types'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const none = { searchParams: Promise.resolve({}) }

/** The API's list rule: `limit` above 100 is a 422 (`paginationQuery`). */
function listOf(rows: unknown[]) {
  return (request: string) => {
    const limit = Number(new URL(request, 'http://api.test/').searchParams.get('limit') ?? 20)
    if (limit > 100) throw new Error('422 Validation failed')
    return rows
  }
}

beforeEach(() => {
  api.reset()
  viewer.role = 'ADMIN'
})

test('new announcement: the project picker offers projects (it asked for 200, which the API refuses)', async () => {
  const { default: Page } = await import('@/app/app/admin/communication/announcements/new/page')
  api.reply('communication/templates', [])
  api.reply('projects', listOf([{ id: 'p1', reference: 'PRJ-1', title: 'Checkout' }]))
  const page = text(await renderPage(Page(none)))
  assert.match(page, /PRJ-1 — Checkout/)
  assert.doesNotMatch(page, /No projects are available/)
})

test('new announcement: a failed project read is not "no projects are available"', async () => {
  const { default: Page } = await import('@/app/app/admin/communication/announcements/new/page')
  api.reply('communication/templates', [])
  const page = text(await renderPage(Page(none)))
  assert.match(page, /Projects could not be loaded/)
  assert.doesNotMatch(page, /No projects are available/)
})

const refuse = (status: number, message: string, details?: unknown) => () => {
  throw new ApiError(status, { error: { code: 'X', message, details } } as never)
}

test('admin by-date report: dates the wrong way round say so, not "only the platform side"', async () => {
  const { default: Page } = await import('@/app/app/admin/reports/page')
  api.reply('projects', [])
  const page = text(
    await renderPage(
      Page({
        searchParams: Promise.resolve({
          section: 'by-date',
          startDate: '2026-12-24',
          endDate: '2026-12-01',
        }),
      }),
    ),
  )
  assert.match(page, /The start date is after the end date/)
  assert.doesNotMatch(page, /Only the platform side/)
})

test('message templates: a sub-admin without communication.write is not offered changes', async () => {
  const { default: Page } = await import('@/app/app/admin/communication/templates/page')
  viewer.role = 'SUB_ADMIN'
  viewer.permissions = ['communication.read']
  api.reply('communication/templates', [
    {
      id: 't1',
      name: 'Welcome',
      subject: null,
      body: 'Hello',
      createdAt: '2026-12-01',
      createdBy: null,
    },
  ])
  try {
    const page = text(await renderPage(Page(none)))
    assert.match(page, /Welcome/)
    assert.doesNotMatch(page, /Save template/)
    assert.doesNotMatch(page, /Delete/)
    assert.match(page, /needs the communication.write permission/)
  } finally {
    viewer.permissions = []
  }
})

test('message templates: a refused new template returns its reason (403 is not "session no longer valid")', async () => {
  const { createTemplateAction } = await import('@/app/app/admin/communication/templates/actions')
  const form = new FormData()
  form.set('name', 'Welcome')
  form.set('body', 'A long body the writer does not want to retype')
  api.write = refuse(403, 'You do not have access to this resource')
  assert.equal(await createTemplateAction(form), 'You do not have permission to change templates.')
  api.write = refuse(400, 'A template with that name already exists')
  assert.match(String(await createTemplateAction(form)), /already exists/)
})

test('assign testers: a message over the API limit is named, not "try again in a moment"', async () => {
  const { assignSelectedTesters } = await import('@/app/app/admin/projects/[id]/assign/actions')
  let called = false
  api.write = () => {
    called = true
    return { invited: 1, reinvited: 0, skipped: 0 }
  }
  const result = await assignSelectedTesters({
    projectId: 'p1',
    buildId: 'b1',
    testerIds: ['t1'],
    notes: 'x'.repeat(1500),
  })
  assert.equal(result.ok, false)
  assert.match(result.message ?? '', /1,500 characters/)
  assert.equal(called, false)
})

test('catalog: adding an entry returns to its own tab, refused or not', async () => {
  const { addNetworkAction, addSkillAction } = await import('@/app/app/admin/catalog/actions')
  const network = new FormData()
  network.set('name', 'Jio')
  network.set('countryCode', 'IN')
  assert.equal(
    await redirectOf(() => addNetworkAction(network)),
    '/app/admin/catalog?section=networks',
  )
  api.write = refuse(409, 'exists')
  const skill = new FormData()
  skill.set('name', 'Accessibility')
  skill.set('categoryId', 'c1')
  assert.equal(
    await redirectOf(() => addSkillAction(skill)),
    '/app/admin/catalog?section=skills&error=duplicate',
  )
})

test('blog category: a cleared description is sent, not dropped', async () => {
  const { updateCategoryAction } = await import('@/app/app/admin/blog/categories/actions')
  const sent: unknown[] = []
  api.write = (_path, options) => {
    sent.push(options.body)
    return { id: 'c1' }
  }
  const form = new FormData()
  form.set('id', 'c1')
  form.set('name', 'Testing')
  form.set('description', '')
  await redirectOf(() => updateCategoryAction(form))
  assert.deepEqual(sent, [{ name: 'Testing', description: '' }])
})

test('blog: scheduling for a time already past says so, not "needs a category and image"', async () => {
  const { schedulePostAction } = await import('@/app/app/admin/blog/actions')
  api.write = refuse(400, 'The schedule time must be in the future.')
  const form = new FormData()
  form.set('id', 'post1')
  form.set('scheduledAt', '2020-01-01T10:00')
  assert.match(await redirectOf(() => schedulePostAction(form)), /notice=schedule_past/)
  api.write = refuse(400, 'A published post needs a category')
  assert.match(await redirectOf(() => schedulePostAction(form)), /notice=not_ready/)
})

test('notification bell: a failed read is not "you are all caught up"', async () => {
  const { emptyPanelText } = await import('@/components/admin/shell/NotificationBell')
  assert.match(String(emptyPanelText(null, true)), /could not be loaded/)
  assert.match(String(emptyPanelText([{ id: 'n1' }], true)), /could not be loaded/)
  assert.equal(emptyPanelText([], false), 'You are all caught up.')
  assert.equal(emptyPanelText(null, false), 'Loading…')
})
