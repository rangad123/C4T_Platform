import { beforeEach, describe, expect, it, vi } from 'vitest'

// The report renders a PDF in Chrome; hand back the HTML instead so the test
// can read what the report says.
vi.mock('../../src/lib/hrms/hr-pdf.js', () => ({
  renderHtmlToPdf: vi.fn((html: string) => Promise.resolve(Buffer.from(html))),
}))

import { HrEmployeeStatus, HrRole } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { hashToken } from '../../src/lib/tokens.js'
import { resetDatabase } from '../helpers/fixtures.js'
import { anon } from '../helpers/client.js'
import { login, resetPassword } from '../../src/modules/hrms/auth/hr-auth.service.js'
import { createLeaveRequest } from '../../src/modules/hrms/leave/hr-leaves.service.js'
import { createHoliday, deleteHoliday } from '../../src/modules/hrms/leave/hr-holidays.service.js'
import { getMonthSummary } from '../../src/modules/hrms/timesheet/hr-timesheet.service.js'
import { generateReport } from '../../src/modules/hrms/reports/hr-reports.service.js'

/** Round 10, hrms lane. */

const PASSWORD = 'Right-Password-2026'
const WRONG = 'Wrong-Password-2026'

let seq = 0
async function employee(
  input: { role?: HrRole; joiningDate?: string; passwordHash?: string; timesheet?: boolean } = {},
) {
  seq += 1
  return prisma.hrEmployee.create({
    data: {
      employeeCode: `R10-${seq}`,
      firstName: `Person${seq}`,
      lastName: 'Test',
      email: `r10-${seq}@test.local`,
      passwordHash: input.passwordHash ?? 'unused',
      role: input.role ?? HrRole.EMPLOYEE,
      joiningDate: new Date(input.joiningDate ?? '2024-01-01'),
      timesheetRequired: input.timesheet ?? false,
    },
    select: { id: true, email: true, employeeCode: true },
  })
}

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`)

beforeEach(async () => {
  await resetDatabase()
})

describe('signing in', () => {
  it('locks the account after a burst of wrong passwords sent at once', async () => {
    const person = await employee({ passwordHash: await hashPassword(PASSWORD) })

    // Eight at the same moment: each read the same count and wrote "count + 1".
    const misses = await Promise.allSettled(
      Array.from({ length: 8 }, () => login({ email: person.email, password: WRONG }, {})),
    )
    expect(misses.every((m) => m.status === 'rejected')).toBe(true)

    const row = await prisma.hrEmployee.findUniqueOrThrow({ where: { id: person.id } })
    expect(row.failedLoginCount).toBe(8)
    expect(row.lockedUntil).not.toBeNull()
    await expect(login({ email: person.email, password: PASSWORD }, {})).rejects.toMatchObject({
      code: 'ACCOUNT_LOCKED',
    })
  })
})

describe('reset and invitation links', () => {
  it('sets one password when the same link is submitted twice at once', async () => {
    const person = await employee()
    const raw = 'a-raw-token-from-the-email'
    await prisma.hrPasswordResetToken.create({
      data: {
        employeeId: person.id,
        tokenHash: hashToken(raw),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    })

    const results = await Promise.allSettled([
      resetPassword(raw, 'First-New-Password-1'),
      resetPassword(raw, 'Second-New-Password-2'),
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1)
  })
})

describe('password step-ups', () => {
  async function signedIn(role: HrRole) {
    const person = await employee({ role, passwordHash: await hashPassword(PASSWORD) })
    const { tokens } = await login({ email: person.email, password: PASSWORD }, {})
    return { ...person, token: tokens.accessToken }
  }

  it('the PAN and bank reveal: a wrong password is not retryable, and ten per 15 minutes', async () => {
    const admin = await signedIn(HrRole.ADMIN)
    const person = await employee()
    const reveal = (password: string) =>
      anon()
        .post(`/v1/hrms/employees/${person.id}/financial-details/reveal`)
        .set('authorization', `Bearer ${admin.token}`)
        .send({ password })

    for (let i = 0; i < 10; i++) {
      const miss = await reveal(WRONG)
      expect(miss.status).toBe(401)
      // Not UNAUTHORIZED: the web would read that as an expired token and send it twice.
      expect(miss.body.error.code).toBe('WRONG_PASSWORD')
    }
    expect((await reveal(PASSWORD)).status).toBe(429)
  })

  it("an employee's own bank details: the same budget", async () => {
    const person = await signedIn(HrRole.EMPLOYEE)
    const save = (currentPassword: string) =>
      anon()
        .patch('/v1/hrms/me/profile')
        .set('authorization', `Bearer ${person.token}`)
        .send({ currentPassword, bankName: 'Some Bank' })

    for (let i = 0; i < 10; i++) {
      const miss = await save(WRONG)
      expect(miss.status).toBe(401)
      expect(miss.body.error.code).toBe('WRONG_PASSWORD')
    }
    expect((await save(PASSWORD)).status).toBe(429)

    // Details that need no password still save.
    const personal = await anon()
      .patch('/v1/hrms/me/profile')
      .set('authorization', `Bearer ${person.token}`)
      .send({ phone: '+919876543210', address: '1 Main Road' })
    expect(personal.status).toBe(200)
    const row = await prisma.hrEmployee.findUniqueOrThrow({ where: { id: person.id } })
    expect(row.address).toBe('1 Main Road')
  })
})

describe('timesheet paid days', () => {
  it('count only the days someone was employed, as the payslip pays', async () => {
    // September 2025 has 22 working days; 15 to 30 September has 12.
    const joiner = await employee({ joiningDate: '2025-09-15' })
    const joined = await getMonthSummary(joiner.id, '2025-2026', 9)
    expect(joined.workingDays).toBe(22)
    expect(joined.paidDays).toBe(12)

    // Left on Friday 12 September: 1 to 12 September is 10 working days.
    const leaver = await employee()
    await prisma.hrEmployee.update({
      where: { id: leaver.id },
      data: { status: HrEmployeeStatus.RESIGNED, relievingDate: day('2025-09-12') },
    })
    expect((await getMonthSummary(leaver.id, '2025-2026', 9)).paidDays).toBe(10)
    // And nothing for the month after.
    expect((await getMonthSummary(leaver.id, '2025-2026', 10)).paidDays).toBe(0)
  })

  it('the timesheet report lists someone who left during the period', async () => {
    const stayer = await employee({ timesheet: true })
    const leaver = await employee({ timesheet: true })
    await prisma.hrEmployee.update({
      where: { id: leaver.id },
      data: { status: HrEmployeeStatus.RESIGNED, relievingDate: day('2025-09-12') },
    })
    const archived = await employee({ timesheet: true })
    await prisma.hrEmployee.update({ where: { id: archived.id }, data: { deletedAt: new Date() } })

    const html = (
      await generateReport({
        financialYear: '2025-2026',
        reportType: 'TIMESHEET',
        period: 'MONTHLY',
        month: 9,
      })
    ).toString()
    expect(html).toContain(stayer.employeeCode)
    expect(html).toContain(leaver.employeeCode)
    expect(html).not.toContain(archived.employeeCode)
  })
})

describe('holidays and leave days', () => {
  it('a holiday added inside a request takes its day off the request, and removing it puts it back', async () => {
    const person = await employee()
    const type = await prisma.hrLeaveType.create({
      data: { name: 'Casual leave', defaultAnnualDays: 12 },
      select: { id: true },
    })
    // Monday 21 to Friday 25 December 2026: five working days.
    const request = await createLeaveRequest(person.id, {
      leaveTypeId: type.id,
      startDate: day('2026-12-21'),
      endDate: day('2026-12-25'),
    })
    expect(request.days).toBe(5)

    const christmas = await createHoliday({ date: day('2026-12-25'), name: 'Christmas' })
    const after = await prisma.hrLeaveRequest.findUniqueOrThrow({ where: { id: request.id } })
    expect(after.days.toNumber()).toBe(4)

    await deleteHoliday(christmas.id)
    const back = await prisma.hrLeaveRequest.findUniqueOrThrow({ where: { id: request.id } })
    expect(back.days.toNumber()).toBe(5)
  })
})

describe('applying for leave', () => {
  it('two submits of the same dates at once make one request', async () => {
    const person = await employee()
    const type = await prisma.hrLeaveType.create({
      data: { name: 'Casual leave', defaultAnnualDays: 12 },
      select: { id: true },
    })
    const input = { leaveTypeId: type.id, startDate: day('2027-01-04'), endDate: day('2027-01-05') }

    const results = await Promise.allSettled([
      createLeaveRequest(person.id, input),
      createLeaveRequest(person.id, input),
      createLeaveRequest(person.id, input),
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(await prisma.hrLeaveRequest.count({ where: { employeeId: person.id } })).toBe(1)
  })
})
