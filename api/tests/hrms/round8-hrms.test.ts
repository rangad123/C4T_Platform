import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as Storage from '../../src/lib/storage.js'

// Payslip generation renders a PDF in Chrome and stores it; neither is what
// these tests are about, so both are stubbed. Everything else is the real
// service against the test database.
vi.mock('../../src/lib/hrms/hr-pdf.js', () => ({
  renderHtmlToPdf: vi.fn(() => Promise.resolve(Buffer.from('%PDF-test'))),
}))
vi.mock('../../src/lib/storage.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Storage>()),
  putObject: vi.fn(() => Promise.resolve(undefined)),
  deleteObject: vi.fn(() => Promise.resolve(undefined)),
  createDownloadUrl: vi.fn(() => Promise.resolve('http://localhost/payslip.pdf')),
}))

import { HrEmployeeStatus, HrFileScope, HrLeaveRequestStatus, HrRole } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase } from '../helpers/fixtures.js'
import { BadRequestError, ForbiddenError } from '../../src/lib/errors.js'
import {
  createLeaveRequest,
  decideLeaveRequest,
  getBalances,
} from '../../src/modules/hrms/leave/hr-leaves.service.js'
import {
  attachDocument,
  deleteDocument,
} from '../../src/modules/hrms/documents/hr-documents.service.js'
import {
  generatePayslip,
  previewPayslipRun,
} from '../../src/modules/hrms/payroll/hr-payslip.service.js'
import {
  changeEmployeeStatus,
  updateEmployee,
} from '../../src/modules/hrms/employees/hr-employees.service.js'
import { getAdminDashboardStats } from '../../src/modules/hrms/reports/hr-dashboard.service.js'

let seq = 0
async function employee(input: { role?: HrRole; joiningDate?: string } = {}) {
  seq += 1
  return prisma.hrEmployee.create({
    data: {
      employeeCode: `R8-${seq}`,
      firstName: `Person${seq}`,
      lastName: 'Test',
      email: `r8-${seq}@test.local`,
      passwordHash: 'unused',
      role: input.role ?? HrRole.EMPLOYEE,
      joiningDate: new Date(input.joiningDate ?? '2024-01-01'),
    },
    select: { id: true },
  })
}

const leaveType = (name: string) =>
  prisma.hrLeaveType.create({ data: { name, defaultAnnualDays: 12 }, select: { id: true } })

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`)

beforeEach(async () => {
  await resetDatabase()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('deciding leave (owner decision 27)', () => {
  it('refuses an HR admin deciding their own request, and lets another admin decide it', async () => {
    const [adminA, adminB] = [
      await employee({ role: HrRole.ADMIN }),
      await employee({ role: HrRole.ADMIN }),
    ]
    const type = await leaveType('Sick leave')
    const request = await createLeaveRequest(adminA.id, {
      leaveTypeId: type.id,
      startDate: day('2026-06-01'),
      endDate: day('2026-06-02'),
    })

    for (const status of ['APPROVED', 'REJECTED'] as const) {
      await expect(
        decideLeaveRequest(adminA.id, request.id, adminA.id, status),
      ).rejects.toBeInstanceOf(ForbiddenError)
    }
    const untouched = await prisma.hrLeaveRequest.findUniqueOrThrow({ where: { id: request.id } })
    expect(untouched.status).toBe(HrLeaveRequestStatus.PENDING)

    const decided = await decideLeaveRequest(adminA.id, request.id, adminB.id, 'APPROVED')
    expect(decided.status).toBe('APPROVED')
    expect(decided.decidedBy?.id).toBe(adminB.id)
  })
})

describe('employee documents (owner decision 27)', () => {
  async function upload(uploadedById: string) {
    seq += 1
    return prisma.hrFile.create({
      data: {
        scope: HrFileScope.EMPLOYEE_DOCUMENT,
        storageKey: `hr-doc-${seq}`,
        originalName: 'cv.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 10,
        uploadedById,
        isComplete: true,
      },
      select: { id: true },
    })
  }

  it("does not let anyone re-attach a removed document's file", async () => {
    const [owner, other] = [await employee(), await employee()]
    const file = await upload(owner.id)
    const document = await attachDocument(owner.id, { kind: 'CV', fileId: file.id }, owner.id)

    await deleteDocument(owner.id, document.id)

    for (const who of [owner, other]) {
      await expect(
        attachDocument(who.id, { kind: 'CV', fileId: file.id }, who.id),
      ).rejects.toBeInstanceOf(BadRequestError)
    }
    expect(await prisma.hrEmployeeDocument.count()).toBe(0)
    expect(await prisma.hrFile.findUnique({ where: { id: file.id } })).toBeNull()
  })

  it("does not let one employee attach another's upload", async () => {
    const [owner, other] = [await employee(), await employee()]
    const file = await upload(owner.id)

    await expect(
      attachDocument(other.id, { kind: 'CV', fileId: file.id }, other.id),
    ).rejects.toBeInstanceOf(BadRequestError)
    expect(await prisma.hrEmployeeDocument.count()).toBe(0)
  })
})

describe('leave requests', () => {
  it('refuses a second request over a day that is already requested', async () => {
    const person = await employee()
    const [casual, sick] = [await leaveType('Casual leave'), await leaveType('Sick leave')]
    await createLeaveRequest(person.id, {
      leaveTypeId: casual.id,
      startDate: day('2026-06-01'),
      endDate: day('2026-06-05'),
    })

    await expect(
      createLeaveRequest(person.id, {
        leaveTypeId: sick.id,
        startDate: day('2026-06-05'),
        endDate: day('2026-06-08'),
      }),
    ).rejects.toThrow('already have a pending or approved leave request')

    // A cancelled one is out of the way.
    await prisma.hrLeaveRequest.updateMany({ data: { status: HrLeaveRequestStatus.CANCELLED } })
    await expect(
      createLeaveRequest(person.id, {
        leaveTypeId: sick.id,
        startDate: day('2026-06-05'),
        endDate: day('2026-06-08'),
      }),
    ).resolves.toMatchObject({ days: 2 })
  })

  it('keeps one request when the same one is sent twice at once', async () => {
    const person = await employee()
    const casual = await leaveType('Casual leave')
    for (const month of ['03', '04', '05']) {
      const input = {
        leaveTypeId: casual.id,
        startDate: day(`2026-${month}-09`),
        endDate: day(`2026-${month}-13`),
      }
      const results = await Promise.allSettled([
        createLeaveRequest(person.id, input),
        createLeaveRequest(person.id, input),
      ])
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    }
    expect(await prisma.hrLeaveRequest.count({ where: { employeeId: person.id } })).toBe(3)
  })

  it('counts the holidays of every year a long request runs through', async () => {
    const person = await employee()
    const type = await leaveType('Maternity leave')
    await prisma.hrHoliday.create({
      data: { year: 2027, date: day('2027-06-01'), name: 'Mid-range holiday' },
    })

    const request = await createLeaveRequest(person.id, {
      leaveTypeId: type.id,
      startDate: day('2026-12-28'),
      endDate: day('2028-01-07'),
    })

    // Every weekday from Mon 28 Dec 2026 to Fri 7 Jan 2028 is 270; 1 June 2027
    // (a Tuesday) is a holiday and is not a leave day.
    expect(request.days).toBe(269)
  })

  it('charges a request over 31 March to each year for its own days', async () => {
    const person = await employee()
    const type = await leaveType('Sick leave')
    // Monday 29 March to Friday 2 April 2027: three days in 2026-2027, two in 2027-2028.
    await prisma.hrLeaveRequest.create({
      data: {
        employeeId: person.id,
        leaveTypeId: type.id,
        startDate: day('2027-03-29'),
        endDate: day('2027-04-02'),
        days: 5,
        status: HrLeaveRequestStatus.APPROVED,
      },
    })

    const used = async (fy: string) =>
      (await getBalances(person.id, fy)).find((row) => row.leaveType.id === type.id)?.used
    expect(await used('2026-2027')).toBe(3)
    expect(await used('2027-2028')).toBe(2)
  })
})

describe('payslips', () => {
  it('does not pay approved unpaid leave', async () => {
    const [admin, person] = [await employee({ role: HrRole.ADMIN }), await employee()]
    const unpaid = await leaveType('Unpaid leave')
    await prisma.hrSalaryStructure.create({
      data: { employeeId: person.id, financialYear: '2025-2026', basic: 252000 },
    })
    // Monday 9 and Tuesday 10 June 2025. June 2025 has 21 working days.
    await prisma.hrLeaveRequest.create({
      data: {
        employeeId: person.id,
        leaveTypeId: unpaid.id,
        startDate: day('2025-06-09'),
        endDate: day('2025-06-10'),
        days: 2,
        status: HrLeaveRequestStatus.APPROVED,
      },
    })

    const payslip = await generatePayslip(person.id, '2025-2026', 6, admin.id)

    expect(payslip.snapshot.earnings.workingDaysInMonth).toBe(21)
    expect(payslip.snapshot.earnings.workingDaysPaid).toBe(19)
    expect(payslip.snapshot.earnings.basicMonthly).toBeCloseTo(19000, 2)
  })

  it("puts someone who left during the month in that month's run", async () => {
    const leaver = await employee({ joiningDate: '2024-01-01' })
    await prisma.hrEmployee.update({
      where: { id: leaver.id },
      data: { status: HrEmployeeStatus.RESIGNED, relievingDate: day('2026-11-15') },
    })
    const longGone = await employee({ joiningDate: '2024-01-01' })
    await prisma.hrEmployee.update({
      where: { id: longGone.id },
      data: { status: HrEmployeeStatus.RESIGNED, relievingDate: day('2026-08-31') },
    })

    const ids = (await previewPayslipRun('2026-2027', 11)).map((row) => row.id)
    expect(ids).toContain(leaver.id)
    expect(ids).not.toContain(longGone.id)
  })
})

describe('employment dates', () => {
  it("records today in India as the last day when none is given, not the server's UTC date", async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    // 01:30 on 1 January 2027 in India, still 31 December in UTC.
    vi.setSystemTime(new Date('2026-12-31T20:00:00.000Z'))
    const person = await employee()

    await changeEmployeeStatus(person.id, HrEmployeeStatus.RESIGNED)

    const row = await prisma.hrEmployee.findUniqueOrThrow({ where: { id: person.id } })
    expect(row.relievingDate?.toISOString().slice(0, 10)).toBe('2027-01-01')
  })

  it('refuses a relieving date before the joining date, however it is set', async () => {
    const person = await employee({ joiningDate: '2026-06-01' })
    await expect(
      changeEmployeeStatus(person.id, HrEmployeeStatus.RESIGNED, day('2026-05-01')),
    ).rejects.toThrow('cannot be before the joining date')

    await prisma.hrEmployee.update({
      where: { id: person.id },
      data: { relievingDate: day('2026-09-30') },
    })
    await expect(updateEmployee(person.id, { joiningDate: day('2026-10-01') })).rejects.toThrow(
      'cannot be before the joining date',
    )
  })
})

describe('admin dashboard', () => {
  it("counts this month's requests by India's calendar and leaves out deleted employees", async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-15T06:00:00.000Z'))
    const [person, deleted] = [await employee(), await employee()]
    const type = await leaveType('Sick leave')
    const request = (employeeId: string, createdAt: string, startDate: string) =>
      prisma.hrLeaveRequest.create({
        data: {
          employeeId,
          leaveTypeId: type.id,
          startDate: day(startDate),
          endDate: day(startDate),
          days: 1,
          createdAt: new Date(createdAt),
        },
      })
    // 01:30 on 1 December in India: December's.
    await request(person.id, '2026-11-30T20:00:00.000Z', '2026-12-21')
    // 23:30 on 30 November in India: November's.
    await request(person.id, '2026-11-30T18:00:00.000Z', '2026-12-22')
    await request(deleted.id, '2026-12-10T06:00:00.000Z', '2026-12-23')
    await prisma.hrEmployee.update({ where: { id: deleted.id }, data: { deletedAt: new Date() } })

    const stats = await getAdminDashboardStats()
    expect(stats.leavesAppliedThisMonth).toBe(1)
    expect(stats.pendingLeaveApprovals).toBe(2)
  })
})
