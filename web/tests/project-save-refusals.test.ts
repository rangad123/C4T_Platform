/**
 * Run with `npx tsx --test tests/project-save-refusals.test.ts`.
 *
 * A refused brief or build save ("End date must be on or after the start
 * date") used to come back as "could not be saved. Try again", which no retry
 * fixes. The API's sentence now travels as `detail` for the page to show.
 */
import { api, redirectOf } from './page-harness'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '@/lib/api/types'

const SENTENCE = 'End date must be on or after the start date'

beforeEach(() => {
  api.reset()
  api.write = () => {
    throw new ApiError(400, { error: { code: 'BAD_REQUEST', message: SENTENCE } })
  }
})

function form(values: Record<string, string>): FormData {
  const data = new FormData()
  for (const [k, v] of Object.entries(values)) data.set(k, v)
  return data
}

const params = async (action: () => Promise<unknown>) =>
  new URL(await redirectOf(action), 'http://localhost').searchParams

test('admin: a refused brief reopens the dialog with the API sentence', async () => {
  const { updateProjectBrief } = await import('@/app/app/admin/projects/[id]/actions')
  const sp = await params(() => updateProjectBrief(form({ id: 'p1', title: 'Checkout' })))
  assert.equal(sp.get('edit'), 'brief')
  assert.equal(sp.get('detail'), SENTENCE)
})

test('admin and customer: a refused build save carries the API sentence', async () => {
  const admin = await import('@/app/app/admin/projects/[id]/actions')
  const customer = await import('@/app/app/customer/projects/[id]/actions')
  for (const updateBuild of [admin.updateBuild, customer.updateBuild]) {
    const sp = await params(() => updateBuild(form({ id: 'p1', buildId: 'b1', status: 'NEW' })))
    assert.equal(sp.get('detail'), SENTENCE)
  }
})

test('a 5xx keeps the page wording: no internals in the URL', async () => {
  api.write = () => {
    throw new ApiError(500, { error: { code: 'INTERNAL', message: 'connection reset' } })
  }
  const { updateBuild } = await import('@/app/app/customer/projects/[id]/actions')
  const sp = await params(() => updateBuild(form({ id: 'p1', buildId: 'b1', status: 'NEW' })))
  assert.equal(sp.get('notice'), 'build-save-failed')
  assert.equal(sp.get('detail'), null)
})
