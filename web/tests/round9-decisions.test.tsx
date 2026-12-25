/**
 * Run with `npx tsx --test tests/round9-decisions.test.tsx`.
 *
 * Round 8 and 9 owner decisions (lane pd4): who cancels leave once it has
 * started, and the blog schedule time read as India time.
 */
import { api, redirectOf, renderPage } from './page-harness'
import { ApiError } from '@/lib/api/types'
import { employeeMayCancel } from '@/lib/hrms/leave-cancel'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

beforeEach(() => api.reset())

test('an employee cancels approved leave only before it starts, in India time', () => {
  // 01:00 on 11 January in India; still 10 January in UTC.
  const now = new Date('2027-01-10T19:30:00.000Z')
  const approved = (startDate: string) => ({ status: 'APPROVED' as const, startDate })
  assert.equal(employeeMayCancel(approved('2027-01-12T00:00:00.000Z'), now), true)
  assert.equal(employeeMayCancel(approved('2027-01-11T00:00:00.000Z'), now), false)
  assert.equal(employeeMayCancel(approved('2027-01-05T00:00:00.000Z'), now), false)
  // Undecided requests can always be withdrawn; decided-against ones never.
  assert.equal(
    employeeMayCancel({ status: 'PENDING', startDate: '2027-01-05T00:00:00.000Z' }, now),
    true,
  )
  assert.equal(
    employeeMayCancel({ status: 'REJECTED', startDate: '2027-01-12T00:00:00.000Z' }, now),
    false,
  )
})

test('HR sees Cancel on approved leave, and a refusal comes back as a notice', async () => {
  const { LeavesTab } = await import('@/app/hrms/admin/[id]/LeavesTab')
  api.reply('hrms/employees/e1/leaves/balances', [])
  api.reply('hrms/employees/e1/leaves/requests', [
    {
      id: 'r1',
      startDate: '2026-01-05T00:00:00.000Z',
      endDate: '2026-01-06T00:00:00.000Z',
      days: 2,
      reason: null,
      status: 'APPROVED',
      leaveType: { id: 't1', name: 'Casual' },
    },
  ])
  const props = { employeeId: 'e1', detailPath: '/admin/e1', financialYear: '2025-2026' }
  assert.match(text(await renderPage(LeavesTab({ ...props, canDecide: true }))), /Cancel/)
  assert.doesNotMatch(text(await renderPage(LeavesTab({ ...props, canDecide: false }))), /Cancel/)

  const { cancelEmployeeLeave } = await import('@/app/hrms/admin/[id]/actions')
  const form = new FormData()
  form.set('financialYear', '2025-2026')
  form.set('requestId', 'r1')
  let called = ''
  api.write = (path) => {
    called = path
    throw new ApiError(400, {
      error: { code: 'X', message: 'This request can no longer be cancelled' },
    } as never)
  }
  assert.equal(
    await redirectOf(() => cancelEmployeeLeave('e1', form)),
    '/admin/e1?section=leaves&fy=2025-2026&notice=refused&reason=This%20request%20can%20no%20longer%20be%20cancelled',
  )
  assert.equal(called, 'hrms/employees/e1/leaves/requests/r1/cancel')
})
