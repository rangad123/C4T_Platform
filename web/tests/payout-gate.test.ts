/**
 * Run with `npx tsx --test tests/payout-gate.test.ts`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { payoutBlocker } from '@/lib/domain/payout-gate'

const ready = {
  openRequest: null,
  hasPaymentAccount: true,
  meetsMinimum: true,
  emailVerified: true,
}

test('a tester with details, enough balance and a verified email may request', () => {
  assert.equal(payoutBlocker(ready), null)
})

test('an unverified email blocks the request, so the page says so instead of offering it', () => {
  assert.equal(payoutBlocker({ ...ready, emailVerified: false }), 'email-unverified')
})

test('the reasons come in the order the tester has to fix them', () => {
  const nothing = {
    openRequest: null,
    hasPaymentAccount: false,
    meetsMinimum: false,
    emailVerified: false,
  }
  assert.equal(payoutBlocker(nothing), 'no-account')
  assert.equal(payoutBlocker({ ...nothing, hasPaymentAccount: true }), 'below-minimum')
  assert.equal(payoutBlocker({ ...ready, openRequest: { id: 'r1' } }), 'open-request')
})
