import { Router } from 'express'
import {
  AssignmentStatus,
  ProjectStatus,
  BugStatus,
  BugSeverity,
  TesterStatus,
  OrganisationStatus,
  Role,
  TransactionType,
  LeadStatus,
} from '@prisma/client'
import { prisma } from '../../lib/prisma.js'
import { authenticate } from '../../middleware/authenticate.js'
import { requirePermission, isAdminSide, hasPermission } from '../../middleware/authorize.js'
import { PERMISSIONS } from '../../config/permissions.js'
import { visibilityFilter } from '../projects/projects.service.js'
import { bugScope, isScopedSubAdmin, projectScope } from '../../lib/access/scopes.js'
import { OPEN_BUG_STATUSES } from '../bugs/bugs.schema.js'
import { categoryFilter, owedByCurrency } from '../transactions/transactions.routes.js'

/**
 * §2.2 — the centralised Admin dashboard summary, plus lighter per-role
 * dashboards for the Customer and Tester portals.
 */
export const statsRouter = Router()

statsRouter.use(authenticate)

/**
 * `groupBy(['currency'], ...)` rows → `[{ currency, amountMinor }]` — one
 * entry per currency actually present, never a cross-currency sum. Shared by
 * every money aggregate in this file: summing amountMinor across rows in
 * different currencies and stamping one symbol on the result would produce a
 * number that is not a real amount in any currency.
 */
const byCurrency = (rows: { currency: string; _sum: { amountMinor: bigint | null } }[]) =>
  rows.map((r) => ({ currency: r.currency, amountMinor: (r._sum.amountMinor ?? 0n).toString() }))

type PayoutSums = {
  currency: string
  _sum: { amountMinor: bigint | null; tdsAmountMinor: bigint | null }
}[]

/**
 * What actually reached testers: a payout's amount is the whole sum that left
 * the wallet, and the TDS inside it went to the government, not to the tester.
 */
const paidToTesters = (rows: PayoutSums) =>
  rows.map((r) => {
    const net = (r._sum.amountMinor ?? 0n) - (r._sum.tdsAmountMinor ?? 0n)
    return { currency: r.currency, amountMinor: (net > 0n ? net : 0n).toString() }
  })

/** Tax withheld from payouts and paid to the government on testers' behalf. */
const tdsDeducted = (rows: PayoutSums) =>
  rows
    .filter((r) => (r._sum.tdsAmountMinor ?? 0n) > 0n)
    .map((r) => ({ currency: r.currency, amountMinor: (r._sum.tdsAmountMinor ?? 0n).toString() }))

statsRouter.get('/admin', requirePermission(PERMISSIONS.STATS_READ), async (req, res) => {
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
  // A sub-admin can hold STATS_READ (a dashboard-wide grant) without also
  // holding LEAD_READ -- leads are omitted from the response rather than
  // returned as a row of zeros, which would misreport "no leads" instead of
  // "not permitted to see leads". Mirrors the pre-existing web-side check in
  // the old dashboard page, just moved server-side.
  const canReadLeads = hasPermission(req.user!, PERMISSIONS.LEAD_READ)
  // Same for money: the ledger totals are `transaction.read`, which the
  // Transactions pages themselves require.
  // A Sub-Admin held to their assigned projects gets no platform-wide money:
  // the Transactions pages narrow them the same way.
  const canReadMoney =
    hasPermission(req.user!, PERMISSIONS.TRANSACTION_READ) && !isScopedSubAdmin(req.user!)
  // Project and bug counts follow the caller's own lists, so the dashboard
  // never counts what their Projects and Bugs pages would not show.
  const projects = { AND: [{ deletedAt: null }, projectScope(req.user!)] }
  const bugs = { AND: [{ deletedAt: null }, bugScope(req.user!)] }

  const [
    projectsByStatus,
    bugsByStatus,
    bugsBySeverity,
    testersByStatus,
    orgsByStatus,
    usersByRole,
    openCritical,
    newBugs30d,
    newProjects30d,
    revenue,
    payouts,
    leadsByStatus,
    paidOutIndian,
    paidOutInternational,
    owed,
  ] = await Promise.all([
    prisma.project.groupBy({ by: ['status'], where: projects, _count: true }),
    prisma.bug.groupBy({ by: ['status'], where: bugs, _count: true }),
    prisma.bug.groupBy({ by: ['severity'], where: bugs, _count: true }),
    // Same pool as the Testers list: a profile left behind by a role change is not a tester.
    prisma.testerProfile.groupBy({
      by: ['status'],
      where: { user: { role: Role.TESTER } },
      _count: true,
    }),
    prisma.organisation.groupBy({ by: ['status'], where: { deletedAt: null }, _count: true }),
    prisma.user.groupBy({ by: ['role'], where: { deletedAt: null }, _count: true }),
    prisma.bug.count({
      where: {
        ...bugs,
        severity: BugSeverity.CRITICAL,
        status: { in: OPEN_BUG_STATUSES },
      },
    }),
    prisma.bug.count({ where: { ...bugs, createdAt: { gte: thirtyDaysAgo } } }),
    prisma.project.count({ where: { ...projects, createdAt: { gte: thirtyDaysAgo } } }),
    // Grouped by currency throughout this block — see the matching note on the
    // Transactions list endpoint: summing rupees and dollars as one number and
    // stamping one symbol on it would not be a real amount in either.
    prisma.transaction.groupBy({
      by: ['currency'],
      where: { type: TransactionType.CUSTOMER_PAYMENT },
      _sum: { amountMinor: true },
    }),
    prisma.transaction.groupBy({
      by: ['currency'],
      where: { type: TransactionType.TESTER_PAYOUT },
      _sum: { amountMinor: true, tdsAmountMinor: true },
    }),
    canReadLeads
      ? prisma.lead.groupBy({
          by: ['status'],
          where: { status: { not: LeadStatus.SPAM } },
          _count: true,
        })
      : Promise.resolve(null),
    // Payouts only. These used to sum earnings AND payouts together, so a
    // credit not yet paid out showed up under "paid".
    prisma.transaction.groupBy({
      by: ['currency'],
      where: { type: TransactionType.TESTER_PAYOUT, ...categoryFilter('indian') },
      _sum: { amountMinor: true, tdsAmountMinor: true },
    }),
    prisma.transaction.groupBy({
      by: ['currency'],
      where: { type: TransactionType.TESTER_PAYOUT, ...categoryFilter('international') },
      _sum: { amountMinor: true, tdsAmountMinor: true },
    }),
    owedByCurrency(),
  ])

  const tally = <T extends string>(
    rows: ({ _count: number } & Record<string, unknown>)[],
    key: string,
    all: readonly T[],
  ): Record<T, number> => {
    const out = Object.fromEntries(all.map((k) => [k, 0])) as Record<T, number>
    for (const row of rows) out[row[key] as T] = row._count
    return out
  }

  res.json({
    data: {
      projects: {
        byStatus: tally(projectsByStatus, 'status', Object.values(ProjectStatus)),
        newLast30Days: newProjects30d,
      },
      bugs: {
        byStatus: tally(bugsByStatus, 'status', Object.values(BugStatus)),
        bySeverity: tally(bugsBySeverity, 'severity', Object.values(BugSeverity)),
        openCritical,
        newLast30Days: newBugs30d,
      },
      testers: { byStatus: tally(testersByStatus, 'status', Object.values(TesterStatus)) },
      organisations: { byStatus: tally(orgsByStatus, 'status', Object.values(OrganisationStatus)) },
      users: { byRole: tally(usersByRole, 'role', Object.values(Role)) },
      leads: leadsByStatus
        ? tally(
            leadsByStatus,
            'status',
            Object.values(LeadStatus).filter((s) => s !== LeadStatus.SPAM),
          )
        : null,
      finance: canReadMoney
        ? {
            collected: byCurrency(revenue),
            paidOut: paidToTesters(payouts),
          }
        : null,
      payouts: canReadMoney
        ? {
            paidOut: {
              indian: paidToTesters(paidOutIndian),
              international: paidToTesters(paidOutInternational),
            },
            /** Withheld from payouts and already paid to the government — not owed to testers. */
            tdsDeducted: tdsDeducted(payouts),
            /** Still owed to testers — credits not yet paid out, per tester, per currency. */
            owed,
          }
        : null,
    },
  })
})

/**
 * §2.4 — the Customer portal summary, scoped to their organisations. Counted
 * here because the dashboard used to count a 100-row page of each list.
 */
statsRouter.get('/customer', async (req, res) => {
  if (isAdminSide(req.user!)) {
    res.json({ data: null, meta: { message: 'Use /stats/admin for the admin dashboard' } })
    return
  }
  // The counts below are a customer's: for a tester they would include other
  // testers' bugs, which the tester's own bug list never shows.
  if (req.user!.role !== Role.CUSTOMER) {
    res.json({ data: null, meta: { message: 'Use /stats/tester for the tester dashboard' } })
    return
  }

  const scope = visibilityFilter(req.user!)
  const open = { in: OPEN_BUG_STATUSES }

  const [projectsByStatus, bugsByStatus, openBugs, openCritical, activeTesters] = await Promise.all(
    [
      prisma.project.groupBy({
        by: ['status'],
        where: { deletedAt: null, ...scope },
        _count: true,
      }),
      prisma.bug.groupBy({
        by: ['status'],
        where: { deletedAt: null, project: { deletedAt: null, ...scope } },
        _count: true,
      }),
      prisma.bug.count({
        where: { deletedAt: null, project: { deletedAt: null, ...scope }, status: open },
      }),
      prisma.bug.count({
        where: {
          deletedAt: null,
          project: { deletedAt: null, ...scope },
          severity: BugSeverity.CRITICAL,
          status: open,
        },
      }),
      // Distinct testers, not roster rows — one person active on two builds
      // across this customer's projects is still one active tester. ACCEPTED
      // counts: accepting is what puts a tester to work, and nothing moves a
      // row on to ACTIVE by itself.
      prisma.projectAssignment
        .findMany({
          where: {
            status: { in: [AssignmentStatus.ACCEPTED, AssignmentStatus.ACTIVE] },
            project: { deletedAt: null, ...scope },
            // A row on an archived build grants nothing and holds no seat (owner decisions,
            // round 8 question 12 and round 9 question 19), so its tester is not active here.
            build: { deletedAt: null },
          },
          select: { testerId: true },
          distinct: ['testerId'],
        })
        .then((rows) => rows.length),
    ],
  )

  res.json({
    data: {
      projects: Object.fromEntries(projectsByStatus.map((p) => [p.status, p._count])),
      bugs: Object.fromEntries(bugsByStatus.map((b) => [b.status, b._count])),
      openBugs,
      openCriticalBugs: openCritical,
      activeTestersOnMyProjects: activeTesters,
    },
  })
})

/** §2.3 — the Tester portal summary. */
statsRouter.get('/tester', async (req, res) => {
  const userId = req.user!.id

  const [assignments, bugsByStatus, profile, earnings] = await Promise.all([
    // Deleted projects and archived builds left out, the same as the tester's own Projects list.
    prisma.projectAssignment.groupBy({
      by: ['status'],
      where: { testerId: userId, project: { deletedAt: null }, build: { deletedAt: null } },
      _count: true,
    }),
    prisma.bug.groupBy({
      by: ['status'],
      where: { reportedById: userId, deletedAt: null },
      _count: true,
    }),
    prisma.testerProfile.findUnique({
      where: { userId },
      select: {
        status: true,
        ratingAverage: true,
        ratingCount: true,
        bugsReportedCount: true,
        bugsAcceptedCount: true,
        projectsCompletedCount: true,
      },
    }),
    // Grouped by currency — see the matching note on /admin above. Usually
    // one entry (a tester's payout instrument rarely changes currency), but
    // never assumed to be.
    prisma.transaction.groupBy({
      by: ['currency'],
      where: { counterpartyId: userId, type: TransactionType.TESTER_EARNING },
      _sum: { amountMinor: true },
    }),
  ])

  res.json({
    data: {
      assignments: Object.fromEntries(assignments.map((a) => [a.status, a._count])),
      bugs: Object.fromEntries(bugsByStatus.map((b) => [b.status, b._count])),
      profile,
      earnings: byCurrency(earnings),
    },
  })
})

/** §2.2 Platform — the audit trail. */
statsRouter.get('/audit', requirePermission(PERMISSIONS.AUDIT_READ), async (req, res) => {
  const page = Math.max(1, Number(req.query.page ?? 1))
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 50)))

  const where = {
    ...(typeof req.query.entityType === 'string' ? { entityType: req.query.entityType } : {}),
    ...(typeof req.query.entityId === 'string' ? { entityId: req.query.entityId } : {}),
    ...(typeof req.query.actorId === 'string' ? { actorId: req.query.actorId } : {}),
  }

  const [items, total] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      select: {
        id: true,
        action: true,
        entityType: true,
        entityId: true,
        before: true,
        after: true,
        ipAddress: true,
        createdAt: true,
        actor: { select: { id: true, firstName: true, lastName: true, email: true, role: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.auditLog.count({ where }),
  ])

  res.json({
    data: items,
    meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  })
})
