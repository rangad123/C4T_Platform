import { Router } from 'express'
import { param } from '../../lib/http.js'
import { z } from 'zod'
import { TransactionType, PaymentMethod, Role, WalletMove, type Prisma } from '@prisma/client'
import { prisma } from '../../lib/prisma.js'
import { authenticate } from '../../middleware/authenticate.js'
import { requirePermission, isAdminSide, hasPermission } from '../../middleware/authorize.js'
import { validate, validatedQuery } from '../../middleware/validate.js'
import { buildMeta, buildOrderBy, paginationQuery, toSkipTake } from '../../lib/pagination.js'
import { NotFoundError, BadRequestError, ConflictError, ForbiddenError } from '../../lib/errors.js'
import { recordAudit } from '../../lib/audit.js'
import { nextReference } from '../../lib/reference.js'
import { createNotification } from '../notifications/notifications.service.js'
import { PERMISSIONS } from '../../config/permissions.js'
import {
  isScopedSubAdmin,
  scopedOrganisationFilter,
  transactionScope,
} from '../../lib/access/scopes.js'
import { assertEmailVerified } from '../../lib/access/verification.js'
import { drawForEarning } from '../org-finance/org-finance.service.js'

/**
 * §2.2 "Transactions" — payment and billing RECORDS for projects, Customers and
 * Testers, and §2.4 "View transaction/billing history".
 *
 * SCOPE NOTE: §5 excludes payment-gateway integration unless separately scoped.
 * Nothing here moves money. These are bookkeeping rows an Admin records, and
 * the portals read. If a gateway is added later it should write into this same
 * table via a new service, not replace it.
 *
 * Amounts are stored in MINOR UNITS (paise) as BigInt. Never use a float for
 * money. The API accepts and returns minor units; formatting is the frontend's job.
 *
 * A row has no status — its TYPE says what it is. TESTER_EARNING is a credit
 * (owed to the tester, in their wallet as soon as it is recorded) and
 * TESTER_PAYOUT is a debit (already paid). A tester asking to be paid is a
 * `PayoutRequest`, which reserves balance but is not a ledger row.
 */
export const transactionsRouter = Router()

transactionsRouter.use(authenticate)

const txSelect = {
  id: true,
  reference: true,
  type: true,
  amountMinor: true,
  currency: true,
  description: true,
  externalRef: true,
  occurredAt: true,
  createdAt: true,
  paymentMethod: true,
  tdsAmountMinor: true,
  paidAmountMinor: true,
  buildOrContestRef: true,
  organisation: { select: { id: true, name: true } },
  project: { select: { id: true, reference: true, title: true } },
  /// What the money was for, when it was for a build.
  build: { select: { id: true, name: true } },
  counterparty: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      role: true,
      // The admin counterparty link needs this to reach a tester's own
      // Payment details tab (`/admin/testers/:id` is keyed by TesterProfile
      // id, not User id — see `testers.service.ts getTesterById`).
      testerProfile: { select: { id: true } },
    },
  },
  recordedBy: { select: { id: true, firstName: true, lastName: true } },
  /// The tester's request this payout settled, when it did.
  settledRequest: { select: { id: true, createdAt: true } },
  // Masked — never `include`, never `secureDetails`. Same select used by
  // `payment-accounts.routes.ts`'s own masked reads; a transaction read must
  // never be able to carry the linked account's ciphertext.
  paymentAccount: {
    select: {
      id: true,
      paymentType: true,
      bankName: true,
      accountNumberLast4: true,
      paypalEmailMasked: true,
      paytmNumberLast4: true,
    },
  },
} satisfies Prisma.TransactionSelect

/**
 * Shapes one transaction for the caller: removes the counterparty's email
 * address for anyone who is not admin-side.
 *
 * ── WHY THE EMAIL GOES
 *
 * A tester payout names the tester as the counterparty, and an email is
 * direct-contact PII with no accounting purpose, so only the admin side gets it.
 * Customers get no rows at all (`transactionScope`).
 *
 * `user` is a required parameter rather than an option so no call site can
 * quietly return an unmasked row by forgetting it.
 */
function maskCounterparty<T extends { counterparty?: { email: string } | null }>(
  user: Express.AuthenticatedUser,
  tx: T,
) {
  if (isAdminSide(user) || !tx.counterparty) return tx
  const { email: _omit, ...counterparty } = tx.counterparty
  return { ...tx, counterparty }
}

/**
 * Testers see only rows where they are the counterparty (their earnings and
 * payouts); customers see none.
 */
/** Delegates to the shared scope. */
const visibility = transactionScope

/**
 * A tester's balance, payout requests and payouts span every project they
 * worked on, so a Sub-Admin held to their assigned projects gets none of them
 * (see `transactionScope`).
 */
function refuseScopedTesterMoney(user: Express.AuthenticatedUser): void {
  if (isScopedSubAdmin(user)) {
    throw new ForbiddenError(
      'Tester balances and payouts cover every project, and you are limited to your assigned projects',
    )
  }
}

const TRANSACTION_SORT_FIELDS = [
  'occurredAt',
  'createdAt',
  'amountMinor',
  'type',
  'reference',
] as const

/**
 * §21-27 — Indian / International, as real backend queries over one table, not
 * client-side filters over one flat fetch. A row is bucketed by `paymentMethod`,
 * falling back to `currency` for rows recorded before a payment method was
 * attached to the ledger (see §Phase-C migration note).
 *
 * "Pending payments" is deliberately NOT a category of ledger rows any more:
 * what is still owed is a per-tester balance (`GET /owed`), because an earning
 * row never says whether it has since been paid out.
 */
const INDIAN_METHODS: PaymentMethod[] = [PaymentMethod.IND_BANK_ACCOUNT, PaymentMethod.PAYTM]
const INTERNATIONAL_METHODS: PaymentMethod[] = [
  PaymentMethod.NON_IND_BANK_ACCOUNT,
  PaymentMethod.PAYPAL,
]

export const TRANSACTION_CATEGORIES = ['indian', 'international'] as const
export type TransactionCategory = (typeof TRANSACTION_CATEGORIES)[number]

/** Exported for reuse by `stats.routes.ts`'s dashboard payout breakdown — one categorisation, not two. */
export function categoryFilter(category?: TransactionCategory): Prisma.TransactionWhereInput {
  if (category === 'indian') {
    return {
      OR: [{ paymentMethod: { in: INDIAN_METHODS } }, { paymentMethod: null, currency: 'INR' }],
    }
  }
  if (category === 'international') {
    return {
      OR: [
        { paymentMethod: { in: INTERNATIONAL_METHODS } },
        { paymentMethod: null, NOT: { currency: 'INR' } },
      ],
    }
  }
  return {}
}

/**
 * Midnight in India, which has no daylight saving: 00:00 IST is 18:30 UTC the
 * day before. The ranges below start and end there, because the pages show
 * every date in Indian time: with UTC boundaries a payout recorded at 02:00
 * IST on 1 April showed as "1 Apr" but was filed under March and the old
 * financial year. A date-only entry (stored at 00:00 UTC, 05:30 IST) stays on
 * its own day either way.
 */
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000
const istMidnight = (year: number, monthIndex: number) =>
  new Date(Date.UTC(year, monthIndex, 1) - IST_OFFSET_MS)

/** `financeYear=2025` → 1 Apr 2025 – 31 Mar 2026, India's financial year. */
function financeYearRange(financeYear?: number): Prisma.TransactionWhereInput {
  if (!financeYear) return {}
  return { occurredAt: { gte: istMidnight(financeYear, 3), lt: istMidnight(financeYear + 1, 3) } }
}

/** `month="2026-03"` → that calendar month, in Indian time. */
function monthRange(month?: string): Prisma.TransactionWhereInput {
  if (!month) return {}
  const [year, mon] = month.split('-').map(Number)
  if (!year || !mon) return {}
  return { occurredAt: { gte: istMidnight(year, mon - 1), lt: istMidnight(year, mon) } }
}

const transactionTypeEnum = z.nativeEnum(TransactionType)

const listQuery = paginationQuery.extend({
  /**
   * Comma-separated, so a caller can scope to several types at once (the
   * admin Transactions UI floors every request to the tester-payout types —
   * see `web/src/app/app/admin/transactions/page.tsx` — without forcing a
   * single-value choice). A bare `type=X` still works exactly as before.
   */
  type: z
    .string()
    .optional()
    .transform((v, ctx) => {
      if (!v) return undefined
      const values = v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      const parsed = values.map((value) => {
        const result = transactionTypeEnum.safeParse(value)
        if (!result.success) {
          ctx.addIssue({ code: 'custom', message: `Invalid type: ${value}` })
          return z.NEVER
        }
        return result.data
      })
      return parsed.length > 0 ? parsed : undefined
    }),
  organisationId: z.string().cuid().optional(),
  projectId: z.string().cuid().optional(),
  /** "Everything paid out on this build" — the query buildId exists for. */
  buildId: z.string().cuid().optional(),
  counterpartyId: z.string().cuid().optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  category: z.enum(TRANSACTION_CATEGORIES).optional(),
  paymentMethod: z.nativeEnum(PaymentMethod).optional(),
  /** India's financial year by its starting calendar year, e.g. 2025 = FY2025-26. */
  financeYear: z.coerce.number().int().min(2000).max(2100).optional(),
  /** `YYYY-MM`. */
  month: z
    .string()
    .regex(/^\d{4}-\d{2}$/, 'month must be YYYY-MM')
    .optional(),
  /**
   * `true` leaves out the organisation wallet's escrow rows (funds locked for
   * a build and released from it). They are ADJUSTMENT rows that name no
   * tester, so the tester money ledger listed them and added a lock and its
   * release together into one "Adjustment" total. A tester's credit drawn from
   * a lock stays: it is the tester's earning.
   */
  excludeEscrow: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
})

const NOT_ESCROW: Prisma.TransactionWhereInput = {
  OR: [{ walletMove: null }, { walletMove: { notIn: [WalletMove.LOCK, WalletMove.RELEASE] } }],
}

/** Shared where-builder so the list and export endpoints never drift apart. */
function transactionWhere(
  user: Express.AuthenticatedUser,
  query: z.infer<typeof listQuery>,
): Prisma.TransactionWhereInput {
  const base: Prisma.TransactionWhereInput = {
    ...(query.type ? { type: { in: query.type } } : {}),
    ...(query.organisationId ? { organisationId: query.organisationId } : {}),
    ...(query.projectId ? { projectId: query.projectId } : {}),
    ...(query.buildId ? { buildId: query.buildId } : {}),
    ...(query.counterpartyId ? { counterpartyId: query.counterpartyId } : {}),
    ...(query.paymentMethod ? { paymentMethod: query.paymentMethod } : {}),
    ...(query.from || query.to
      ? {
          occurredAt: {
            ...(query.from ? { gte: query.from } : {}),
            ...(query.to ? { lte: query.to } : {}),
          },
        }
      : {}),
  }

  // `category` and `financeYear`/`month` both potentially set keys (`OR`,
  // `occurredAt`) that `base` may already set too — composed as separate AND
  // branches instead of spread into `base` so neither can silently overwrite
  // the other's key. The caller's scope is one too: it must never be spread
  // beside the filters, or `counterpartyId` replaces a tester's own scope.
  const extra = [
    transactionScope(user),
    categoryFilter(query.category),
    financeYearRange(query.financeYear),
    monthRange(query.month),
    query.excludeEscrow ? NOT_ESCROW : {},
  ].filter((clause) => Object.keys(clause).length > 0)

  return extra.length > 0 ? { AND: [base, ...extra] } : base
}

transactionsRouter.get('/', validate({ query: listQuery }), async (req, res) => {
  const query = validatedQuery<z.infer<typeof listQuery>>(res)
  const where = transactionWhere(req.user!, query)

  const [items, total, totals] = await Promise.all([
    prisma.transaction.findMany({
      where,
      select: txSelect,
      orderBy: buildOrderBy(query.sort, query.order, TRANSACTION_SORT_FIELDS, 'occurredAt'),
      ...toSkipTake(query),
    }),
    prisma.transaction.count({ where }),
    // Grouped by currency as well as type — summing amountMinor across rows
    // in different currencies (cents and paise are not the same unit) would
    // produce a number that isn't a real amount in any currency, however
    // confidently it gets a single symbol slapped on it afterward.
    prisma.transaction.groupBy({ by: ['type', 'currency'], where, _sum: { amountMinor: true } }),
  ])

  res.json({
    data: items.map((tx) => maskCounterparty(req.user!, tx)),
    meta: {
      ...buildMeta(query, total),
      totalsByType: totals.map((t) => ({
        type: t.type,
        currency: t.currency,
        amountMinor: (t._sum.amountMinor ?? 0n).toString(),
      })),
    },
  })
})

const owedQuery = paginationQuery.extend({
  /** Matches the tester's name. */
  search: z.string().trim().max(120).optional(),
  paymentMethod: z.nativeEnum(PaymentMethod).optional(),
})

/**
 * §27 Pending Payments — who is owed what, as one row per tester and currency.
 *
 * Owed = every credit recorded for them minus every payout recorded to them.
 * A tester with an open payout request is listed even if the sums say they are
 * square, so a request can never sit where nobody can see it. Declared before
 * `/:id`, or "owed" would be read as a transaction id.
 */
transactionsRouter.get(
  '/owed',
  requirePermission(PERMISSIONS.TRANSACTION_READ),
  validate({ query: owedQuery }),
  async (req, res) => {
    refuseScopedTesterMoney(req.user!)
    const query = validatedQuery<z.infer<typeof owedQuery>>(res)

    const [balances, requests] = await Promise.all([
      testerBalances(),
      prisma.payoutRequest.findMany({
        where: { fulfilledAt: null },
        select: { id: true, testerId: true, amountMinor: true, currency: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
      }),
    ])

    interface Row {
      testerId: string
      currency: string
      owedMinor: bigint
      lastCreditAt: Date | null
      openRequest: { id: string; amountMinor: bigint; createdAt: Date } | null
    }
    const rows = new Map<string, Row>()
    const key = (testerId: string, currency: string) => `${testerId}|${currency}`
    for (const b of balances) {
      const owedMinor = b.creditedMinor - b.paidOutMinor
      if (owedMinor > 0n) {
        rows.set(key(b.testerId, b.currency), {
          testerId: b.testerId,
          currency: b.currency,
          owedMinor,
          lastCreditAt: b.lastCreditAt,
          openRequest: null,
        })
      }
    }
    for (const r of requests) {
      const existing = rows.get(key(r.testerId, r.currency))
      const openRequest = { id: r.id, amountMinor: r.amountMinor, createdAt: r.createdAt }
      if (existing) existing.openRequest ??= openRequest
      else {
        rows.set(key(r.testerId, r.currency), {
          testerId: r.testerId,
          currency: r.currency,
          owedMinor: 0n,
          lastCreditAt: null,
          openRequest,
        })
      }
    }

    // Testers who closed their account stay listed while they are owed money,
    // so this list and the dashboard's "still owed" add up to the same figure.
    const testers = await prisma.user.findMany({
      where: { id: { in: [...new Set([...rows.values()].map((r) => r.testerId))] } },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        deletedAt: true,
        testerProfile: { select: { id: true, countryCode: true } },
        // Masked columns only — never `secureDetails`.
        paymentAccount: {
          select: {
            paymentType: true,
            bankName: true,
            accountNumberLast4: true,
            paypalEmailMasked: true,
            paytmNumberLast4: true,
          },
        },
      },
    })
    const byId = new Map(testers.map((t) => [t.id, t]))
    const terms = (query.search ?? '').toLowerCase().split(/\s+/).filter(Boolean)

    const items = [...rows.values()]
      .flatMap((r) => {
        const tester = byId.get(r.testerId)
        if (!tester) return []
        if (query.paymentMethod && tester.paymentAccount?.paymentType !== query.paymentMethod) {
          return []
        }
        const name = `${tester.firstName ?? ''} ${tester.lastName ?? ''}`.toLowerCase()
        if (!terms.every((term) => name.includes(term))) return []
        return [
          {
            testerId: tester.id,
            testerProfileId: tester.testerProfile?.id ?? null,
            firstName: tester.firstName,
            lastName: tester.lastName,
            accountClosed: tester.deletedAt !== null,
            countryCode: tester.testerProfile?.countryCode ?? null,
            currency: r.currency,
            owedMinor: r.owedMinor.toString(),
            lastCreditAt: r.lastCreditAt,
            paymentAccount: tester.paymentAccount,
            openRequest: r.openRequest
              ? { ...r.openRequest, amountMinor: r.openRequest.amountMinor.toString() }
              : null,
          },
        ]
      })
      // A request first, then the most recently credited — newest work leads.
      .sort(
        (a, b) =>
          Number(Boolean(b.openRequest)) - Number(Boolean(a.openRequest)) ||
          (b.lastCreditAt?.getTime() ?? 0) - (a.lastCreditAt?.getTime() ?? 0),
      )

    const { skip, take } = toSkipTake(query)
    res.json({ data: items.slice(skip, skip + take), meta: buildMeta(query, items.length) })
  },
)

transactionsRouter.get(
  '/:id',
  validate({ params: z.object({ id: z.string().cuid() }) }),
  async (req, res) => {
    const tx = await prisma.transaction.findFirst({
      where: { id: param(req, 'id'), ...visibility(req.user!) },
      select: txSelect,
    })
    if (!tx) throw new NotFoundError('Transaction')
    res.json({ data: maskCounterparty(req.user!, tx) })
  },
)

const createSchema = z.object({
  type: z.nativeEnum(TransactionType),
  /** Minor units. 150000 = ₹1,500.00 */
  amountMinor: z.coerce.bigint().positive('Amount must be greater than zero'),
  currency: z.string().trim().length(3).toUpperCase().default('INR'),
  organisationId: z.string().cuid().optional(),
  projectId: z.string().cuid().optional(),
  /** The build this money is for, when it is for one. */
  buildId: z.string().cuid().optional(),
  counterpartyId: z.string().cuid().optional(),
  description: z.string().trim().max(1000).optional(),
  externalRef: z.string().trim().max(120).optional(),
  occurredAt: z.coerce.date().default(() => new Date()),
  paymentMethod: z.nativeEnum(PaymentMethod).optional(),
  paymentAccountId: z.string().cuid().optional(),
  /** Minor units, like `amountMinor`. */
  tdsAmountMinor: z.coerce.bigint().nonnegative().optional(),
  /** What actually reached the tester, after TDS. Defaults to amount − TDS for a payout. */
  paidAmountMinor: z.coerce.bigint().nonnegative().optional(),
  buildOrContestRef: z.string().trim().max(160).optional(),
  /** The open request this payout settles — closes it in the same step. */
  payoutRequestId: z.string().cuid().optional(),
  /**
   * A payout only: one key per rendered form, so a resubmitted form finds the
   * payout it already recorded instead of recording the transfer twice. The
   * same idea as the organisation wallet moves' `key`.
   */
  key: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{8,100}$/, 'key must be 8–100 letters, digits, - or _')
    .optional(),
})

/** The walletKey a payout form key is stored under — its own namespace beside the wallet moves'. */
const payoutKey = (key: string) => `payout:${key}`

const CUSTOMER_TYPES: TransactionType[] = [
  TransactionType.CUSTOMER_INVOICE,
  TransactionType.CUSTOMER_PAYMENT,
  TransactionType.REFUND,
]
const TESTER_TYPES: TransactionType[] = [
  TransactionType.TESTER_EARNING,
  TransactionType.TESTER_PAYOUT,
]

transactionsRouter.post(
  '/',
  requirePermission(PERMISSIONS.TRANSACTION_WRITE),
  validate({ body: createSchema }),
  async (req, res) => {
    const { payoutRequestId, key, ...input } = req.body as z.infer<typeof createSchema>
    if (input.type === TransactionType.TESTER_PAYOUT) refuseScopedTesterMoney(req.user!)

    if (input.tdsAmountMinor !== undefined && input.tdsAmountMinor > input.amountMinor) {
      throw new BadRequestError('TDS cannot be more than the amount')
    }
    if (payoutRequestId && input.type !== TransactionType.TESTER_PAYOUT) {
      throw new BadRequestError('Only a payout can settle a payout request')
    }
    if (key && input.type !== TransactionType.TESTER_PAYOUT) {
      throw new BadRequestError('Only a payout takes a form key')
    }
    // The wallet only ever deducts TDS from a payout. On any other row it was
    // shown in the ledger but changed nothing: a ₹1,000 credit "with ₹100 TDS"
    // still put ₹1,000 in the wallet.
    if (input.tdsAmountMinor && input.type !== TransactionType.TESTER_PAYOUT) {
      throw new BadRequestError('TDS is withheld from a payout only')
    }

    // A resubmitted form: the payout it recorded the first time, not a second one.
    // Checked before anything else, because the request it settled is closed now.
    if (key) {
      const replay = await payoutReplay(payoutKey(key), input)
      if (replay) {
        res
          .status(200)
          .json({ data: maskCounterparty(req.user!, replay), meta: { replayed: true } })
        return
      }
    }

    // Keep the ledger coherent: a customer-side row needs an organisation, a
    // tester-side row needs a tester counterparty.
    if (CUSTOMER_TYPES.includes(input.type) && !input.organisationId) {
      throw new BadRequestError(`organisationId is required for a ${input.type} transaction`)
    }
    if (TESTER_TYPES.includes(input.type) && !input.counterpartyId) {
      throw new BadRequestError(`counterpartyId is required for a ${input.type} transaction`)
    }
    // A counterparty is always a tester: the notification below sends them to
    // the tester payment page, and any other user named here (a customer, an
    // admin) got an email about a payment that was never theirs.
    if (input.counterpartyId) {
      const tester = await prisma.user.findFirst({
        where: { id: input.counterpartyId, role: Role.TESTER },
        select: { id: true, deletedAt: true },
      })
      if (!tester) throw new BadRequestError('The counterparty is not a tester account')
      // A tester who closed their account while still owed money can still be
      // paid what they are owed; nothing new can be credited to them.
      if (tester.deletedAt && input.type !== TransactionType.TESTER_PAYOUT) {
        throw new BadRequestError('This tester closed their account')
      }
    }

    /**
     * A payout is money sent to the tester's bank. When they have asked for it,
     * it always settles their open request: the request is found here when the
     * form did not name it, so a payout recorded from the tester's page closes
     * it exactly like one recorded from Pending payments. Before this, such a
     * payout left the request open, the same money was taken out of the wallet
     * twice, and the request was often paid again.
     *
     * When they have not asked, the money goes straight from available to paid
     * out, so it may not be more than is available (checked under the lock
     * below, against a request arriving at the same moment).
     */
    let settles: string | null = null
    if (input.type === TransactionType.TESTER_PAYOUT) {
      if (payoutRequestId) {
        const named = await prisma.payoutRequest.findFirst({
          where: { id: payoutRequestId, ...OPEN_REQUEST },
          select: { testerId: true },
        })
        if (!named) throw new BadRequestError('That payout request is no longer open')
        if (named.testerId !== input.counterpartyId) {
          throw new BadRequestError('That payout request belongs to a different tester')
        }
      }
      // One open request per tester (POST /payouts/request), so this is it.
      const request = await prisma.payoutRequest.findFirst({
        where: { testerId: input.counterpartyId!, ...OPEN_REQUEST },
        select: { id: true, amountMinor: true, currency: true },
      })
      if (request) {
        // The currency first: amounts in two currencies cannot be compared, so
        // ₹1,000 against a $30 request was refused as "more than they asked for".
        if (input.currency !== request.currency) {
          throw new BadRequestError(`The tester asked to be paid in ${request.currency}`)
        }
        if (input.amountMinor > request.amountMinor) {
          throw new BadRequestError('That is more than the tester asked for')
        }
        settles = request.id
      }
    }
    // A request was made in the payment details' currency of its day, which it
    // keeps. A new credit must match the payment details now. A direct
    // transfer in another currency is allowed, so money left in an older
    // wallet can still be paid out: the check under the lock below holds it
    // to that currency's own available balance.
    const testerPaidIn = TESTER_TYPES.includes(input.type)
      ? await paymentDetailsCurrency(input.counterpartyId!)
      : null
    if (input.type === TransactionType.TESTER_EARNING) {
      assertPaymentDetailsCurrency(testerPaidIn, input.currency)
    }

    if (input.paymentAccountId) {
      await assertCounterpartysAccount(input.paymentAccountId, input.counterpartyId)
    }
    assertNetPaidFits({
      amountMinor: input.amountMinor,
      tdsAmountMinor: input.tdsAmountMinor,
      paidAmountMinor: input.paidAmountMinor,
    })
    /**
     * A build must belong to the project it is filed under, or the pairing
     * says something untrue: "paid for build X on project Y" when X was never
     * part of Y. Checked here rather than trusted, because both ids arrive
     * from the client — the payout links carry them in a query string.
     */
    if (input.buildId) {
      const build = await prisma.build.findFirst({
        where: {
          id: input.buildId,
          deletedAt: null,
          ...(input.projectId ? { projectId: input.projectId } : {}),
        },
        select: { projectId: true },
      })
      if (!build) {
        throw new BadRequestError(
          input.projectId
            ? 'That build does not belong to the given project'
            : 'That build does not exist',
        )
      }
      // Filing against a build implies its project, so fill it in rather than
      // leaving a row that knows the build but not what it belonged to.
      input.projectId ??= build.projectId
    }
    await assertRowInScope(req.user!, input.projectId, input.organisationId)

    const reference = await nextReference('transaction')
    const paidAmountMinor =
      input.paidAmountMinor ??
      (input.type === TransactionType.TESTER_PAYOUT
        ? input.amountMinor - (input.tdsAmountMinor ?? 0n)
        : undefined)

    // The row and the request it settles land together or not at all — a
    // payout that is recorded but leaves its request open would keep reserving
    // balance the tester has already been paid.
    const outcome = await prisma.$transaction(async (db) => {
      if (input.type === TransactionType.TESTER_PAYOUT) {
        // The same lock POST /payouts/request takes, so a request cannot slip
        // in between this check and the payout that spends the same balance,
        // and two submits of one form are recorded one after the other.
        await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payout-request:${input.counterpartyId!}`}))`
        if (key) {
          const replay = await payoutReplay(payoutKey(key), input, db)
          if (replay) return { replayed: true, row: replay }
        }
      }
      if (input.type === TransactionType.TESTER_PAYOUT && !settles) {
        const open = await db.payoutRequest.count({
          where: { testerId: input.counterpartyId!, ...OPEN_REQUEST },
        })
        if (open > 0) {
          throw new BadRequestError(
            'The tester has just requested a payout. Reload and record it against that request.',
          )
        }
        const balance = await payoutBalance(input.counterpartyId!, input.currency, db)
        if (input.amountMinor > balance.availableMinor) {
          throw new BadRequestError('That is more than the tester has available to withdraw')
        }
      }
      // An earning on a build with funds locked for it is paid out of that
      // lock (and tagged as the draw); on any other build nothing changes.
      const draw =
        input.type === TransactionType.TESTER_EARNING && input.buildId
          ? await drawForEarning(db, {
              buildId: input.buildId,
              amountMinor: input.amountMinor,
              currency: input.currency,
              testerPaidIn,
            })
          : null
      const created = await db.transaction.create({
        data: {
          ...input,
          ...draw,
          ...(key ? { walletKey: payoutKey(key) } : {}),
          paidAmountMinor,
          reference,
          recordedById: req.user!.id,
        },
        select: txSelect,
      })
      if (settles) {
        const closed = await db.payoutRequest.updateMany({
          where: { id: settles, ...OPEN_REQUEST },
          data: { fulfilledAt: new Date(), fulfilledByTransactionId: created.id },
        })
        if (closed.count !== 1) throw new BadRequestError('That payout request is no longer open')
      }
      return { replayed: false, row: created }
    })
    if (outcome.replayed) {
      res
        .status(200)
        .json({ data: maskCounterparty(req.user!, outcome.row), meta: { replayed: true } })
      return
    }
    const tx = outcome.row

    if (input.counterpartyId) {
      const title =
        input.type === TransactionType.TESTER_PAYOUT
          ? `A payout has been recorded: ${tx.reference}`
          : input.type === TransactionType.TESTER_EARNING
            ? `New earning credited: ${tx.reference}`
            : `New transaction recorded: ${tx.reference}`
      await createNotification({
        userId: input.counterpartyId,
        type: 'TRANSACTION_UPDATED',
        title,
        link: '/app/tester/profile?section=payment',
      })
    }

    await recordAudit({
      req,
      action: 'transaction.created',
      entityType: 'Transaction',
      entityId: tx.id,
      after: {
        reference: tx.reference,
        type: tx.type,
        amountMinor: tx.amountMinor.toString(),
        ...(settles ? { payoutRequestId: settles } : {}),
      },
    })

    res.status(201).json({ data: maskCounterparty(req.user!, tx) })
  },
)

/**
 * The payout already recorded under this form key, if any. A key reused for a
 * different payout is refused, as the organisation wallet's keys are.
 */
async function payoutReplay(
  walletKey: string,
  input: { type: TransactionType; counterpartyId?: string; amountMinor: bigint; currency: string },
  db: Prisma.TransactionClient = prisma,
) {
  const existing = await db.transaction.findUnique({
    where: { walletKey },
    select: { ...txSelect, counterpartyId: true },
  })
  if (!existing) return null
  if (
    existing.type !== input.type ||
    existing.counterpartyId !== (input.counterpartyId ?? null) ||
    existing.amountMinor !== input.amountMinor ||
    existing.currency !== input.currency
  ) {
    throw new ConflictError(
      'This form already recorded a payout with other details. Check the tester’s payment history before recording another.',
    )
  }
  const { counterpartyId: _omit, ...row } = existing
  return row
}

/**
 * A transaction may only be linked to its own counterparty's payment account.
 * The row's `paymentAccount` is shown to that counterparty, so a link to
 * someone else's account would show tester A another tester's bank name and
 * last four digits. A row with no counterparty has no account to link.
 */
async function assertCounterpartysAccount(
  paymentAccountId: string,
  counterpartyId: string | null | undefined,
): Promise<void> {
  const account = counterpartyId
    ? await prisma.paymentAccount.findFirst({
        where: { id: paymentAccountId, userId: counterpartyId },
        select: { id: true },
      })
    : null
  if (!account) throw new BadRequestError('paymentAccountId does not belong to the counterparty')
}

/**
 * A scoped Sub-Admin records money only where they could then see it: on a
 * project they manage, or for an organisation one of those belongs to. With a
 * project, the organisation must be that project's own: checking the project
 * alone let a row name another customer's organisation and show in its ledger.
 */
async function assertRowInScope(
  user: Express.AuthenticatedUser,
  projectId: string | undefined,
  organisationId: string | undefined,
): Promise<void> {
  if (!isScopedSubAdmin(user)) return
  const refusal = 'You can only record money on the projects you are assigned to'
  if (projectId) {
    const project = await prisma.project.findFirst({
      where: { id: projectId, deletedAt: null, managers: { some: { managerId: user.id } } },
      select: { organisationId: true },
    })
    if (!project) throw new ForbiddenError(refusal)
    if (organisationId && organisationId !== project.organisationId) {
      throw new ForbiddenError('That organisation is not the one this project belongs to')
    }
    return
  }
  const inScope = organisationId
    ? await prisma.organisation.count({
        where: { id: organisationId, ...scopedOrganisationFilter(user) },
      })
    : 0
  if (inScope === 0) throw new ForbiddenError(refusal)
}

/** What reached the tester and the tax withheld are both parts of the amount, so together they cannot exceed it. */
function assertNetPaidFits(row: {
  amountMinor: bigint
  tdsAmountMinor?: bigint | null
  paidAmountMinor?: bigint | null
}): void {
  if ((row.paidAmountMinor ?? 0n) + (row.tdsAmountMinor ?? 0n) > row.amountMinor) {
    throw new BadRequestError('Net paid and TDS together cannot be more than the amount')
  }
}

const updateSchema = z.object({
  description: z.string().trim().max(1000).optional(),
  externalRef: z.string().trim().max(120).optional(),
  paymentMethod: z.nativeEnum(PaymentMethod).optional(),
  paymentAccountId: z.string().cuid().optional(),
  /** What actually reached the tester, after TDS. */
  paidAmountMinor: z.coerce.bigint().nonnegative().optional(),
  tdsAmountMinor: z.coerce.bigint().nonnegative().optional(),
  buildOrContestRef: z.string().trim().max(160).optional(),
})

transactionsRouter.patch(
  '/:id',
  requirePermission(PERMISSIONS.TRANSACTION_WRITE),
  validate({ params: z.object({ id: z.string().cuid() }), body: updateSchema }),
  async (req, res) => {
    const input = req.body as z.infer<typeof updateSchema>

    const existing = await prisma.transaction.findFirst({
      // A scoped Sub-Admin changes only rows they can see.
      where: {
        id: param(req, 'id'),
        ...(isScopedSubAdmin(req.user!) ? visibility(req.user!) : {}),
      },
      select: {
        id: true,
        type: true,
        amountMinor: true,
        tdsAmountMinor: true,
        paidAmountMinor: true,
        counterpartyId: true,
        // The editable fields, for the audit row's `before`.
        description: true,
        externalRef: true,
        paymentMethod: true,
        paymentAccountId: true,
        buildOrContestRef: true,
      },
    })
    if (!existing) throw new NotFoundError('Transaction')
    // A scoped Sub-Admin records no payouts, so they change none either.
    if (existing.type === TransactionType.TESTER_PAYOUT) refuseScopedTesterMoney(req.user!)

    // Zero stays allowed, so a TDS recorded on a credit before this rule can be cleared.
    if (input.tdsAmountMinor && existing.type !== TransactionType.TESTER_PAYOUT) {
      throw new BadRequestError('TDS is withheld from a payout only')
    }
    const tds = input.tdsAmountMinor ?? existing.tdsAmountMinor
    if (tds !== null && tds !== undefined && tds > existing.amountMinor) {
      throw new BadRequestError('TDS cannot be more than the amount')
    }
    if (input.paymentAccountId) {
      await assertCounterpartysAccount(input.paymentAccountId, existing.counterpartyId)
    }

    // A payout's net paid is the amount minus TDS unless the admin says
    // otherwise, as on create. Changing only the TDS used to leave the old
    // net paid behind: the wallet then said one figure reached the tester
    // and the ledger's "Net paid" another.
    const data = { ...input }
    if (
      existing.type === TransactionType.TESTER_PAYOUT &&
      input.tdsAmountMinor !== undefined &&
      input.paidAmountMinor === undefined
    ) {
      data.paidAmountMinor = existing.amountMinor - input.tdsAmountMinor
    }
    if (data.paidAmountMinor !== undefined || data.tdsAmountMinor !== undefined) {
      assertNetPaidFits({
        amountMinor: existing.amountMinor,
        tdsAmountMinor: tds,
        paidAmountMinor: data.paidAmountMinor ?? existing.paidAmountMinor,
      })
    }

    const tx = await prisma.transaction.update({
      where: { id: param(req, 'id') },
      data,
      select: txSelect,
    })

    // What each changed field held before, so a TDS or net paid figure that
    // was overwritten can still be read back: the row itself keeps only the new one.
    const before = Object.fromEntries(
      Object.keys(data).map((field) => [field, existing[field as keyof typeof data] ?? null]),
    )
    await recordAudit({
      req,
      action: 'transaction.updated',
      entityType: 'Transaction',
      entityId: tx.id,
      before,
      after: data,
    })

    res.json({ data: maskCounterparty(req.user!, tx) })
  },
)

const removeRowSchema = z.object({
  /** Why it goes — kept in the audit log beside the removed row. */
  reason: z.string().trim().min(5, 'Say why this entry is being removed').max(500),
})

/**
 * Remove a payout or a credit recorded in error. It is the one correction an
 * ADJUSTMENT cannot make, because the wallet counts payouts and credits and
 * ignores adjustments.
 *
 * - A payout: a second copy of a transfer that happened once. Only one that
 *   did not settle a request: that one is the record the request points to,
 *   so the copy to remove is the other one.
 * - A credit (owner decision 2026-12-25): only while it has not been paid
 *   out, which means the tester's available balance in its currency still
 *   covers it (paid out and requested money is not available). Checked under
 *   the per-tester lock that payouts and requests take, so a request cannot
 *   reserve the same money at the moment it is removed. A credit drawn from
 *   the funds locked for a build stays: removing it would have to put the
 *   money back into that lock.
 *
 * The whole row, with the reason, goes to the audit log, so the removal is
 * never silent.
 */
transactionsRouter.delete(
  '/:id',
  requirePermission(PERMISSIONS.TRANSACTION_WRITE),
  validate({ params: z.object({ id: z.string().cuid() }), body: removeRowSchema }),
  async (req, res) => {
    // Only tester money is removed here, and a scoped Sub-Admin records no
    // payouts: removing one puts the money back in the tester's wallet, and
    // removing a credit takes it out of a wallet that spans every project.
    refuseScopedTesterMoney(req.user!)
    const { reason } = req.body as z.infer<typeof removeRowSchema>
    const existing = await prisma.transaction.findFirst({
      // A scoped Sub-Admin changes only rows they can see.
      where: {
        id: param(req, 'id'),
        ...(isScopedSubAdmin(req.user!) ? visibility(req.user!) : {}),
      },
      select: { ...txSelect, walletMove: true },
    })
    if (!existing) throw new NotFoundError('Transaction')

    if (existing.type === TransactionType.TESTER_PAYOUT) {
      if (existing.settledRequest) {
        throw new BadRequestError(
          'This payout settled the tester’s payout request, so it stays. If it is a duplicate, remove the other copy.',
        )
      }
      // Re-checked in the delete itself: a request settled by this row a moment ago keeps it.
      const removed = await prisma.transaction.deleteMany({
        where: { id: existing.id, type: TransactionType.TESTER_PAYOUT, settledRequest: null },
      })
      if (removed.count !== 1) throw new NotFoundError('Transaction')
    } else if (existing.type === TransactionType.TESTER_EARNING) {
      if (existing.walletMove) {
        throw new BadRequestError(
          'This credit was paid from the funds locked for its build, so it stays.',
        )
      }
      const testerId = existing.counterparty?.id ?? null
      await prisma.$transaction(async (db) => {
        if (testerId) {
          await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payout-request:${testerId}`}))`
          const balance = await payoutBalance(testerId, existing.currency, db)
          if (existing.amountMinor > balance.availableMinor) {
            throw new BadRequestError(
              'This credit has already been paid out or asked for in a payout request, so it stays.',
            )
          }
        }
        const removed = await db.transaction.deleteMany({
          where: { id: existing.id, type: TransactionType.TESTER_EARNING, walletMove: null },
        })
        if (removed.count !== 1) throw new NotFoundError('Transaction')
      })
    } else {
      throw new BadRequestError('Only a payout or a credit recorded in error can be removed')
    }

    await recordAudit({
      req,
      action:
        existing.type === TransactionType.TESTER_PAYOUT
          ? 'transaction.payout_removed'
          : 'transaction.earning_removed',
      entityType: 'Transaction',
      entityId: existing.id,
      before: {
        reference: existing.reference,
        type: existing.type,
        amountMinor: existing.amountMinor.toString(),
        tdsAmountMinor: existing.tdsAmountMinor?.toString() ?? null,
        paidAmountMinor: existing.paidAmountMinor?.toString() ?? null,
        currency: existing.currency,
        occurredAt: existing.occurredAt.toISOString(),
        counterpartyId: existing.counterparty?.id ?? null,
        recordedById: existing.recordedBy?.id ?? null,
        projectId: existing.project?.id ?? null,
        buildId: existing.build?.id ?? null,
        externalRef: existing.externalRef,
        description: existing.description,
      },
      after: { reason },
    })

    if (existing.type === TransactionType.TESTER_EARNING && existing.counterparty) {
      await createNotification({
        userId: existing.counterparty.id,
        type: 'TRANSACTION_UPDATED',
        title: `A credit recorded by mistake was removed: ${existing.reference}`,
        link: '/app/tester/profile?section=payment',
      })
    }

    res.status(204).end()
  },
)

/**
 * The smallest payout a tester may ask for, in minor units of the request's
 * currency: ₹500.00 and $10.00. A request is only ever in INR or USD (see
 * `currencyForPaymentType`); any other currency keeps the old 50,000 minor
 * units.
 *
 * A floor exists because settling a payout costs the same in effort whatever
 * the amount, and a queue of ₹20 requests helps nobody. `GET /payouts/mine`
 * returns it, so the pages state the threshold rather than discovering it by
 * being rejected.
 */
const PAYOUT_MINIMUM_MINOR: Record<string, bigint> = { INR: 50_000n, USD: 1_000n }
const OTHER_CURRENCY_MINIMUM_MINOR = 50_000n

function payoutMinimumMinor(currency: string): bigint {
  return PAYOUT_MINIMUM_MINOR[currency] ?? OTHER_CURRENCY_MINIMUM_MINOR
}

/** An open request is one nobody has paid yet. Shared by every read and write so they agree. */
const OPEN_REQUEST = { fulfilledAt: null } as const

/** INR for an Indian payout instrument, USD for everything else — the same split `categoryFilter` buckets settled transactions by. */
function currencyForPaymentType(type: PaymentMethod): 'INR' | 'USD' {
  return INDIAN_METHODS.includes(type) ? 'INR' : 'USD'
}

/**
 * The currency a tester is actually paid in, derived from their current
 * payout instrument. Falls back to INR when no payment account exists yet —
 * nothing to derive from, and a payout is blocked in that state regardless.
 *
 * Every tester-facing balance read used to hardcode `currency: 'INR'`
 * instead of this, so an international tester (PayPal / a non-Indian bank
 * account) saw their own earnings and payout totals labelled in INR even
 * though the underlying amounts were never rupees.
 */
async function testerCurrency(testerId: string): Promise<'INR' | 'USD'> {
  return (await paymentDetailsCurrency(testerId)) ?? 'INR'
}

/** The currency of the tester's current payment details, or null when they have none. */
async function paymentDetailsCurrency(testerId: string): Promise<'INR' | 'USD' | null> {
  const account = await prisma.paymentAccount.findFirst({
    where: { userId: testerId, status: 'ACTIVE' },
    select: { paymentType: true },
  })
  return account ? currencyForPaymentType(account.paymentType) : null
}

/**
 * One wallet per currency: a credit in another currency than the tester's
 * payment details would land in a wallet they cannot withdraw from (they
 * request in their payout currency). A tester with no payment details yet has
 * nothing to mismatch, so any currency is accepted.
 */
function assertPaymentDetailsCurrency(paidIn: string | null, currency: string): void {
  if (paidIn && paidIn !== currency) {
    throw new BadRequestError(
      `This tester is paid in ${paidIn}, from their payment details. Record it in ${paidIn}.`,
    )
  }
}

/**
 * Credits and debits per tester and currency, across the whole ledger.
 *
 * Exported for the dashboard (`stats.routes.ts`) so "still owed" there and on
 * the Pending payments tab are computed once, the same way — per tester, never
 * as one global earnings-minus-payouts figure, which would let one tester's
 * overpayment quietly cancel another's balance.
 */
export interface TesterBalance {
  testerId: string
  currency: string
  creditedMinor: bigint
  paidOutMinor: bigint
  /** When the most recent credit was earned — what the Pending payments list is ordered by. */
  lastCreditAt: Date | null
}

export async function testerBalances(): Promise<TesterBalance[]> {
  const grouped = await prisma.transaction.groupBy({
    by: ['counterpartyId', 'currency', 'type'],
    where: {
      type: { in: [TransactionType.TESTER_EARNING, TransactionType.TESTER_PAYOUT] },
      counterpartyId: { not: null },
    },
    _sum: { amountMinor: true },
    _max: { occurredAt: true },
  })
  const balances = new Map<string, TesterBalance>()
  for (const g of grouped) {
    if (!g.counterpartyId) continue
    const key = `${g.counterpartyId}|${g.currency}`
    const row = balances.get(key) ?? {
      testerId: g.counterpartyId,
      currency: g.currency,
      creditedMinor: 0n,
      paidOutMinor: 0n,
      lastCreditAt: null,
    }
    const sum = g._sum.amountMinor ?? 0n
    if (g.type === TransactionType.TESTER_EARNING) {
      row.creditedMinor += sum
      row.lastCreditAt = g._max.occurredAt
    } else row.paidOutMinor += sum
    balances.set(key, row)
  }
  return [...balances.values()]
}

/** What each tester is owed, per currency — a tester paid up to or past their credits owes nothing. */
export async function owedByCurrency(): Promise<{ currency: string; amountMinor: string }[]> {
  const totals = new Map<string, bigint>()
  for (const b of await testerBalances()) {
    const owed = b.creditedMinor - b.paidOutMinor
    if (owed > 0n) totals.set(b.currency, (totals.get(b.currency) ?? 0n) + owed)
  }
  return [...totals].map(([currency, amount]) => ({ currency, amountMinor: amount.toString() }))
}

/**
 * The tester's money. A ledger row carries no status — its type says it all:
 *
 *   credited     every TESTER_EARNING — in the wallet the moment it is recorded
 *   paid out     what actually reached the tester: every TESTER_PAYOUT, minus
 *                the TDS withheld from it
 *   TDS deducted the withheld tax. It is paid to the government on the
 *                tester's behalf, so it is NOT owed to the tester any more —
 *                it leaves the wallet exactly like a payout does
 *   requested    open payout requests — not sent yet, but reserved so the same
 *                balance cannot be asked for twice
 *   available    credited − paid out − TDS deducted − requested
 *
 * A payout's `amountMinor` is the whole amount that left the wallet, and its
 * `tdsAmountMinor` is the part of that which went to the government. A TDS
 * entry on its own (a legacy `tds_history` row) is a payout whose amount IS
 * its TDS, so it deducts the tax and pays the tester nothing.
 *
 * One wallet per currency. Paise and cents are not the same unit, so adding
 * them gave a figure that was no real amount: a ₹1,000 credit to a PayPal
 * tester showed as "$1,000 available" and could be requested as dollars.
 */
interface WalletBalance {
  currency: string
  /** Credited, minus paid out, TDS and requests. What may be withdrawn now. */
  availableMinor: bigint
  /** Every TESTER_EARNING. */
  creditedMinor: bigint
  /** What reached the tester — payouts net of TDS. */
  paidOutMinor: bigint
  /** Tax withheld from payouts and paid to the government. */
  tdsDeductedMinor: bigint
  /** Open payout requests — not yet sent, still reserved against the balance. */
  requestedMinor: bigint
}

/** Every wallet the tester has, one per currency that appears in their rows or requests. */
async function testerWallets(
  testerId: string,
  db: Prisma.TransactionClient = prisma,
): Promise<WalletBalance[]> {
  const [ledger, requested] = await Promise.all([
    db.transaction.groupBy({
      by: ['currency', 'type'],
      where: {
        counterpartyId: testerId,
        type: { in: [TransactionType.TESTER_EARNING, TransactionType.TESTER_PAYOUT] },
      },
      _sum: { amountMinor: true, tdsAmountMinor: true },
    }),
    db.payoutRequest.groupBy({
      by: ['currency'],
      where: { testerId, ...OPEN_REQUEST },
      _sum: { amountMinor: true },
    }),
  ])

  const sums = new Map<string, { credited: bigint; left: bigint; tds: bigint; requested: bigint }>()
  const row = (currency: string) => {
    const existing = sums.get(currency)
    if (existing) return existing
    const fresh = { credited: 0n, left: 0n, tds: 0n, requested: 0n }
    sums.set(currency, fresh)
    return fresh
  }
  for (const g of ledger) {
    if (g.type === TransactionType.TESTER_EARNING) {
      row(g.currency).credited += g._sum.amountMinor ?? 0n
    } else {
      row(g.currency).left += g._sum.amountMinor ?? 0n
      row(g.currency).tds += g._sum.tdsAmountMinor ?? 0n
    }
  }
  for (const r of requested) row(r.currency).requested += r._sum.amountMinor ?? 0n

  return [...sums].map(([currency, s]) => {
    const paidOutMinor = s.left - s.tds
    const availableMinor = s.credited - s.left - s.requested
    return {
      currency,
      creditedMinor: s.credited,
      paidOutMinor: paidOutMinor > 0n ? paidOutMinor : 0n,
      tdsDeductedMinor: s.tds,
      requestedMinor: s.requested,
      availableMinor: availableMinor > 0n ? availableMinor : 0n,
    }
  })
}

/**
 * What the tester is still owed, per currency: every credit minus everything
 * that left the wallet (payouts, TDS included). Money in an open request is
 * still owed, since it has not been sent.
 */
export async function owedToTester(
  testerId: string,
  db: Prisma.TransactionClient = prisma,
): Promise<{ currency: string; owedMinor: bigint }[]> {
  return (await testerWallets(testerId, db))
    .map((w) => ({
      currency: w.currency,
      owedMinor: w.creditedMinor - w.paidOutMinor - w.tdsDeductedMinor,
    }))
    .filter((w) => w.owedMinor > 0n)
    .sort((a, b) => a.currency.localeCompare(b.currency))
}

/** The tester's wallet in one currency — all zeros when they have nothing in it. */
async function payoutBalance(
  testerId: string,
  currency: string,
  db: Prisma.TransactionClient = prisma,
): Promise<WalletBalance> {
  return inCurrency(await testerWallets(testerId, db), currency)
}

function inCurrency(wallets: WalletBalance[], currency: string): WalletBalance {
  return (
    wallets.find((w) => w.currency === currency) ?? {
      currency,
      availableMinor: 0n,
      creditedMinor: 0n,
      paidOutMinor: 0n,
      tdsDeductedMinor: 0n,
      requestedMinor: 0n,
    }
  )
}

/**
 * The wallet response both `/payouts/mine` and `/payouts/:testerId` send: the
 * figures in the tester's payout currency at the top level, as before, and any
 * other currency they still hold money in under `otherWallets`, so a legacy
 * balance in another currency is shown beside it rather than added into it.
 */
async function walletView(testerId: string, currency: string) {
  const wallets = await testerWallets(testerId)
  const main = inCurrency(wallets, currency)
  const text = (w: WalletBalance) => ({
    currency: w.currency,
    availableMinor: w.availableMinor.toString(),
    creditedMinor: w.creditedMinor.toString(),
    paidOutMinor: w.paidOutMinor.toString(),
    tdsDeductedMinor: w.tdsDeductedMinor.toString(),
    requestedMinor: w.requestedMinor.toString(),
  })
  return {
    main,
    fields: {
      ...text(main),
      otherWallets: wallets
        .filter((w) => w.currency !== currency)
        .filter((w) => w.creditedMinor > 0n || w.paidOutMinor > 0n || w.requestedMinor > 0n)
        .sort((a, b) => a.currency.localeCompare(b.currency))
        .map(text),
    },
  }
}

/**
 * §2.3 — what the tester can request right now, and whether they can.
 *
 * Returns the reasons as flags rather than prose so the frontend owns the
 * wording. `canRequest` is the single answer the button should key off; the
 * individual flags explain it.
 */
transactionsRouter.get('/payouts/mine', async (req, res) => {
  if (req.user!.role !== Role.TESTER)
    throw new BadRequestError('Only a tester has a payout balance')

  const [account, openRequest, requester] = await Promise.all([
    prisma.paymentAccount.findFirst({
      where: { userId: req.user!.id, status: 'ACTIVE' },
      select: { id: true, paymentType: true },
    }),
    prisma.payoutRequest.findFirst({
      where: { testerId: req.user!.id, ...OPEN_REQUEST },
      // Its own currency: the wallet's follows the current payment details,
      // which may have changed since the request was made.
      select: { id: true, amountMinor: true, currency: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.user.findUnique({ where: { id: req.user!.id }, select: { emailVerifiedAt: true } }),
  ])
  // The tester asks to be paid in the currency of their payment details.
  const currency = account ? currencyForPaymentType(account.paymentType) : 'INR'
  const { main, fields } = await walletView(req.user!.id, currency)

  const minimumMinor = payoutMinimumMinor(currency)
  const meetsMinimum = main.availableMinor >= minimumMinor
  const emailVerified = Boolean(requester?.emailVerifiedAt)

  res.json({
    data: {
      ...fields,
      minimumMinor: minimumMinor.toString(),
      hasPaymentAccount: Boolean(account),
      meetsMinimum,
      emailVerified,
      openRequest: openRequest
        ? { ...openRequest, amountMinor: openRequest.amountMinor.toString() }
        : null,
      canRequest: Boolean(account) && meetsMinimum && !openRequest && emailVerified,
    },
  })
})

/**
 * §23 "Account details" — an admin's view of a tester's current wallet
 * balance. Same shape and the same `payoutBalance()` as the tester's own
 * `/payouts/mine` above, just admin-targeted: gated by `transaction.read`
 * rather than "is this your own balance", and keyed by a path param instead
 * of the session. Declared after the literal `/payouts/mine` route, not
 * before — Express matches in declaration order, and a `/payouts/:testerId`
 * route declared first would swallow "mine" as a (invalid) testerId.
 */
transactionsRouter.get(
  '/payouts/:testerId',
  requirePermission(PERMISSIONS.TRANSACTION_READ),
  validate({ params: z.object({ testerId: z.string().cuid() }) }),
  async (req, res) => {
    refuseScopedTesterMoney(req.user!)
    const testerId = param(req, 'testerId')
    // A tester who closed their account is still owed what is in the wallet,
    // and is still paid it (POST /transactions), so the admin still sees it.
    const tester = await prisma.user.findFirst({
      where: { id: testerId, role: Role.TESTER },
      select: { id: true },
    })
    if (!tester) throw new NotFoundError('Tester')

    const [account, openRequest] = await Promise.all([
      prisma.paymentAccount.findFirst({
        where: { userId: testerId, status: 'ACTIVE' },
        select: { paymentType: true },
      }),
      // What a payout recorded from the tester's page settles.
      prisma.payoutRequest.findFirst({
        where: { testerId, ...OPEN_REQUEST },
        select: { id: true, amountMinor: true, currency: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
      }),
    ])

    const { fields } = await walletView(
      testerId,
      account ? currencyForPaymentType(account.paymentType) : 'INR',
    )

    res.json({
      data: {
        ...fields,
        paymentType: account?.paymentType ?? null,
        openRequest: openRequest
          ? { ...openRequest, amountMinor: openRequest.amountMinor.toString() }
          : null,
      },
    })
  },
)

const requestPayoutSchema = z.object({
  /**
   * Minor units. Omit to request the whole available balance — the common
   * case, and the one that cannot go stale between reading the page and
   * submitting it.
   */
  amountMinor: z.coerce.bigint().positive().optional(),
  note: z.string().trim().max(500).optional(),
})

/**
 * §2.3 — a tester asks to be paid.
 *
 * Creates a `PayoutRequest`, NOT a ledger row: nothing has been paid, so the
 * wallet's paid-out figure must not move. The request only reserves the amount
 * until an admin pays it outside the platform and records the payout with this
 * request's id. The tester is the only one who can call this for themselves —
 * `testerId` comes from the session and is never read from the body, so a
 * tester cannot request a payout against someone else's balance.
 */
transactionsRouter.post(
  '/payouts/request',
  validate({ body: requestPayoutSchema }),
  async (req, res) => {
    if (req.user!.role !== Role.TESTER) {
      throw new BadRequestError('Only a tester can request a payout')
    }
    await assertEmailVerified(req.user!.id)
    const input = req.body as z.infer<typeof requestPayoutSchema>

    const testerId = req.user!.id
    const request = await prisma.$transaction(async (tx) => {
      // Two submits in parallel would otherwise both read "no open request"
      // and the same balance before either inserts, and the ledger would owe
      // twice what it should. A per-tester advisory lock, held until this
      // transaction ends, makes the second wait and then see the first's row.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payout-request:${testerId}`}))`

      // Read under the lock: a change of payment details takes it too and is
      // refused while a request is open, so the request's currency and the
      // details it points at always agree.
      const account = await tx.paymentAccount.findFirst({
        where: { userId: testerId, status: 'ACTIVE' },
        select: { id: true, paymentType: true },
      })
      if (!account) {
        throw new BadRequestError('Add your payment details before requesting a payout')
      }

      // One open request at a time.
      const openRequest = await tx.payoutRequest.findFirst({
        where: { testerId, ...OPEN_REQUEST },
        select: { id: true },
      })
      if (openRequest) {
        throw new BadRequestError('You already have a payout request in progress')
      }

      // In the currency of the payment details, from that currency's wallet only.
      const currency = currencyForPaymentType(account.paymentType)
      const balance = await payoutBalance(testerId, currency, tx)
      const amountMinor = input.amountMinor ?? balance.availableMinor

      if (amountMinor > balance.availableMinor) {
        throw new BadRequestError('That is more than your available balance')
      }
      if (amountMinor < payoutMinimumMinor(currency)) {
        throw new BadRequestError('That is below the minimum payout amount')
      }

      return tx.payoutRequest.create({
        data: {
          testerId,
          amountMinor,
          currency,
          paymentAccountId: account.id,
          note: input.note,
        },
        select: { id: true, amountMinor: true, currency: true, createdAt: true },
      })
    })

    await recordAudit({
      req,
      action: 'transaction.payout_requested',
      entityType: 'PayoutRequest',
      entityId: request.id,
      after: { amountMinor: request.amountMinor.toString(), currency: request.currency },
    })

    res.status(201).json({ data: { ...request, amountMinor: request.amountMinor.toString() } })
  },
)

/**
 * Cancel an open payout request — the tester's own, or any tester's for an
 * admin who may write transactions.
 *
 * Without this a request nobody wants paid would reserve the balance and block
 * the tester from asking again, with no way out. A request that has already
 * been paid is closed, not open, so it cannot be cancelled. Anyone else gets a
 * 404 rather than a 403: the response must not confirm the request exists.
 */
transactionsRouter.delete(
  '/payouts/requests/:id',
  validate({ params: z.object({ id: z.string().cuid() }) }),
  async (req, res) => {
    const request = await prisma.payoutRequest.findFirst({
      where: { id: param(req, 'id'), ...OPEN_REQUEST },
      select: { id: true, testerId: true, amountMinor: true, currency: true },
    })
    const mayCancel =
      request &&
      (request.testerId === req.user!.id ||
        (hasPermission(req.user!, PERMISSIONS.TRANSACTION_WRITE) && !isScopedSubAdmin(req.user!)))
    if (!request || !mayCancel) throw new NotFoundError('Payout request')

    // Re-checked in the delete itself: an admin paying it at this very moment
    // must win, not have their just-recorded payout's request vanish.
    const removed = await prisma.payoutRequest.deleteMany({
      where: { id: request.id, ...OPEN_REQUEST },
    })
    if (removed.count !== 1) throw new NotFoundError('Payout request')

    await recordAudit({
      req,
      action: 'transaction.payout_request_cancelled',
      entityType: 'PayoutRequest',
      entityId: request.id,
      before: { amountMinor: request.amountMinor.toString(), currency: request.currency },
    })

    if (request.testerId !== req.user!.id) {
      await createNotification({
        userId: request.testerId,
        type: 'TRANSACTION_UPDATED',
        title: 'Your payout request was cancelled',
        link: '/app/tester',
      })
    }

    res.status(204).end()
  },
)

/** §2.3 — a tester's own earnings summary. */
transactionsRouter.get('/summary/mine', async (req, res) => {
  // The wallet's own figures, so "paid out" and "TDS deducted" mean the same
  // thing here as they do on the wallet — one definition, not two.
  const currency = await testerCurrency(req.user!.id)
  const balance = await payoutBalance(req.user!.id, currency)

  res.json({
    data: {
      currency,
      earnedTotalMinor: balance.creditedMinor.toString(),
      paidOutMinor: balance.paidOutMinor.toString(),
      tdsDeductedMinor: balance.tdsDeductedMinor.toString(),
    },
  })
})
