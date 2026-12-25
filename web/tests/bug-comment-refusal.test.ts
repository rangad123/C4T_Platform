/**
 * Run with `npx tsx --test tests/bug-comment-refusal.test.ts`.
 *
 * A refused comment redirected to `?error=comment:<reason>` with no section,
 * which opens a bug on its Report tab. The comment form and its message live
 * on the Comments tab, so the reader saw neither: the comment was gone and
 * nothing said why. All three portals had it, and admin attachment removal
 * the same way on the Attachments tab.
 */
import { api, redirectOf } from './page-harness'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '@/lib/api/types'

async function actions() {
  return [
    ['admin', (await import('@/app/app/admin/bugs/[id]/actions')).addBugComment],
    ['customer', (await import('@/app/app/customer/bugs/[id]/actions')).addBugComment],
    ['tester', (await import('@/app/app/tester/bugs/[id]/actions')).addBugComment],
  ] as const
}

function form(body: string): FormData {
  const data = new FormData()
  data.set('id', 'bug1')
  data.set('body', body)
  return data
}

test('a refused comment lands on the Comments tab with its reason', async () => {
  api.write = () => {
    throw new ApiError(403, { error: { code: 'FORBIDDEN', message: 'Not allowed' } })
  }
  for (const [who, addBugComment] of await actions()) {
    const sp = new URL(await redirectOf(() => addBugComment(form('Seen on iOS too'))), 'http://x')
      .searchParams
    assert.equal(sp.get('section'), 'comments', who)
    assert.equal(sp.get('error'), 'comment:forbidden', who)
  }
})

test('a posted comment returns to the Comments tab, without an earlier error', async () => {
  api.write = () => undefined
  for (const [who, addBugComment] of await actions()) {
    const sp = new URL(await redirectOf(() => addBugComment(form('Seen on iOS too'))), 'http://x')
      .searchParams
    assert.equal(sp.get('section'), 'comments', who)
    assert.equal(sp.get('error'), null, who)
  }
})

test('a refused attachment removal lands on the Attachments tab with its reason', async () => {
  api.write = () => {
    throw new ApiError(404, { error: { code: 'NOT_FOUND', message: 'Attachment not found' } })
  }
  const { removeBugAttachment } = await import('@/app/app/admin/bugs/[id]/actions')
  const data = new FormData()
  data.set('id', 'bug1')
  data.set('attachmentId', 'a1')
  const sp = new URL(await redirectOf(() => removeBugAttachment(data)), 'http://x').searchParams
  assert.equal(sp.get('section'), 'attachments')
  assert.equal(sp.get('error'), 'attachment:missing')
})
