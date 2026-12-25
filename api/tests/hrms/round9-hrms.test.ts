import { beforeEach, describe, expect, it, vi } from 'vitest'
import type * as Storage from '../../src/lib/storage.js'

// No PDF render or storage write is reached by these tests, but generation
// imports both; stub them as round 8 does.
vi.mock('../../src/lib/hrms/hr-pdf.js', () => ({
  renderHtmlToPdf: vi.fn(() => Promise.resolve(Buffer.from('%PDF-test'))),
}))
vi.mock('../../src/lib/storage.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Storage>()),
  putObject: vi.fn(() => Promise.resolve(undefined)),
  deleteObject: vi.fn(() => Promise.resolve(undefined)),
  createDownloadUrl: vi.fn(() => Promise.resolve('http://localhost/payslip.pdf')),
}))

import { HrEmployeeStatus, HrRole } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { resetDatabase } from '../helpers/fixtures.js'
import { login } from '../../src/modules/hrms/auth/hr-auth.service.js'
import { generatePayslip } from '../../src/modules/hrms/payroll/hr-payslip.service.js'
import { updateEmployee } from '../../src/modules/hrms/employees/hr-employees.service.js'
import { updateEmployeeSchema } from '../../src/modules/hrms/employees/hr-employees.schema.js'

/** Round 9, pages lane: HRMS sign-in refusals, payslips, and the employment form. */

let seq = 0
async function employee(input: { role?: HrRole; passwordHash?: string } = {}) {
  seq += 1
  return prisma.hrEmployee.create({
    data: {
      employeeCode: `R9-${seq}`,
      firstName: `Person${seq}`,
      lastName: 'Test',
      email: `r9-${seq}@test.local`,
      passwordHash: input.passwordHash ?? 'unused',
      role: input.role ?? HrRole.EMPLOYEE,
      joiningDate: new Date('2024-01-01'),
    },
    select: { id: true, email: true },
  })
}

beforeEach(async () => {
  await resetDatabase()
})

describe('signing in', () => {
  const PASSWORD = 'Right-Password-2026'

  it('says "locked" to a locked account and "no longer active" to a former employee', async () => {
    const passwordHash = await hashPassword(PASSWORD)
    const locked = await employee({ passwordHash })
    await prisma.hrEmployee.update({
      where: { id: locked.id },
      data: { lockedUntil: new Date(Date.now() + 10 * 60 * 1000) },
    })
    const leaver = await employee({ passwordHash })
    await prisma.hrEmployee.update({
      where: { id: leaver.id },
      data: { status: HrEmployeeStatus.RESIGNED, relievingDate: new Date('2026-11-30') },
    })

    // The web form maps these codes (lower-cased) to its own sentences.
    await expect(login({ email: locked.email, password: PASSWORD }, {})).rejects.toMatchObject({
      statusCode: 403,
      code: 'ACCOUNT_LOCKED',
    })
    await expect(login({ email: leaver.email, password: PASSWORD }, {})).rejects.toMatchObject({
      statusCode: 403,
      code: 'ACCOUNT_UNAVAILABLE',
    })
  })
})

describe('payslips', () => {
  it('refuses a month that has not started, and leaves no tax rows behind', async () => {
    const [admin, person] = [await employee({ role: HrRole.ADMIN }), await employee()]
    await prisma.hrSalaryStructure.create({
      data: { employeeId: person.id, financialYear: '2030-2031', basic: 252000 },
    })

    // February 2031: years away, so no part of it has been worked.
    await expect(generatePayslip(person.id, '2030-2031', 2, admin.id)).rejects.toThrow(
      /has not started yet/,
    )
    expect(await prisma.hrPayslip.count()).toBe(0)
    expect(await prisma.hrMonthlyTaxDeduction.count({ where: { employeeId: person.id } })).toBe(0)
  })
})

describe('editing employment', () => {
  it('can clear the account manager and the designation', async () => {
    const [manager, person] = [await employee(), await employee()]
    const designation = await prisma.hrDesignation.create({
      data: { name: 'QA engineer' },
      select: { id: true },
    })
    await prisma.hrEmployee.update({
      where: { id: person.id },
      data: { reportsToId: manager.id, designationId: designation.id },
    })

    // What the route does with the form's body: validate, then update.
    await updateEmployee(
      person.id,
      updateEmployeeSchema.parse({ reportsToId: null, designationId: null }),
    )

    const after = await prisma.hrEmployee.findUniqueOrThrow({ where: { id: person.id } })
    expect(after.reportsToId).toBeNull()
    expect(after.designationId).toBeNull()
  })
})
