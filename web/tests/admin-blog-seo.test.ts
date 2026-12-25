/**
 * Run with `npx tsx --test tests/admin-blog-seo.test.ts`.
 *
 * Clearing the SEO title or description sent nothing (`|| undefined`), so an
 * override once set could never be removed. A blank box is now sent, and the
 * API stores it as null.
 */
import { api, redirectOf } from './page-harness'
import { test } from 'node:test'
import assert from 'node:assert/strict'

test('a cleared SEO title and description are sent, not dropped', async () => {
  const { saveSeoAction } = await import('@/app/app/admin/blog/actions')
  const sent: unknown[] = []
  api.write = (_path, options) => {
    sent.push(options.body)
    return { id: 'post1', slug: 'hello' }
  }
  const form = new FormData()
  form.set('id', 'post1')
  form.set('seoTitle', '')
  form.set('seoDescription', ' ')
  await redirectOf(() => saveSeoAction(form))
  assert.deepEqual(sent, [{ seoTitle: '', seoDescription: '' }])
})
