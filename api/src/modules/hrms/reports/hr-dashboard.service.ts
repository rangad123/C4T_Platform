import { HrEmployeeStatus, HrLeaveRequestStatus } from '@prisma/client'
import { prisma } from '../../../lib/prisma.js'
import { listHolidays } from '../leave/hr-holidays.service.js'
import { todayInIndia } from '../../../lib/hrms/hr-calendar.js'

export interface AdminDashboardStats {
  activeEmployees: number
  resignedThisMonth: number
  upcomingHolidaysThisMonth: { id: string; date: string; name: string }[]
  leavesAppliedThisMonth: number
  pendingLeaveApprovals: number
}

/**
 * Everything the Admin dashboard's KPI row and reminders panel need, in one
 * call rather than one route per number — the numbers are cheap counts and
 * one short list, not worth a network round trip each.
 */
export async function getAdminDashboardStats(): Promise<AdminDashboardStats> {
  const today = todayInIndia()
  const year = today.getUTCFullYear()
  const month = today.getUTCMonth()
  const startOfMonth = new Date(Date.UTC(year, month, 1))
  const startOfNextMonth = new Date(Date.UTC(year, month + 1, 1))
  // `createdAt` is a moment, not a date: the month starts at midnight in India,
  // which is 18:30 UTC the evening before. Counting from UTC midnight put a
  // request made at 2 a.m. on the 1st into the previous month.
  const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000
  const monthOpensAt = new Date(startOfMonth.getTime() - IST_OFFSET_MS)
  const nextMonthOpensAt = new Date(startOfNextMonth.getTime() - IST_OFFSET_MS)

  const [
    activeEmployees,
    resignedThisMonth,
    holidaysThisYear,
    leavesAppliedThisMonth,
    pendingLeaveApprovals,
  ] = await Promise.all([
    prisma.hrEmployee.count({
      where: { status: HrEmployeeStatus.ACTIVE, deletedAt: null },
    }),
    prisma.hrEmployee.count({
      where: {
        status: { in: [HrEmployeeStatus.RESIGNED, HrEmployeeStatus.TERMINATED] },
        relievingDate: { gte: startOfMonth, lt: startOfNextMonth },
        deletedAt: null,
      },
    }),
    listHolidays(year),
    // Deleted employees' requests are left out, as the Leaves screen leaves
    // them out, so the dashboard's pending count is the one that screen shows.
    prisma.hrLeaveRequest.count({
      where: {
        createdAt: { gte: monthOpensAt, lt: nextMonthOpensAt },
        employee: { deletedAt: null },
      },
    }),
    prisma.hrLeaveRequest.count({
      where: { status: HrLeaveRequestStatus.PENDING, employee: { deletedAt: null } },
    }),
  ])

  const upcomingHolidaysThisMonth = holidaysThisYear
    .filter((holiday) => holiday.date >= today && holiday.date < startOfNextMonth)
    .map((holiday) => ({ id: holiday.id, date: holiday.date.toISOString(), name: holiday.name }))

  return {
    activeEmployees,
    resignedThisMonth,
    upcomingHolidaysThisMonth,
    leavesAppliedThisMonth,
    pendingLeaveApprovals,
  }
}
