/**
 * Run with `npx tsx --test tests/tester-round8.test.ts`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { testerStatusChoices } from '@/lib/admin/tester-status'
import { assignRefusalMessage } from '@/lib/projects/assign-refusal'
import { isAssignBlocked, type Candidate } from '@/components/admin/assign/types'

test('tester.verify alone cannot suspend or reinstate', () => {
  const verifyOnly = { canVerify: true, canSuspend: false }
  assert.deepEqual(testerStatusChoices('ACTIVE', 'ACTIVE', verifyOnly), ['PENDING', 'ACTIVE'])
  assert.deepEqual(testerStatusChoices('SUSPENDED', 'SUSPENDED', verifyOnly), [])
})

test('tester.suspend alone can suspend and reinstate, not verify', () => {
  const suspendOnly = { canVerify: false, canSuspend: true }
  assert.deepEqual(testerStatusChoices('PENDING', 'ACTIVE', suspendOnly), ['PENDING', 'SUSPENDED'])
  assert.deepEqual(testerStatusChoices('SUSPENDED', 'SUSPENDED', suspendOnly), [
    'PENDING',
    'ACTIVE',
    'SUSPENDED',
  ])
  assert.deepEqual(
    testerStatusChoices('ARCHIVED', 'ARCHIVED', { canVerify: true, canSuspend: true }),
    [],
  )
})

test('a suspended account needs tester.suspend for any move, as the API rules', () => {
  // The profile reads PENDING but the account is suspended: the API refuses a
  // verify-only viewer, so the page offers them nothing.
  assert.deepEqual(
    testerStatusChoices('PENDING', 'SUSPENDED', { canVerify: true, canSuspend: false }),
    [],
  )
  assert.deepEqual(
    testerStatusChoices('PENDING', 'SUSPENDED', { canVerify: false, canSuspend: true }),
    ['PENDING', 'ACTIVE', 'SUSPENDED'],
  )
})

test('a cap refusal shows the API sentence, not "check its status"', () => {
  const capped = 'This project is already at its limit of 5 testers.'
  assert.equal(assignRefusalMessage(409, capped), capped)
  assert.equal(
    assignRefusalMessage(400, 'TNone Test has not accepted the NDA yet'),
    'TNone Test has not accepted the NDA yet',
  )
  assert.match(assignRefusalMessage(403, ''), /permission/)
})

test('the assignment picker holds back a tester without the NDA', () => {
  const base = { assignment: null, ndaAcceptedAt: '2026-01-01T00:00:00Z' } as unknown as Candidate
  assert.equal(isAssignBlocked(base), false)
  assert.equal(isAssignBlocked({ ...base, ndaAcceptedAt: null }), true)
  assert.equal(
    isAssignBlocked({ ...base, assignment: { status: 'ACCEPTED' } } as unknown as Candidate),
    true,
  )
  assert.equal(
    isAssignBlocked({ ...base, assignment: { status: 'DECLINED' } } as unknown as Candidate),
    false,
  )
})
