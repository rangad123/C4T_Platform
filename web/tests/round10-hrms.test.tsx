/**
 * Run with `npx tsx --test tests/round10-hrms.test.tsx`.
 *
 * Round 10, hrms lane: refusals that opened the wrong tab, removes that
 * crashed on a second press, and failed reads that said "none".
 */
import { api, redirectOf, renderPage } from './page-harness'
import { ApiError } from '@/lib/api/types'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const refuse = (status: number, message: string) => () => {
  throw new ApiError(status, { error: { code: 'X', message } } as never)
}

beforeEach(() => api.reset())

test('deciding leave: a refusal comes back to the Leaves tab, not Basic details', async () => {
  const { decideLeaveRequest } = await import('@/app/hrms/admin/[id]/actions')
  const form = new FormData()
  form.set('financialYear', '2026-2027')
  form.set('requestId', 'r1')
  form.set('status', 'APPROVED')
  api.write = refuse(400, 'This request has already been decided')
  assert.equal(
    await redirectOf(() => decideLeaveRequest('e1', form)),
    '/admin/e1?section=leaves&fy=2026-2027&notice=refused&reason=This%20request%20has%20already%20been%20decided',
  )
})

test('salary: a rejected field comes back to the Salary tab', async () => {
  const { updateSalaryStructure } = await import('@/app/hrms/admin/[id]/actions')
  const form = new FormData()
  form.set('financialYear', '2026-2027')
  form.set('basic', '-1')
  api.write = refuse(422, 'Validation failed')
  assert.equal(
    await redirectOf(() => updateSalaryStructure('e1', form)),
    '/admin/e1?section=salary&fy=2026-2027&error=rejected',
  )
})

test('a second press of Remove is not a crash', async () => {
  const admin = await import('@/app/hrms/admin/[id]/actions')
  const holidays = await import('@/app/hrms/admin/holidays/actions')
  const employee = await import('@/app/hrms/employee/actions')
  api.write = refuse(404, 'Old salary record not found')

  assert.equal(
    await redirectOf(() => admin.deleteOldSalary('e1', 'o1', '2026-2027')),
    '/admin/e1?section=salary&fy=2026-2027',
  )
  assert.equal(
    await redirectOf(() => admin.deleteMonthlyDeduction('e1', 'd1', '2026-2027')),
    '/admin/e1?section=investments&fy=2026-2027',
  )
  assert.equal(
    await redirectOf(() => admin.removeEmployeeDocument('e1', 'doc1')),
    '/admin/e1?section=documents',
  )
  const year = new FormData()
  year.set('year', '2026')
  assert.equal(
    await redirectOf(() => holidays.deleteHoliday('h1', year)),
    '/admin/holidays?year=2026',
  )
  const month = new FormData()
  month.set('financialYear', '2026-2027')
  month.set('month', '12')
  assert.equal(
    await redirectOf(() => employee.deleteTimesheetEntry('t1', month)),
    '/employee/timesheet?fy=2026-2027&month=12',
  )

  // Any other refusal still says why.
  api.write = refuse(400, 'Something else')
  assert.equal(
    await redirectOf(() => admin.deleteOldSalary('e1', 'o1', '2026-2027')),
    '/admin/e1?section=salary&fy=2026-2027&notice=refused&reason=Something%20else',
  )
})

test('too many wrong passwords: says so instead of crashing', async () => {
  const { updateMyFinancialDetails } = await import('@/app/hrms/employee/actions')
  const { revealFinancialDetailsAction } = await import('@/app/hrms/admin/[id]/actions')
  api.write = refuse(429, 'Too many wrong passwords. Try again in 15 minutes.')
  const form = new FormData()
  form.set('currentPassword', 'x')
  form.set('bankName', 'Some Bank')
  assert.equal(
    await redirectOf(() => updateMyFinancialDetails(form)),
    '/employee?edit=financial&error=limited',
  )
  assert.deepEqual(await revealFinancialDetailsAction('e1', 'x'), {
    ok: false,
    message: 'Too many wrong passwords. Try again in 15 minutes.',
  })

  const { default: Details } = await import('@/app/hrms/employee/page')
  api.reply('hrms/me/profile', {
    employeeCode: 'E1',
    firstName: 'Hana',
    lastName: 'Ress',
    email: 'h@example.com',
    joiningDate: '2024-01-01',
    taxRegime: 'NEW',
    status: 'ACTIVE',
    financialDetails: { hasPan: false, hasBankDetails: false },
  })
  const searchParams = Promise.resolve({ edit: 'financial', error: 'limited' })
  const html = text(await renderPage(Details({ searchParams })))
  assert.match(html, /Too many wrong passwords. Try again in 15 minutes/)
})

test('payslips and leave: a failed read is not "none yet"', async () => {
  const { default: Payslips } = await import('@/app/hrms/employee/payslip/page')
  const failed = text(await renderPage(Payslips()))
  assert.match(failed, /Your payslips could not be loaded/)
  assert.doesNotMatch(failed, /No payslips yet/)
  api.reply('hrms/me/payslips', [])
  assert.match(text(await renderPage(Payslips())), /No payslips yet/)

  const { default: Leaves } = await import('@/app/hrms/employee/leaves/page')
  const props = { searchParams: Promise.resolve({ fy: '2026-2027' }) }
  const leaves = text(await renderPage(Leaves(props)))
  assert.match(leaves, /Your leave balance could not be loaded/)
  assert.match(leaves, /Your leave requests could not be loaded/)
  assert.doesNotMatch(leaves, /No leave requests yet/)

  const { LeavesTab } = await import('@/app/hrms/admin/[id]/LeavesTab')
  const tab = text(
    await renderPage(
      LeavesTab({
        employeeId: 'e1',
        detailPath: '/admin/e1',
        financialYear: '2026-2027',
        canDecide: true,
      }),
    ),
  )
  assert.match(tab, /The leave balance could not be loaded/)
  assert.match(tab, /The leave requests could not be loaded/)

  const { PayslipTab } = await import('@/app/hrms/admin/[id]/PayslipTab')
  const slips = text(
    await renderPage(
      PayslipTab({ employeeId: 'e1', detailPath: '/admin/e1', financialYear: '2026-2027' }),
    ),
  )
  assert.match(slips, /Payslips could not be loaded/)
  assert.doesNotMatch(slips, /No payslips generated for this year/)
})
