import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HrLeaveRequestStatus, HrRole } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase } from '../helpers/fixtures.js'
import {
  cancelLeaveRequest,
  cancelLeaveRequestAsHr,
} from '../../src/modules/hrms/leave/hr-leaves.service.js'

/**
 * Owner decision r8-20: an employee cancels approved leave only before it
 * starts; after that, HR cancels it. Cancelling puts the days back in the
 * balance and turns unpaid days back into paid ones, so a leave already taken
 * is HR's call.
 */

let seq = 0
async function employee(role: HrRole = HrRole.EMPLOYEE) {
  seq += 1
  return prisma.hrEmployee.create({
    data: {
      employeeCode: `R9C-${seq}`,
      firstName: `Person${seq}`,
      lastName: 'Test',
      email: `r9c-${seq}@test.local`,
      passwordHash: 'unused',
      role,
      joiningDate: new Date('2024-01-01'),
    },
    select: { id: true },
  })
}

/**
 * The clock is pinned to 01:30 on 1 April 2027 in India, still 31 March in
 * UTC (the server's zone), so "today" is India's day only if the code reads it so.
 */
const NOW = new Date('2027-03-31T20:00:00.000Z')
const TODAY_IN_INDIA = '2027-04-01'

/** `offset` days from today in India, as a stored leave date. */
function dayFromToday(offset: number): Date {
  const d = new Date(`${TODAY_IN_INDIA}T00:00:00.000Z`)
  d.setUTCDate(d.getUTCDate() + offset)
  return d
}

async function request(
  employeeId: string,
  start: number,
  end: number,
  status: HrLeaveRequestStatus,
) {
  const type = await prisma.hrLeaveType.upsert({
    where: { name: 'Casual' },
    create: { name: 'Casual', defaultAnnualDays: 12 },
    update: {},
    select: { id: true },
  })
  return prisma.hrLeaveRequest.create({
    data: {
      employeeId,
      leaveTypeId: type.id,
      startDate: dayFromToday(start),
      endDate: dayFromToday(end),
      days: end - start + 1,
      status,
    },
    select: { id: true },
  })
}

const statusOf = async (id: string) =>
  (await prisma.hrLeaveRequest.findUniqueOrThrow({ where: { id } })).status

beforeEach(async () => {
  await resetDatabase()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('an employee cancelling their own leave', () => {
  it('may cancel approved leave that has not started', async () => {
    const me = await employee()
    const leave = await request(me.id, 10, 11, HrLeaveRequestStatus.APPROVED)
    await cancelLeaveRequest(me.id, leave.id)
    expect(await statusOf(leave.id)).toBe(HrLeaveRequestStatus.CANCELLED)
  })

  it('may not cancel approved leave once it has started, or after it is over', async () => {
    const me = await employee()
    const started = await request(me.id, 0, 2, HrLeaveRequestStatus.APPROVED)
    const over = await request(me.id, -10, -9, HrLeaveRequestStatus.APPROVED)
    for (const leave of [started, over]) {
      await expect(cancelLeaveRequest(me.id, leave.id)).rejects.toThrow(/ask HR/i)
      expect(await statusOf(leave.id)).toBe(HrLeaveRequestStatus.APPROVED)
    }
  })

  it('may still withdraw a request nobody has decided, whatever its dates', async () => {
    const me = await employee()
    const pending = await request(me.id, -5, -4, HrLeaveRequestStatus.PENDING)
    await cancelLeaveRequest(me.id, pending.id)
    expect(await statusOf(pending.id)).toBe(HrLeaveRequestStatus.CANCELLED)
  })
})

describe('HR cancelling an employee’s leave', () => {
  it('may cancel approved leave that is already over', async () => {
    const hr = await employee(HrRole.ADMIN)
    const them = await employee()
    const over = await request(them.id, -10, -9, HrLeaveRequestStatus.APPROVED)
    await cancelLeaveRequestAsHr(them.id, over.id, hr.id)
    expect(await statusOf(over.id)).toBe(HrLeaveRequestStatus.CANCELLED)
  })

  it('may not cancel their own leave: another HR administrator has to', async () => {
    const hr = await employee(HrRole.ADMIN)
    await employee(HrRole.ADMIN)
    const mine = await request(hr.id, -10, -9, HrLeaveRequestStatus.APPROVED)
    await expect(cancelLeaveRequestAsHr(hr.id, mine.id, hr.id)).rejects.toThrow(/another HR/i)
    expect(await statusOf(mine.id)).toBe(HrLeaveRequestStatus.APPROVED)
  })

  it('cannot cancel a rejected request, or one of another employee', async () => {
    const hr = await employee(HrRole.ADMIN)
    const them = await employee()
    const other = await employee()
    const rejected = await request(them.id, -10, -9, HrLeaveRequestStatus.REJECTED)
    await expect(cancelLeaveRequestAsHr(them.id, rejected.id, hr.id)).rejects.toThrow(
      /no longer be cancelled/,
    )
    const theirs = await request(them.id, 5, 6, HrLeaveRequestStatus.APPROVED)
    await expect(cancelLeaveRequestAsHr(other.id, theirs.id, hr.id)).rejects.toThrow(/not found/i)
    expect(await statusOf(theirs.id)).toBe(HrLeaveRequestStatus.APPROVED)
  })
})
