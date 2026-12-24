/**
 * Run with `npx tsx --test tests/tester-bug-report-refusal.test.ts`.
 *
 * A refused bug report says what the API refused. A required tick-box
 * question left empty (the browser cannot require "at least one" box, so only
 * the API catches it) came back as "Check the title, description and steps",
 * which sent the tester looking at the wrong fields.
 */
import { api, redirectOf, renderPage } from './page-harness'
import { test } from 'node:test'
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

test('a 400 from the API comes back with its own sentence, on the same project and build', async () => {
  const { reportBugAction } = await import('@/app/app/tester/bugs/actions')
  api.write = () => {
    throw new ApiError(400, {
      error: { code: 'BAD_REQUEST', message: '"Platforms tested" is required' },
    })
  }
  const url = new URL(await redirectOf(() => reportBugAction(report())), 'http://localhost')
  assert.equal(url.pathname, '/app/tester/bugs/new')
  assert.equal(url.searchParams.get('error'), 'invalid')
  assert.equal(url.searchParams.get('detail'), '"Platforms tested" is required')
  assert.equal(url.searchParams.get('projectId'), 'p1')
  assert.equal(url.searchParams.get('buildId'), 'b1')
})

test('a 5xx stays generic', async () => {
  const { reportBugAction } = await import('@/app/app/tester/bugs/actions')
  api.write = () => {
    throw new ApiError(500, { error: { code: 'INTERNAL', message: 'pool exhausted' } })
  }
  const url = new URL(await redirectOf(() => reportBugAction(report())), 'http://localhost')
  assert.equal(url.searchParams.get('error'), 'failed')
  assert.equal(url.searchParams.get('detail'), null)
})

test('the form shows the API sentence in place of the fixed copy', async () => {
  const { default: Page } = await import('@/app/app/tester/bugs/new/page')
  api.reply('projects/my-assignments', [])
  const html = await renderPage(
    Page({
      searchParams: Promise.resolve({
        error: 'invalid',
        detail: '"Platforms tested" is required',
      }),
    }),
  )
  assert.match(html, /&quot;Platforms tested&quot; is required/)
  assert.doesNotMatch(html, /Check the title, description and steps/)
})
