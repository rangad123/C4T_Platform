/**
 * Run with `npx tsx --test tests/customer-dashboard-counts.test.tsx`.
 *
 * The customer dashboard used to count projects and open bugs from one
 * 100-row page of each list, so a customer with 250 open bugs read "100".
 * Its numbers now come from `GET /stats/customer`, which counts them all.
 */
import { api, renderPage, viewer } from './page-harness'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

test('the dashboard shows the exact counts, past the 100-row list page', async () => {
  viewer.role = 'CUSTOMER'
  const { default: Page } = await import('@/app/app/customer/page')
  // The list reads answer with one full page, as the API does for a big customer.
  const bug = { id: 'b', status: 'NEW', severity: 'CRITICAL' }
  api.reply(
    'bugs',
    Array.from({ length: 100 }, (_, i) => ({ ...bug, id: `b${i}` })),
  )
  api.reply('projects', [])
  api.reply('organisations/mine', [])
  api.reply('stats/customer', {
    projects: { IN_PROGRESS: 120, COMPLETED: 15 },
    openBugs: 250,
    openCriticalBugs: 140,
  })
  const page = text(await renderPage(Page({ searchParams: Promise.resolve({}) })))
  assert.match(page, /140 critical bugs open across 120 projects in progress/)
  assert.match(page, /Projects 135 /)
  assert.match(page, /Open bugs 250 /)
  assert.match(page, /Critical bugs 140 /)
})
