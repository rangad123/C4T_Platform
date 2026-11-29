/**
 * Run with `npx tsx --test tests/notification-type-rows.test.ts`.
 * Testers never receive TRIAGE notices, so their preferences panel has no
 * TRIAGE row; the admin and customer panels keep it.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { typesShownIn } from '@/lib/settings/notification-type-rows'

const rows = ['BUG_REPORTED', 'TRIAGE', 'MESSAGE_RECEIVED'].map((type) => ({ type }))

test('the tester panel leaves out the TRIAGE row and keeps the rest in order', () => {
  assert.deepEqual(
    typesShownIn(rows, 'tester').map((r) => r.type),
    ['BUG_REPORTED', 'MESSAGE_RECEIVED'],
  )
})

test('admin and customer panels (no portal) keep the TRIAGE row', () => {
  assert.deepEqual(
    typesShownIn(rows).map((r) => r.type),
    ['BUG_REPORTED', 'TRIAGE', 'MESSAGE_RECEIVED'],
  )
})

test('hints: TRIAGE says what it covers; PROJECT_ASSIGNED mentions retests only for testers', async () => {
  const { typeHint } = await import('@/lib/settings/notification-type-rows')
  assert.match(typeHint('TRIAGE') ?? '', /^Critical issues, .*failed retests/)
  assert.equal(
    typeHint('PROJECT_ASSIGNED', 'tester'),
    'Also retest requests, which always show in the app.',
  )
  assert.equal(typeHint('PROJECT_ASSIGNED'), undefined)
  assert.equal(typeHint('BUG_REPORTED', 'tester'), undefined)
})
