/**
 * Run with `npx tsx --test tests/money-round9.test.tsx`.
 *
 * Round 9 money pages: the payout form's key is submitted with the form, a
 * row that does not move the wallet is not shown as a credit, payment dates
 * are the day the money moved, and a removed build's locked funds can be
 * released from the wallet page.
 */
import { api, renderPage, viewer } from './page-harness'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

beforeEach(() => {
  api.reset()
  viewer.role = 'ADMIN'
  viewer.permissions = ['transaction.read', 'transaction.write']
})

test('the new-transaction form submits its key, so a resubmitted payout is recognised', async () => {
  const { default: Page } = await import('@/app/app/admin/transactions/new/page')
  const html = await renderPage(
    Page({
      searchParams: Promise.resolve({
        type: 'TESTER_PAYOUT',
        counterpartyId: 'u2',
        key: 'form-key-0001',
      }),
    }),
  )
  const entry = (html.match(/<form[\s\S]*?<\/form>/g) ?? []).filter((f) =>
    f.includes('name="amount"'),
  )
  assert.equal(entry.length, 1)
  assert.match(entry[0]!, /name="key" value="form-key-0001"/)
  // Exactly one key on the page: two lanes once both added it.
  assert.equal(html.match(/name="key"/g)?.length, 1)
})

test('the tester’s statement shows only credits and payouts with a sign', async () => {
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
  api.reply('transactions', [
    {
      id: 't1',
      reference: 'TXN-LEG-0001',
      type: 'ADJUSTMENT',
      amountMinor: '50000',
      currency: 'INR',
      description: null,
      occurredAt: '2024-03-01T00:00:00.000Z',
      paymentMethod: null,
    },
    {
      id: 't2',
      reference: 'TXN-LEG-0002',
      type: 'TESTER_EARNING',
      amountMinor: '50000',
      currency: 'INR',
      description: null,
      occurredAt: '2024-02-01T00:00:00.000Z',
      paymentMethod: null,
    },
  ])
  const page = text(
    await renderPage(Page({ searchParams: Promise.resolve({ section: 'payment' }) })),
  )
  // The credit reads as one; the adjustment beside it does not.
  assert.equal(page.match(/\+₹500\.00/g)?.length, 1)
  assert.equal(page.match(/ Credit /g)?.length, 1)
  assert.match(page, /Adjustment/)
})

test('a tester’s payment history on the admin side is dated when the money moved', async () => {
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
  api.reply('transactions', [
    {
      id: 't1',
      reference: 'TXN-LEG-0001',
      type: 'TESTER_PAYOUT',
      amountMinor: '50000',
      currency: 'INR',
      occurredAt: '2024-03-01T00:00:00.000Z',
      createdAt: '2026-09-20T10:00:00.000Z',
    },
  ])
  const page = text(
    await renderPage(
      Page({
        params: Promise.resolve({ id: 'p1' }),
        searchParams: Promise.resolve({ section: 'payment' }),
      }),
    ),
  )
  assert.match(page, /TXN-LEG-0001/)
  assert.match(page, /1 Mar 2024/)
  assert.doesNotMatch(page, /20 Sept? 2026/)
})

test('a removed build that still holds locked funds offers "Release the rest"', async () => {
  const { default: Page } = await import('@/app/app/admin/organisations/[id]/wallet/page')
  const build = {
    id: 'b1',
    name: 'Sprint 2',
    status: 'IN_PROGRESS',
    archived: true,
    testerRewardMinor: null,
    rewardsCurrency: null,
    project: { id: 'pr1', reference: 'C4T-1', title: 'Shop' },
    lockedTotalMinor: '30000',
    drawnMinor: '0',
    releasedMinor: '0',
    remainingMinor: '30000',
  }
  api.reply('org-finance/organisations/o1', {
    organisation: { id: 'o1', name: 'Org' },
    currency: 'INR',
    balanceMinor: '20000',
    lockedMinor: '30000',
    builds: [build],
    currentPlan: null,
    plans: [],
    history: [],
  })
  api.reply('org-finance/plans', [])
  const html = await renderPage(
    Page({ params: Promise.resolve({ id: 'o1' }), searchParams: Promise.resolve({}) }),
  )
  const page = text(html)
  assert.match(page, /Removed/)
  assert.match(page, /Release the rest/)
  // Neither a new lock nor a reward for a build that is gone.
  assert.doesNotMatch(html, /id="lock-b1"|id="reward-b1"/)
})
