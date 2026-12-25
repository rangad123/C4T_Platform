/**
 * Run with `npx tsx --test tests/tester-round9.test.ts`.
 *
 * Accepting an invitation is refused (403) for a tester whose profile is not
 * verified or who has not accepted the NDA. The API says what is left to do;
 * the page used to show only "You are not able to answer this invitation".
 */
import { api, redirectOf } from './page-harness'
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '@/lib/api/types'

function answer(response: string): FormData {
  const data = new FormData()
  data.set('id', 'p1')
  data.set('buildId', 'b1')
  data.set('response', response)
  return data
}

beforeEach(() => api.reset())

async function target(response: string): Promise<URL> {
  const { respondToInvitation } = await import('@/app/app/tester/projects/[id]/actions')
  return new URL(await redirectOf(() => respondToInvitation(answer(response))), 'http://localhost')
}

test("a refused acceptance shows the API's sentence", async () => {
  api.write = () => {
    throw new ApiError(403, {
      error: {
        code: 'FORBIDDEN',
        message: 'Accept the NDA on your profile, then accept the invitation.',
      },
    })
  }
  const url = await target('ACCEPTED')
  assert.equal(url.pathname, '/app/tester/projects/p1')
  assert.equal(url.searchParams.get('buildId'), 'b1')
  assert.equal(url.searchParams.get('notice'), 'error')
  assert.equal(
    url.searchParams.get('detail'),
    'Accept the NDA on your profile, then accept the invitation.',
  )
})

test('an invitation already answered keeps its own notice', async () => {
  api.write = () => {
    throw new ApiError(409, { error: { code: 'CONFLICT', message: 'already responded' } })
  }
  const url = await target('ACCEPTED')
  assert.equal(url.searchParams.get('notice'), 'answered')
  assert.equal(url.searchParams.get('detail'), null)
})
