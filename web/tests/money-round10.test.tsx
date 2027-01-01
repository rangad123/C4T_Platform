/**
 * Run with `npx tsx --test tests/money-round10.test.tsx`.
 *
 * Round 10 money pages: the credit form opened from a project fills in the
 * tester's payout currency, a payout form whose key already recorded another
 * payout comes back with a fresh key, and the ledger leaves out the
 * organisation wallet's escrow rows.
 */
import { api, redirectOf, renderPage, viewer } from './page-harness'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from 'react'
import { ApiError } from '@/lib/api/types'

beforeEach(() => {
  api.reset()
  viewer.role = 'ADMIN'
  viewer.permissions = ['transaction.read', 'transaction.write']
})

type FormAction = Exclude<ComponentProps<'form'>['action'], string | undefined>

/** The `action` of the form in a page's element tree that holds `field`. */
function formAction(node: ReactNode, field: string): FormAction | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = formAction(child, field)
      if (found) return found
    }
    return null
  }
  if (!isValidElement(node)) return null
  const props = (node as ReactElement<Record<string, unknown>>).props
  if (node.type === 'form' && JSON.stringify(Object.keys(props)).includes('action')) {
    const holds = (n: ReactNode): boolean =>
      Array.isArray(n)
        ? n.some(holds)
        : isValidElement(n) &&
          ((n.props as { name?: string }).name === field ||
            Object.values(n.props as Record<string, unknown>).some((v) => holds(v as ReactNode)))
    if (holds(props.children as ReactNode)) {
      return props.action as FormAction
    }
  }
  for (const value of Object.values(props)) {
    const found = formAction(value as ReactNode, field)
    if (found) return found
  }
  return null
}

test('the credit form opened from a project fills in the tester’s payout currency', async () => {
  const { default: Page } = await import('@/app/app/admin/transactions/new/page')
  api.reply('projects', [])
  api.reply('users/u9', {
    id: 'u9',
    email: 'paypal@example.com',
    firstName: 'Pay',
    lastName: 'Pal',
  })
  api.reply('transactions/payouts/u9', { currency: 'USD', paymentType: 'PAYPAL' })
  // The project page's Credit link names the tester and the build, not the currency.
  const html = await renderPage(
    Page({
      searchParams: Promise.resolve({
        type: 'TESTER_EARNING',
        counterpartyId: 'u9',
        projectId: 'p1',
        buildId: 'b1',
      }),
    }),
  )
  assert.match(html, /<option value="USD" selected="">/)
})

test('a payout form whose key already recorded another payout comes back with a fresh key', async () => {
  const { default: Page } = await import('@/app/app/admin/transactions/new/page')
  api.reply('projects', [])
  api.reply('users/u9', { id: 'u9', email: 't@example.com', firstName: 'T', lastName: 'Ester' })
  api.reply('transactions/payouts/u9', { currency: 'INR', paymentType: 'IND_BANK_ACCOUNT' })
  api.reply('transactions', () => {
    throw new ApiError(409, {
      error: {
        code: 'CONFLICT',
        message: 'This form already recorded a payout with other details.',
      },
    })
  })
  const element = await Page({
    searchParams: Promise.resolve({ type: 'TESTER_PAYOUT', counterpartyId: 'u9' }),
  })
  const action = formAction(element, 'amount')
  assert.ok(action, 'the entry form has an action')
  const data = new FormData()
  data.set('type', 'TESTER_PAYOUT')
  data.set('amount', '900')
  data.set('currency', 'INR')
  data.set('counterpartyId', 'u9')
  data.set('key', 'used-key-000001')
  const target = new URL(await redirectOf(async () => action(data)), 'http://web.test')
  assert.equal(target.pathname, '/app/admin/transactions/new')
  assert.match(target.searchParams.get('error') ?? '', /already recorded a payout/)
  // Echoed back, the same key was refused again on every retry.
  assert.equal(target.searchParams.get('key'), null)
  assert.equal(target.searchParams.get('amount'), '900')
})

test('a refusal for any other reason still sends the same key back', async () => {
  const { default: Page } = await import('@/app/app/admin/transactions/new/page')
  api.reply('projects', [])
  api.reply('users/u9', { id: 'u9', email: 't@example.com', firstName: 'T', lastName: 'Ester' })
  api.reply('transactions/payouts/u9', { currency: 'INR', paymentType: 'IND_BANK_ACCOUNT' })
  api.reply('transactions', () => {
    throw new ApiError(400, {
      error: { code: 'BAD_REQUEST', message: 'That is more than the tester has available' },
    })
  })
  const element = await Page({
    searchParams: Promise.resolve({ type: 'TESTER_PAYOUT', counterpartyId: 'u9' }),
  })
  const action = formAction(element, 'amount')!
  const data = new FormData()
  data.set('type', 'TESTER_PAYOUT')
  data.set('amount', '900')
  data.set('counterpartyId', 'u9')
  data.set('key', 'kept-key-000001')
  const target = new URL(await redirectOf(async () => action(data)), 'http://web.test')
  assert.equal(target.searchParams.get('key'), 'kept-key-000001')
})

test('the ledger asks the API to leave out the organisation wallet’s escrow rows', async () => {
  const { default: Page } = await import('@/app/app/admin/transactions/page')
  let asked = ''
  api.reply('transactions', (path: string) => {
    asked = path
    return []
  })
  await renderPage(Page({ searchParams: Promise.resolve({}) }))
  assert.match(asked, /excludeEscrow=true/)
})
