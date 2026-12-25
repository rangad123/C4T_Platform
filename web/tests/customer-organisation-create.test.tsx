/**
 * Run with `npx tsx --test tests/customer-organisation-create.test.tsx`.
 *
 * A customer with no organisation (Google sign-up gives no company name) can
 * name one on the Organisation page instead of being told to contact support.
 */
import { api, redirectOf, renderPage } from './page-harness'
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '@/lib/api/types'

beforeEach(() => api.reset())

test('a customer with no organisation is offered a form to name one', async () => {
  api.reply('organisations/mine', [])
  const { default: Page } = await import('@/app/app/customer/organisation/page')
  const html = await renderPage(Page({ searchParams: Promise.resolve({}) }))
  assert.match(html, /Name your organisation/)
  assert.match(html, /name="name"/)
  assert.doesNotMatch(html, /Contact support/)
})

test('naming it creates the organisation and says so', async () => {
  const calls: { path: string; body: unknown }[] = []
  api.write = (path, options) => {
    calls.push({ path, body: options.body })
    return { id: 'o1' }
  }
  const { createOwnOrganisationAction } = await import('@/app/app/customer/organisation/actions')
  const data = new FormData()
  data.set('name', '  Acme Testing  ')
  const target = await redirectOf(() => createOwnOrganisationAction(data))
  assert.deepEqual(calls, [{ path: 'organisations/mine', body: { name: 'Acme Testing' } }])
  assert.equal(target, '/app/customer/organisation?notice=organisation-created')
})

test('a customer who already has one is told so', async () => {
  api.write = () => {
    throw new ApiError(409, {
      error: { code: 'CONFLICT', message: 'You already belong to an organisation' },
    })
  }
  const { createOwnOrganisationAction } = await import('@/app/app/customer/organisation/actions')
  const data = new FormData()
  data.set('name', 'Acme Again')
  const target = await redirectOf(() => createOwnOrganisationAction(data))
  assert.equal(target, '/app/customer/organisation?notice=already-member')
})
