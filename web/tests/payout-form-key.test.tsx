/**
 * Run with `npx tsx --test tests/payout-form-key.test.tsx`.
 *
 * The payout form carries a hidden `key`, so a retried submit is recognised
 * as the same payout (round 8 decision 15). It sat in the side panel, outside
 * the form, so the browser never sent it.
 */
import { api, renderPage, viewer } from './page-harness'
import { test } from 'node:test'
import assert from 'node:assert/strict'

async function formHtml(searchParams: Record<string, string>): Promise<string> {
  viewer.role = 'ADMIN'
  const { default: Page } = await import('@/app/app/admin/transactions/new/page')
  api.reset()
  const html = await renderPage(Page({ searchParams: Promise.resolve(searchParams) }))
  // The entry form is the one that sends the amount.
  const forms = (html.match(/<form[\s\S]*?<\/form>/g) ?? []).filter((f) => /name="amount"/.test(f))
  assert.equal(forms.length, 1, 'the page has one entry form')
  return forms[0]!
}

test('the payout form sends a form key', async () => {
  assert.match(await formHtml({}), /<input[^>]*name="key"[^>]*value="[A-Za-z0-9_-]{8,100}"/)
})

test('a retry after a refusal sends the same key back', async () => {
  const form = await formHtml({ key: 'retry-key-12345', error: 'Something went wrong' })
  assert.match(form, /<input[^>]*name="key"[^>]*value="retry-key-12345"/)
})
