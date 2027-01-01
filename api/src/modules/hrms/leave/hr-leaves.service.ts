import { type Prisma, HrLeaveRequestStatus } from '@prisma/client'
import { prisma } from '../../../lib/prisma.js'
import { BadRequestError, ForbiddenError, NotFoundError } from '../../../lib/errors.js'
import { countWorkingDays, todayInIndia } from '../../../lib/hrms/hr-calendar.js'
import { accruesMonthly, creditsEarned, daysEarned } from '../../../lib/hrms/hr-leave-accrual.js'
import { hasOtherAdministrator } from '../employees/hr-employees.service.js'
import { listHolidayDatesForYears } from './hr-holidays.service.js'
import { parseFinancialYear } from '../../../lib/hrms/financial-year.js'
import { searchTerms } from '../../../lib/search.js'
import { buildMeta, toSkipTake } from '../../../lib/pagination.js'
import type { CreateLeaveRequestInput, ListAllLeaveRequestsQuery } from './hr-leaves.schema.js'

function toNumber(value: Prisma.Decimal): number {
  return value.toNumber()
}

const requestSelect = {
  id: true,
  startDate: true,
  endDate: true,
  days: true,
  reason: true,
  status: true,
  decidedAt: true,
  createdAt: true,
  leaveType: { select: { id: true, name: true } },
  decidedBy: { select: { id: true, firstName: true, lastName: true } },
} satisfies Prisma.HrLeaveRequestSelect

function toPublicRequest(row: Prisma.HrLeaveRequestGetPayload<{ select: typeof requestSelect }>) {
  return { ...row, days: toNumber(row.days) }
}

const adminRequestSelect = {
  ...requestSelect,
  employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
} satisfies Prisma.HrLeaveRequestSelect

/**
 * Every employee's requests — the admin's Leaves screen.
 *
 * Former staff are left in on purpose. Someone who resigned last month can
 * still have a request from before they went that was never decided, and
 * hiding it would leave an approval nobody could find.
 *
 * Newest first. The screen opens on the Pending filter, so "what needs
 * deciding" is what the default view already is; the total of undecided
 * requests comes back in `meta.pending` whatever the filter, so the count
 * stays honest when someone is looking at Approved or All.
 */
export async function listAllRequests(query: ListAllLeaveRequestsQuery) {
  const terms = searchTerms(query.search)
  const where: Prisma.HrLeaveRequestWhereInput = {
    employee: { deletedAt: null },
    ...(query.status ? { status: query.status } : {}),
    ...(terms.length > 0
      ? {
          AND: terms.map((term) => ({
            employee: {
              OR: [
                { firstName: { contains: term, mode: 'insensitive' as const } },
                { lastName: { contains: term, mode: 'insensitive' as const } },
                { employeeCode: { contains: term, mode: 'insensitive' as const } },
                { email: { contains: term, mode: 'insensitive' as const } },
              ],
            },
          })),
        }
      : {}),
  }

  const [items, total, pending] = await Promise.all([
    prisma.hrLeaveRequest.findMany({
      where,
      select: adminRequestSelect,
      orderBy: { createdAt: 'desc' },
      ...toSkipTake(query),
    }),
    prisma.hrLeaveRequest.count({ where }),
    prisma.hrLeaveRequest.count({
      where: { status: HrLeaveRequestStatus.PENDING, employee: { deletedAt: null } },
    }),
  ])

  return {
    items: items.map((row) => ({ ...row, days: toNumber(row.days) })),
    meta: { ...buildMeta(query, total), pending },
  }
}

/**
 * What an employee has earned, used and has left of each leave type for a year.
 *
 * Leave is EARNED, not handed out: a type's yearly days are credited in twelve
 * monthly instalments (see `hr-leave-accrual.ts`), so `allocated` is what has
 * been earned so far, and `annualDays` is the full-year figure it builds toward.
 * The field keeps its old name because the screens that read it already use it.
 *
 * A balance row an administrator has set for the year is a fixed allocation and
 * wins outright: it is how HR grants something outside the monthly rule, and
 * it does not accrue.
 */
export async function getBalances(employeeId: string, financialYear: string) {
  const leaveTypes = await prisma.hrLeaveType.findMany({
    where: { isActive: true },
    select: { id: true, name: true, defaultAnnualDays: true },
    orderBy: { name: 'asc' },
  })

  const employee = await prisma.hrEmployee.findFirst({
    where: { id: employeeId, deletedAt: null },
    select: { joiningDate: true, relievingDate: true },
  })
  if (!employee) throw new NotFoundError('Employee')
  const credits = creditsEarned(financialYear, todayInIndia(), employee)

  const { startYear, endYear } = parseFinancialYear(financialYear)
  const yearStart = new Date(Date.UTC(startYear, 3, 1))
  const yearEnd = new Date(Date.UTC(endYear, 2, 31))

  const [balanceRows, approvedRows] = await Promise.all([
    prisma.hrLeaveBalance.findMany({
      where: { employeeId, financialYear, leaveTypeId: { in: leaveTypes.map((t) => t.id) } },
      select: { leaveTypeId: true, allocated: true },
    }),
    prisma.hrLeaveRequest.findMany({
      where: {
        employeeId,
        status: HrLeaveRequestStatus.APPROVED,
        startDate: { lte: yearEnd },
        endDate: { gte: yearStart },
      },
      select: { leaveTypeId: true, days: true, startDate: true, endDate: true },
    }),
  ])

  const allocatedByType = new Map(
    balanceRows.map((row) => [row.leaveTypeId, toNumber(row.allocated)]),
  )
  // A request that runs over 31 March counts each day in the year it falls
  // in: 30 March to 2 April is two days of the old year and two of the new,
  // not four of the old. Only those requests need the holiday list.
  const straddles = (row: { startDate: Date; endDate: Date }) =>
    row.startDate < yearStart || row.endDate > yearEnd
  const holidayDates = approvedRows.some(straddles)
    ? await listHolidayDatesForYears([startYear - 1, startYear, endYear, endYear + 1])
    : []

  // "Used" is computed from approved requests, never a stored running total —
  // see the schema's own doc comment on HrLeaveBalance.
  const usedByType = new Map<string, number>()
  for (const row of approvedRows) {
    const days = straddles(row)
      ? countWorkingDays(
          row.startDate > yearStart ? row.startDate : yearStart,
          row.endDate < yearEnd ? row.endDate : yearEnd,
          holidayDates,
        )
      : toNumber(row.days)
    usedByType.set(row.leaveTypeId, (usedByType.get(row.leaveTypeId) ?? 0) + days)
  }

  return leaveTypes.map((type) => {
    const fixed = allocatedByType.get(type.id)
    const accrues = fixed === undefined && accruesMonthly(type.name)
    const allocated =
      fixed ?? (accrues ? daysEarned(type.defaultAnnualDays, credits) : type.defaultAnnualDays)
    const used = usedByType.get(type.id) ?? 0
    return {
      leaveType: { id: type.id, name: type.name },
      allocated,
      annualDays: fixed ?? type.defaultAnnualDays,
      accruesMonthly: accrues,
      used,
      remaining: Math.round((allocated - used) * 100) / 100,
    }
  })
}

export async function listRequests(employeeId: string) {
  const rows = await prisma.hrLeaveRequest.findMany({
    where: { employeeId },
    select: requestSelect,
    orderBy: { startDate: 'desc' },
  })
  return rows.map(toPublicRequest)
}

async function computeDays(startDate: Date, endDate: Date): Promise<number> {
  // Every year the range touches, not only its first and last: a range from
  // December 2026 to January 2028 also runs through 2027's holidays.
  const years: number[] = []
  for (let y = startDate.getUTCFullYear(); y <= endDate.getUTCFullYear(); y++) years.push(y)
  const holidayDates = await listHolidayDatesForYears(years)
  return countWorkingDays(startDate, endDate, holidayDates)
}

export async function createLeaveRequest(employeeId: string, input: CreateLeaveRequestInput) {
  const leaveType = await prisma.hrLeaveType.findFirst({
    where: { id: input.leaveTypeId, isActive: true },
    select: { id: true },
  })
  if (!leaveType) throw new NotFoundError('Leave type')

  const { joiningDate, relievingDate } = await prisma.hrEmployee.findUniqueOrThrow({
    where: { id: employeeId },
    select: { joiningDate: true, relievingDate: true },
  })
  if (input.startDate < joiningDate) {
    throw new BadRequestError(
      `Leave cannot be requested for days before you joined (${joiningDate.toISOString().slice(0, 10)})`,
    )
  }
  if (relievingDate && input.endDate > relievingDate) {
    throw new BadRequestError(
      `Leave cannot be requested for days after your last day (${relievingDate.toISOString().slice(0, 10)})`,
    )
  }

  const days = await computeDays(input.startDate, input.endDate)
  if (days <= 0) {
    throw new BadRequestError('That date range has no working days to request leave for')
  }

  // A day can only be taken off once. Two requests over the same day (a
  // double-click, or casual leave and then sick leave for the same week) were
  // both approvable, and each then counted against the balance and, for
  // unpaid leave, against pay. The check and the insert are one step under a
  // per-employee lock, or two submits at once both see no overlap.
  const row = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`hr-leave:${employeeId}`}))`
    const overlapping = await tx.hrLeaveRequest.findFirst({
      where: {
        employeeId,
        status: { in: [HrLeaveRequestStatus.PENDING, HrLeaveRequestStatus.APPROVED] },
        startDate: { lte: input.endDate },
        endDate: { gte: input.startDate },
      },
      select: { id: true },
    })
    if (overlapping) {
      throw new BadRequestError(
        'You already have a pending or approved leave request for some of these dates. Cancel it first, or choose other dates.',
      )
    }
    return tx.hrLeaveRequest.create({
      data: {
        employeeId,
        leaveTypeId: input.leaveTypeId,
        startDate: input.startDate,
        endDate: input.endDate,
        days,
        reason: input.reason ?? null,
        status: HrLeaveRequestStatus.PENDING,
      },
      select: requestSelect,
    })
  })
  return toPublicRequest(row)
}

/**
 * The employee's own cancel. Approved leave only before it starts (owner decision, round 8
 * question 20): cancelling puts the days back in the balance and turns unpaid days back into paid
 * ones on the timesheet and a regenerated payslip, so leave already taken is HR's to cancel
 * (`cancelLeaveRequestAsHr`). A request nobody has decided can always be withdrawn.
 */
export async function cancelLeaveRequest(employeeId: string, id: string) {
  const existing = await prisma.hrLeaveRequest.findUnique({
    where: { id },
    select: { id: true, employeeId: true, status: true, startDate: true },
  })
  // Someone else's request answers like a missing one, as `decideLeaveRequest`
  // does: a 403 would confirm the id exists.
  if (existing?.employeeId !== employeeId) throw new NotFoundError('Leave request')
  assertCancellable(existing.status)
  if (existing.status === HrLeaveRequestStatus.APPROVED && existing.startDate <= todayInIndia()) {
    throw new BadRequestError('This leave has already started. Ask HR to cancel it.')
  }
  return markCancelled(id, existing.status)
}

/** HR cancels an employee's pending or approved leave, past ones included; their own only as the sole administrator. */
export async function cancelLeaveRequestAsHr(
  employeeId: string,
  id: string,
  cancelledById: string,
) {
  const existing = await prisma.hrLeaveRequest.findUnique({
    where: { id },
    select: { id: true, employeeId: true, status: true },
  })
  if (existing?.employeeId !== employeeId) throw new NotFoundError('Leave request')
  // As with deciding: another administrator does it, unless there is none.
  if (cancelledById === employeeId && (await hasOtherAdministrator(employeeId))) {
    throw new ForbiddenError('Another HR administrator must cancel your own leave')
  }
  assertCancellable(existing.status)
  return markCancelled(id, existing.status)
}

function assertCancellable(status: HrLeaveRequestStatus): void {
  if (status === HrLeaveRequestStatus.REJECTED || status === HrLeaveRequestStatus.CANCELLED) {
    throw new BadRequestError('This request can no longer be cancelled')
  }
}

/** Conditional on the status just read, so a decision landing meanwhile is not overwritten. */
async function markCancelled(id: string, from: HrLeaveRequestStatus) {
  const { count } = await prisma.hrLeaveRequest.updateMany({
    where: { id, status: from },
    data: { status: HrLeaveRequestStatus.CANCELLED },
  })
  if (count === 0)
    throw new BadRequestError('This request changed meanwhile. Reload and try again.')
  const row = await prisma.hrLeaveRequest.findUniqueOrThrow({
    where: { id },
    select: requestSelect,
  })
  return toPublicRequest(row)
}

export async function decideLeaveRequest(
  employeeId: string,
  requestId: string,
  decidedById: string,
  status: 'APPROVED' | 'REJECTED',
) {
  const existing = await prisma.hrLeaveRequest.findUnique({
    where: { id: requestId },
    select: { id: true, employeeId: true, status: true },
  })
  if (existing?.employeeId !== employeeId) throw new NotFoundError('Leave request')
  // Nobody decides their own leave, an HR administrator included. The one
  // exception: a sole administrator may approve theirs, or it would wait for ever.
  if (decidedById === employeeId) {
    if (await hasOtherAdministrator(employeeId)) {
      throw new ForbiddenError('Another HR administrator must decide your own leave request')
    }
    if (status !== 'APPROVED') {
      throw new ForbiddenError(
        'You cannot reject your own leave request. Cancel it from your own Leaves page instead.',
      )
    }
  }
  if (existing.status !== HrLeaveRequestStatus.PENDING) {
    throw new BadRequestError('This request has already been decided')
  }

  // Conditional on still being pending, so two administrators deciding at the
  // same moment cannot both win and leave the second one's answer standing.
  const { count } = await prisma.hrLeaveRequest.updateMany({
    where: { id: requestId, status: HrLeaveRequestStatus.PENDING },
    data: { status, decidedById, decidedAt: new Date() },
  })
  if (count === 0) throw new BadRequestError('This request has already been decided')

  const row = await prisma.hrLeaveRequest.findUniqueOrThrow({
    where: { id: requestId },
    select: requestSelect,
  })
  return toPublicRequest(row)
}
