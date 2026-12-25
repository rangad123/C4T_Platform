/**
 * Run with `npx tsx --test tests/bug-status-moves.test.ts`.
 *
 * The admin and customer bug pages offer exactly the moves the API lists in
 * `availableTransitions`, which on a new bug include "Feature request". Both
 * actions kept their own copy of the status list without FEATURE_REQUEST, so
 * that choice came back "The API rejected those values" without the API ever
 * being asked. A refused duplicate link (an id that is not a bug on this
 * project) read "Try again in a moment", which no retry fixes.
 */
import { api, redirectOf } from './page-harness'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '@/lib/api/types'

beforeEach(() => api.reset())

function form(values: Record<string, string>): FormData {
  const data = new FormData()
  for (const [k, v] of Object.entries(values)) data.set(k, v)
  return data
}

async function actions() {
  const admin = await import('@/app/app/admin/bugs/[id]/actions')
  const customer = await import('@/app/app/customer/bugs/[id]/actions')
  return [
    ['admin', admin.moveBugStatus],
    ['customer', customer.moveBugStatus],
  ] as const
}

test('"Feature request" reaches the API and saves', async () => {
  for (const [who, moveBugStatus] of await actions()) {
    const sent: unknown[] = []
    api.write = (path, options) => {
      sent.push([path, options.body])
      return undefined
    }
    const to = await redirectOf(() =>
      moveBugStatus(form({ id: 'bug1', status: 'FEATURE_REQUEST' })),
    )
    assert.deepEqual(sent, [['bugs/bug1/status', { status: 'FEATURE_REQUEST' }]], who)
    assert.doesNotMatch(to, /error=/, who)
  }
})

test('a duplicate id the API refuses is named as the problem', async () => {
  for (const [who, moveBugStatus] of await actions()) {
    api.write = () => {
      throw new ApiError(400, {
        error: { code: 'BAD_REQUEST', message: 'A duplicate must be on the same project' },
      })
    }
    const to = await redirectOf(() =>
      moveBugStatus(form({ id: 'bug1', status: 'DUPLICATE', duplicateOfId: 'other' })),
    )
    assert.match(to, /error=status:duplicate-target/, who)
  }
})
