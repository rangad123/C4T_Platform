/**
 * Run with `npx tsx --test tests/round10-projects.test.ts`.
 *
 * Moving one tester on the admin roster can be refused with a 400 that names the reason
 * ("Asha has not accepted the NDA yet"). It used to come back as "Try again in a moment",
 * which no retry fixes. The API's sentence now travels as `detail`, as a 409's already did.
 */
import { api, redirectOf } from './page-harness'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '@/lib/api/types'

const SENTENCE = 'Asha has not accepted the NDA yet'

beforeEach(() => api.reset())

function form(values: Record<string, string>): FormData {
  const data = new FormData()
  for (const [k, v] of Object.entries(values)) data.set(k, v)
  return data
}

const move = async () => {
  const { updateAssignment } = await import('@/app/app/admin/projects/[id]/actions')
  const href = await redirectOf(() =>
    updateAssignment(form({ id: 'p1', testerId: 't1', buildId: 'b1', status: 'ACTIVE' })),
  )
  return new URL(href, 'http://localhost').searchParams
}

test('a 400 refusal shows the API sentence, not a retry message', async () => {
  api.write = () => {
    throw new ApiError(400, { error: { code: 'BAD_REQUEST', message: SENTENCE } })
  }
  const sp = await move()
  assert.equal(sp.get('notice'), 'assignment-refused')
  assert.equal(sp.get('detail'), SENTENCE)
})

test('a 5xx keeps the page wording: no internals in the URL', async () => {
  api.write = () => {
    throw new ApiError(500, { error: { code: 'INTERNAL', message: 'connection reset' } })
  }
  const sp = await move()
  assert.equal(sp.get('notice'), 'assignment-failed')
  assert.equal(sp.get('detail'), null)
})
