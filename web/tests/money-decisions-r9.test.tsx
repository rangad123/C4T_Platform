/**
 * Run with `npx tsx --test tests/money-decisions-r9.test.tsx`.
 *
 * Owner decisions of 2026-12-25 on tester money, as the pages show them: a
 * credit recorded by mistake can be removed, money in another currency is
 * paid by a transfer in it, and the two new refusals say what to do.
 */
import { api, renderPage, viewer } from './page-harness'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { formatMoney } from '@/lib/admin/format'
import { owedAmounts } from '@/lib/domain/payout-gate'

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

beforeEach(() => {
  api.reset()
  viewer.role = 'ADMIN'
  viewer.permissions = ['transaction.read', 'transaction.write']
})

test('a credit offers "Remove this credit", with its type sent to the action', async () => {
  const { default: Page } = await import('@/app/app/admin/transactions/[id]/page')
  api.reply('transactions/t1', {
    id: 't1',
    reference: 'TXN-2026-0001',
    type: 'TESTER_EARNING',
    amountMinor: '500000',
    paidAmountMinor: '0',
    tdsAmountMinor: null,
    paymentMethod: null,
    buildOrContestRef: null,
    currency: 'INR',
    description: null,
    externalRef: null,
    occurredAt: '2026-12-01T00:00:00.000Z',
    createdAt: '2026-12-01T00:00:00.000Z',
    organisation: null,
    project: null,
    paymentAccount: null,
    counterparty: {
      id: 'u2',
      firstName: 'Ana',
      lastName: 'Tester',
      email: 'a@example.com',
      role: 'TESTER',
      testerProfile: { id: 'p1' },
    },
    recordedBy: null,
    settledRequest: null,
  })
  const html = await renderPage(
    Page({ params: Promise.resolve({ id: 't1' }), searchParams: Promise.resolve({}) }),
  )
  assert.match(text(html), /Remove a credit recorded in error/)
  assert.match(text(html), /Remove this credit/)
  assert.match(html, /name="type" value="TESTER_EARNING"/)
})

test('money held in another currency gets its own "Record bank transfer"', async () => {
  const { default: Page } = await import('@/app/app/admin/testers/[id]/page')
  viewer.permissions = ['tester.read', 'transaction.read', 'transaction.write']
  api.reply('testers/p1', {
    id: 'p1',
    status: 'ACTIVE',
    countryCode: 'IN',
    user: {
      id: 'u2',
      firstName: 'Ana',
      lastName: 'Tester',
      email: 'a@example.com',
      role: 'TESTER',
    },
    devices: [],
    skills: [],
    languages: [],
  })
  api.reply('transactions', [])
  api.reply('transactions/payouts/u2', {
    currency: 'INR',
    availableMinor: '0',
    creditedMinor: '0',
    paidOutMinor: '0',
    tdsDeductedMinor: '0',
    requestedMinor: '0',
    paymentType: 'IND_BANK_ACCOUNT',
    openRequest: null,
    otherWallets: [
      {
        currency: 'USD',
        availableMinor: '3000',
        creditedMinor: '3000',
        paidOutMinor: '0',
        tdsDeductedMinor: '0',
        requestedMinor: '0',
      },
    ],
  })
  const html = await renderPage(
    Page({
      params: Promise.resolve({ id: 'p1' }),
      searchParams: Promise.resolve({ section: 'payment' }),
    }),
  )
  assert.match(text(html), /Record bank transfer in USD/)
  const href = html.match(/href="([^"]*currency=USD[^"]*)"/)?.[1] ?? ''
  assert.match(href, /type=TESTER_PAYOUT/)
  assert.match(href, /amount=30(\.00)?(&|&amp;)/)
})

test('a refused role change names what the tester is still owed', async () => {
  const { default: Page } = await import('@/app/app/admin/users/[id]/page')
  viewer.permissions = ['user.read', 'user.write', 'transaction.read']
  api.reply('users/u2', {
    id: 'u2',
    email: 'a@example.com',
    firstName: 'Ana',
    lastName: 'Tester',
    role: 'TESTER',
    status: 'ACTIVE',
    emailVerifiedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    lastLoginAt: null,
    phone: null,
    timezone: null,
    countryCode: 'IN',
    avatarFileId: null,
    permissions: [],
    orgMemberships: [],
    testerProfile: { id: 'p1', status: 'ACTIVE', ratingAverage: null },
    _count: { bugsReported: 0, assignments: 0, projectsCreated: 0 },
  })
  api.reply('transactions/payouts/u2', {
    currency: 'INR',
    availableMinor: '100000',
    requestedMinor: '50000',
    otherWallets: [{ currency: 'USD', availableMinor: '2000', requestedMinor: '0' }],
  })
  const page = text(
    await renderPage(
      Page({
        params: Promise.resolve({ id: 'u2' }),
        searchParams: Promise.resolve({ notice: 'tester-owed' }),
      }),
    ),
  )
  assert.match(
    page,
    /This tester is still owed ₹1,500\.00 and \$20\.00\. Pay it out before changing their role\./,
  )
})

test('the tester is told why their payment details were not changed', async () => {
  viewer.role = 'TESTER'
  const { default: Page } = await import('@/app/app/tester/profile/page')
  api.reply('testers/me', {
    id: 'p1',
    status: 'ACTIVE',
    user: { id: 'u1', firstName: 'Tess', lastName: 'Ter', email: 't@example.com' },
    devices: [],
    skills: [],
    languages: [],
  })
  const page = text(
    await renderPage(
      Page({
        searchParams: Promise.resolve({ section: 'payment', notice: 'payment-request-open' }),
      }),
    ),
  )
  assert.match(page, /You have a payout request in progress\. Cancel it, or wait until it is paid/)
})

test('owedAmounts adds what is requested to what is available, per currency', () => {
  assert.equal(
    owedAmounts(
      [
        { currency: 'INR', availableMinor: '0', requestedMinor: '60000' },
        { currency: 'USD', availableMinor: '0', requestedMinor: '0' },
      ],
      formatMoney,
    ),
    '₹600.00',
  )
  assert.equal(
    owedAmounts([{ currency: 'INR', availableMinor: '0', requestedMinor: '0' }], formatMoney),
    null,
  )
})
