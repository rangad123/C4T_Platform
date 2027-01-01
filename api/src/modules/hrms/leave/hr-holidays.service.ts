import { prisma } from '../../../lib/prisma.js'
import { ConflictError, NotFoundError } from '../../../lib/errors.js'
import { countWorkingDays } from '../../../lib/hrms/hr-calendar.js'
import type { CreateHolidayInput } from './hr-holidays.schema.js'

const holidaySelect = { id: true, year: true, date: true, name: true }

export async function listHolidays(year: number) {
  return prisma.hrHoliday.findMany({
    where: { year },
    select: holidaySelect,
    orderBy: { date: 'asc' },
  })
}

/** For hr-calendar.ts callers that need holiday dates across a range spanning two calendar years. */
export async function listHolidayDatesForYears(years: readonly number[]) {
  const rows = await prisma.hrHoliday.findMany({
    where: { year: { in: [...years] } },
    select: { date: true },
  })
  return rows.map((row) => row.date)
}

/**
 * Duplicate-safe at the DATABASE level (`@@unique([year, date])`), not just
 * checked here first — the direct fix for "prevent duplicate holidays for
 * the same date." `year` is always derived from `date`, never trusted from
 * the client, so the two can never disagree.
 */
export async function createHoliday(input: CreateHolidayInput) {
  const year = input.date.getUTCFullYear()
  let holiday
  try {
    holiday = await prisma.hrHoliday.create({
      data: { year, date: input.date, name: input.name },
      select: holidaySelect,
    })
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002') {
      throw new ConflictError('A holiday is already recorded for this date')
    }
    throw error
  }
  await recountLeaveOver(holiday.date)
  return holiday
}

export async function deleteHoliday(id: string): Promise<void> {
  const existing = await prisma.hrHoliday.findUnique({ where: { id }, select: { date: true } })
  if (!existing) throw new NotFoundError('Holiday')
  await prisma.hrHoliday.delete({ where: { id } })
  await recountLeaveOver(existing.date)
}

/**
 * A leave request's `days` is counted when it is made. A holiday added or
 * removed later inside it changes how many working days it takes, so they are
 * counted again. Without this, someone who applied for 22 to 26 December
 * before HR added Christmas was charged 5 days on their balance while the
 * timesheet and payslip, which count from the dates, saw 4.
 */
async function recountLeaveOver(date: Date): Promise<void> {
  const requests = await prisma.hrLeaveRequest.findMany({
    where: { startDate: { lte: date }, endDate: { gte: date } },
    select: { id: true, startDate: true, endDate: true, days: true },
  })
  if (requests.length === 0) return
  const years: number[] = []
  const first = Math.min(...requests.map((r) => r.startDate.getUTCFullYear()))
  const last = Math.max(...requests.map((r) => r.endDate.getUTCFullYear()))
  for (let y = first; y <= last; y++) years.push(y)
  const holidayDates = await listHolidayDatesForYears(years)
  for (const request of requests) {
    const days = countWorkingDays(request.startDate, request.endDate, holidayDates)
    if (days !== request.days.toNumber()) {
      await prisma.hrLeaveRequest.update({ where: { id: request.id }, data: { days } })
    }
  }
}
