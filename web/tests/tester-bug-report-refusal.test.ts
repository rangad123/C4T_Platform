/**
 * Run with `npx tsx --test tests/tester-bug-report-refusal.test.ts`.
 *
 * A refused bug report says what the API refused. A required tick-box
 * question left empty came back as "Check the title, description and steps",
 * which sent the tester looking at the wrong fields.
 *
 * And it keeps the report: the refusal is returned to the form, which shows it
 * and keeps the input. It used to redirect back to the form, which reloaded it
 * empty, so the title, steps and attached evidence had to be done again.
 */
import { api, redirectOf } from './page-harness'
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '@/lib/api/types'

function report(): FormData {
  const data = new FormData()
  const fields: Record<string, string> = {
    projectId: 'p1',
    buildId: 'b1',
    title: 'Checkout button dead',
    description: 'Pressing pay does nothing at all.',
    stepsToReproduce: 'Open the cart, press pay',
    expectedResult: 'The payment page opens',
    actualResult: 'Nothing happens',
    severity: 'HIGH',
    videoUrl: 'https://example.com/recording',
  }
  for (const [key, value] of Object.entries(fields)) data.set(key, value)
  return data
}

beforeEach(() => api.reset())

/** What the action did: the sentence it returned, or where it redirected. */
async function outcome(data: FormData): Promise<{ returned?: unknown; redirect?: string }> {
  const { reportBugAction } = await import('@/app/app/tester/bugs/actions')
  let returned: unknown
  try {
    returned = await reportBugAction(data)
  } catch (error) {
    return { redirect: await redirectOf(() => Promise.reject(error)) }
  }
  return { returned }
}

test('a 400 from the API comes back to the form as its own sentence, not a redirect', async () => {
  api.write = () => {
    throw new ApiError(400, {
      error: { code: 'BAD_REQUEST', message: '"Platforms tested" is required' },
    })
  }
  assert.deepEqual(await outcome(report()), { returned: '"Platforms tested" is required' })
})

test('a 5xx stays generic', async () => {
  api.write = () => {
    throw new ApiError(500, { error: { code: 'INTERNAL', message: 'pool exhausted' } })
  }
  assert.deepEqual(await outcome(report()), { returned: 'Could not file the report. Try again.' })
})

test('a report with no evidence comes back to the form without reaching the API', async () => {
  let posted = false
  api.write = () => {
    posted = true
    return { id: 'bug1' }
  }
  const data = report()
  data.delete('videoUrl')
  const { returned } = await outcome(data)
  assert.match(String(returned), /Attach a screenshot or recording/)
  assert.equal(posted, false)
})

test('a filed report still goes back to the project', async () => {
  const sent: unknown[] = []
  api.write = (_path, options) => {
    sent.push(options.body)
    return { id: 'bug1' }
  }
  const data = report()
  data.append('attachmentFileIds', 'f1')
  const { redirect } = await outcome(data)
  assert.equal(redirect, '/app/tester/projects/p1?section=bugs&buildId=b1&notice=reported')
  assert.deepEqual((sent[0] as { attachmentFileIds: string[] }).attachmentFileIds, ['f1'])
})
