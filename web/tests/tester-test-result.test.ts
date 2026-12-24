/**
 * Run with `npx tsx --test tests/tester-test-result.test.ts`.
 *
 * Recording a test case result shares a page with answering an invitation,
 * and used to share its failure codes too: the API's 409 "This test case is
 * not assigned to you" came back as "That invitation was already answered".
 * A refusal now carries the API's own sentence.
 */
import { api, redirectOf } from './page-harness'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '@/lib/api/types'

function form(fields: Record<string, string>): FormData {
  const data = new FormData()
  for (const [key, value] of Object.entries(fields)) data.set(key, value)
  return data
}

test('a refused test result says what the API said, not an invitation message', async () => {
  const { reportTestResult } = await import('@/app/app/tester/projects/[id]/actions')
  api.write = () => {
    throw new ApiError(409, {
      error: { code: 'CONFLICT', message: 'This test case is not assigned to you' },
    })
  }
  const target = await redirectOf(() =>
    reportTestResult(form({ id: 'p1', testCaseId: 'tc1', buildId: 'b1', result: 'PASS' })),
  )
  const url = new URL(target, 'http://localhost')
  assert.equal(url.pathname, '/app/tester/projects/p1')
  assert.equal(url.searchParams.get('section'), 'testing')
  assert.equal(url.searchParams.get('buildId'), 'b1')
  assert.equal(url.searchParams.get('notice'), 'error')
  assert.equal(url.searchParams.get('detail'), 'This test case is not assigned to you')
})

test('a server fault keeps the generic retry message and leaks nothing', async () => {
  const { reportTestResult } = await import('@/app/app/tester/projects/[id]/actions')
  api.write = () => {
    throw new ApiError(500, { error: { code: 'INTERNAL', message: 'db exploded' } })
  }
  const url = new URL(
    await redirectOf(() =>
      reportTestResult(form({ id: 'p1', testCaseId: 'tc1', buildId: 'b1', result: 'FAIL' })),
    ),
    'http://localhost',
  )
  assert.equal(url.searchParams.get('notice'), 'error')
  assert.equal(url.searchParams.get('detail'), null)
})
