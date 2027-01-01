import { requirePermission } from '@/lib/auth/session'
import { AdminListPage } from '@/components/admin/AdminListPage'
import { ListFilters } from '@/components/admin/ListFilters'
import { SectionTabs, resolveSection } from '@/components/admin/SectionTabs'
import { loadList, parsePage, pageHrefBuilder } from '@/lib/admin/list'
import { formatDate, formatMoney, hasFilter, personName, titleCase } from '@/lib/admin/format'
import type { TableColumn } from '@/components/ds/admin/Table'
import type { PageMeta } from '@/lib/api/types'
import { PAYMENT_METHODS, isOneOf } from '@/lib/domain/enums'
import { OwedPayments } from './owed'

const PAGE_SIZE = 25
const BASE = '/app/admin/transactions'
// Tester payouts only -- customer invoices/payments/refunds are handled
// offline and are never offered or shown through this module (the
// underlying TransactionType enum and every existing CUSTOMER_* row are
// untouched on the API side; this is a UI scope, not a schema change).
const TYPES = ['TESTER_EARNING', 'TESTER_PAYOUT', 'ADJUSTMENT'] as const
const SORT_OPTIONS = [
  { value: 'occurredAt', label: 'Occurred' },
  { value: 'createdAt', label: 'Created' },
  { value: 'amountMinor', label: 'Amount' },
  { value: 'type', label: 'Type' },
  { value: 'reference', label: 'Reference' },
] as const
const SORT_FIELDS = SORT_OPTIONS.map((o) => o.value)

/**
 * §21-27 — Indian / International as real backend categories (`?category=`),
 * not client-side filters over one flat fetch, plus Pending payments, which is
 * not a filter over ledger rows at all but a per-tester balance of what is
 * still owed (see `owed.tsx`). "All transactions" is the flat view and stays
 * the default tab.
 */
const SECTIONS = [
  { value: 'all', label: 'All transactions', icon: 'credit-card' },
  { value: 'indian', label: 'Indian', icon: 'building-2' },
  { value: 'international', label: 'International', icon: 'globe' },
  { value: 'pending', label: 'Pending payments', icon: 'clock' },
] as const

type Category = 'indian' | 'international'

function isCategory(value: string): value is Category {
  return value === 'indian' || value === 'international'
}

interface TransactionRow {
  id: string
  reference: string
  type: string
  /** Minor units, serialised as a string because the column is a BigInt. */
  amountMinor: string
  /** What actually reached the tester, after TDS. Meaningful for a payout. */
  paidAmountMinor: string
  tdsAmountMinor: string | null
  paymentMethod: string | null
  buildOrContestRef: string | null
  currency: string
  description: string | null
  externalRef: string | null
  occurredAt: string
  organisation: { id: string; name: string } | null
  project: { id: string; reference: string } | null
  paymentAccount: {
    id: string
    paymentType: string
    bankName: string | null
    accountNumberLast4: string | null
    paypalEmailMasked: string | null
    paytmNumberLast4: string | null
  } | null
  counterparty: {
    id: string
    firstName: string | null
    lastName: string | null
    role: string
  } | null
}

/**
 * The transactions endpoint adds a `totalsByType` array to the standard page
 * meta — the sum per type across the *whole* filtered set, not just this page.
 * Grouped by currency as well as type: the filtered set can hold a mix (the
 * All and Pending tabs both can), and summing cents and paise together as one
 * number would not be a real amount in either currency.
 */
interface TransactionMeta extends PageMeta {
  totalsByType?: readonly { type: string; currency: string; amountMinor: string }[]
}

/**
 * `/app/admin/transactions` — the money ledger.
 *
 * Bookkeeping only. §5 of the agreement puts gateway integration out of scope,
 * so nothing here moves money: a row is a record that someone was invoiced or
 * paid, entered by an admin.
 *
 * The totals strip sums the whole filtered result set rather than the current
 * page, which is the only version of that number worth showing — a per-page
 * subtotal of an arbitrary 25 rows means nothing.
 */
export default async function TransactionsPage({
  searchParams,
}: {
  searchParams: Promise<{
    type?: string
    page?: string
    sort?: string
    order?: string
    section?: string
    search?: string
    paymentMethod?: string
    financeYear?: string
    month?: string
  }>
}) {
  await requirePermission('transaction.read')

  const params = await searchParams
  const section = resolveSection(SECTIONS, params.section)
  const tabs = <SectionTabs basePath={BASE} tabs={SECTIONS} active={section} />
  if (section === 'pending') return <OwedPayments params={params} tabs={tabs} />

  const category = isCategory(section) ? section : undefined
  // `selectedType` is what the user explicitly chose (or nothing) -- used
  // for the filter select's displayed value and the "is a filter applied"
  // check. `type`, sent to the API, is floored to every tester-payout type
  // when nothing was chosen, rather than left unscoped: an unscoped list
  // must never fall through to the flat underlying query, which would
  // otherwise also return CUSTOMER_* rows.
  const selectedType = TYPES.includes(params.type as (typeof TYPES)[number])
    ? params.type
    : undefined
  const type = selectedType ?? TYPES.join(',')
  const paymentMethod = isOneOf(
    PAYMENT_METHODS,
    params.paymentMethod as (typeof PAYMENT_METHODS)[number],
  )
    ? params.paymentMethod
    : undefined
  const financeYear = /^\d{4}$/.test(params.financeYear ?? '') ? params.financeYear : undefined
  const month = /^\d{4}-\d{2}$/.test(params.month ?? '') ? params.month : undefined
  const sort = SORT_FIELDS.includes(params.sort as (typeof SORT_FIELDS)[number])
    ? params.sort
    : undefined
  const order = params.order === 'asc' ? 'asc' : params.order === 'desc' ? 'desc' : undefined
  const page = parsePage(params.page)

  // What the API's `listQuery` expects — keyed `category`. The organisation
  // wallet's escrow rows (locked for a build, released) are left out: they are
  // not tester money, and the wallet page lists them.
  const apiQuery = {
    category,
    type,
    paymentMethod,
    financeYear,
    month,
    sort,
    order,
    excludeEscrow: 'true',
  }
  // What a page URL (pagination, filter resubmission, CSV export) needs to
  // carry so the NEXT request reconstructs the same tab — keyed `section`,
  // matching what `resolveSection` reads back above. These are deliberately
  // two different keys for the same value: `category` only means something
  // to the API query; the page itself only ever reads `section` from the URL.
  const pageParams = {
    section: category,
    type: selectedType,
    paymentMethod,
    financeYear,
    month,
    sort,
    order,
  }

  const result = await loadList<TransactionRow>('transactions', {
    page,
    limit: PAGE_SIZE,
    query: apiQuery,
  })

  const totals = 'items' in result ? ((result.meta as TransactionMeta).totalsByType ?? []) : []
  // One tile per type, but a type can carry more than one currency (the All
  // and Pending tabs aren't currency-filtered) — grouped here so each tile
  // lists every currency it actually holds instead of merging them. INR is
  // always labelled Indian and anything else International, the same split
  // `categoryFilter` on the API side uses to bucket the Indian/International
  // tabs themselves — not a currency code on its own, which wouldn't say
  // which pile of money an admin is looking at.
  const totalsByType = new Map<string, { currency: string; amountMinor: string; label: string }[]>()
  for (const t of totals) {
    const amounts = totalsByType.get(t.type) ?? []
    amounts.push({
      currency: t.currency,
      amountMinor: t.amountMinor,
      label: t.currency === 'INR' ? 'Indian' : 'International',
    })
    totalsByType.set(t.type, amounts)
  }
  // Indian first, then International, everywhere this renders — matching the
  // tab order above — rather than whatever order the database happened to
  // group them in.
  for (const amounts of totalsByType.values()) {
    amounts.sort((a, b) => (a.currency === 'INR' ? -1 : b.currency === 'INR' ? 1 : 0))
  }

  const columns: readonly TableColumn<TransactionRow>[] = [
    {
      key: 'reference',
      header: 'Reference',
      render: (row) => row.reference,
      renderSecondary: (row) =>
        row.description ?? row.buildOrContestRef ?? row.externalRef ?? undefined,
    },
    {
      key: 'type',
      header: 'Type',
      render: (row) => titleCase(row.type),
    },
    {
      key: 'counterparty',
      header: 'Counterparty',
      render: (row) => personName(row.counterparty) || '—',
      renderSecondary: (row) => row.organisation?.name ?? undefined,
    },
    {
      key: 'amount',
      header: 'Amount',
      align: 'right',
      render: (row) => (
        <span style={{ fontVariantNumeric: 'tabular-nums' }}>
          {formatMoney(row.amountMinor, row.currency)}
        </span>
      ),
    },
    // The Indian tab carries the tax columns the brief asks for: TDS withheld
    // and what actually reached the tester after it. Only a payout has a net
    // paid figure — on a credit it would read as a meaningless zero.
    ...(category === 'indian'
      ? ([
          {
            key: 'netPaid',
            header: 'Net paid',
            align: 'right',
            render: (row) =>
              row.type === 'TESTER_PAYOUT' ? (
                <span style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {formatMoney(row.paidAmountMinor, row.currency)}
                </span>
              ) : (
                '—'
              ),
          },
          {
            key: 'tds',
            header: 'TDS',
            align: 'right',
            render: (row) =>
              row.tdsAmountMinor ? (
                <span style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {formatMoney(row.tdsAmountMinor, row.currency)}
                </span>
              ) : (
                '—'
              ),
          },
        ] satisfies TableColumn<TransactionRow>[])
      : []),
    ...(category === 'international'
      ? ([
          {
            key: 'paymentMethod',
            header: 'Payment method',
            render: (row) => (row.paymentMethod ? titleCase(row.paymentMethod) : '—'),
            renderSecondary: (row) =>
              row.paymentAccount
                ? (row.paymentAccount.bankName ??
                  row.paymentAccount.paypalEmailMasked ??
                  (row.paymentAccount.accountNumberLast4
                    ? `•••• ${row.paymentAccount.accountNumberLast4}`
                    : undefined) ??
                  (row.paymentAccount.paytmNumberLast4
                    ? `•••• ${row.paymentAccount.paytmNumberLast4}`
                    : undefined))
                : undefined,
          },
        ] satisfies TableColumn<TransactionRow>[])
      : []),
    {
      key: 'occurred',
      header: 'Occurred',
      align: 'right',
      render: (row) => formatDate(row.occurredAt),
    },
  ]

  const CATEGORY_DESCRIPTION: Record<'all' | Category, string> = {
    all: 'Every credit and payout, recorded by hand. A credit is money owed to a tester; a payout is money already sent. Nothing here moves money — the ledger is bookkeeping, and settlement happens outside the platform.',
    indian:
      'Credits and payouts that go through an Indian bank account or Paytm — or, for rows recorded before a payment method was attached, priced in INR.',
    international:
      'Credits and payouts that go through an international bank account or PayPal — or, for rows recorded before a payment method was attached, priced outside INR.',
  }

  return (
    <AdminListPage
      eyebrow="Operations"
      title="Transactions"
      description={CATEGORY_DESCRIPTION[category ?? 'all']}
      crumbs={[{ label: 'Transactions' }]}
      result={result}
      columns={columns}
      rowKey={(row) => row.id}
      rowHref={(row) => `${BASE}/${row.id}`}
      hrefFor={pageHrefBuilder(BASE, pageParams)}
      filtered={hasFilter([selectedType, paymentMethod, financeYear, month])}
      permission="transaction.read"
      emptyIcon="credit-card"
      emptyTitle={
        category === 'indian'
          ? 'No Indian transactions yet'
          : category === 'international'
            ? 'No international transactions yet'
            : 'No transactions yet'
      }
      emptyDescription="Record a credit or a payout and it appears here."
      tabs={tabs}
      toolbar={
        <div
          style={{
            display: 'flex',
            gap: 'var(--space-3)',
            alignItems: 'flex-end',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ flex: 1, minWidth: 280 }}>
            <ListFilters
              action={BASE}
              hidden={{ section: category }}
              selects={[
                {
                  name: 'type',
                  label: 'Type',
                  options: TYPES,
                  value: selectedType,
                  allLabel: 'All types',
                },
                {
                  name: 'paymentMethod',
                  label: 'Payment method',
                  options: PAYMENT_METHODS,
                  value: paymentMethod,
                  allLabel: 'All methods',
                },
              ]}
              texts={
                category
                  ? [
                      {
                        name: 'financeYear',
                        label: 'Finance year',
                        value: financeYear,
                        placeholder: '2025',
                        maxLength: 4,
                      },
                      {
                        name: 'month',
                        label: 'Month',
                        value: month,
                        placeholder: '2026-03',
                        maxLength: 7,
                      },
                    ]
                  : []
              }
              sort={{ name: 'sort', orderName: 'order', options: SORT_OPTIONS, value: sort, order }}
            />
          </div>
        </div>
      }
      summary={
        totalsByType.size > 0 ? (
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 'var(--space-5)',
              padding: 'var(--space-5)',
              border: '1px solid var(--border-default)',
              borderRadius: 'var(--radius-card)',
              background: 'var(--surface-raised)',
            }}
          >
            {Array.from(totalsByType.entries()).map(([type, amounts]) => (
              <div
                key={type}
                style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-1)' }}
              >
                <span className="c4t-eyebrow" style={{ color: 'var(--text-muted)' }}>
                  {titleCase(type)}
                </span>
                {/*
                  One line per currency actually present, not one merged
                  number — the All and Pending tabs can hold more than one
                  (an international tester's $ rows sitting alongside Indian
                  ₹ rows), and adding their minor units together before
                  picking a symbol would produce a number that is not a real
                  amount in any currency. Labelled Indian/International, not
                  just left to the ₹/$ to say which is which.
                */}
                {amounts.map(({ currency, amountMinor, label }) => (
                  <span
                    key={currency}
                    style={{ display: 'flex', alignItems: 'baseline', gap: 'var(--space-2)' }}
                  >
                    {/* Only shown when this tile actually mixes currencies —
                        on the Indian/International tabs there is exactly one,
                        and the tab itself already says which. */}
                    {amounts.length > 1 ? (
                      <span
                        style={{
                          fontSize: 'var(--type-body-sm-size)',
                          color: 'var(--text-secondary)',
                          minWidth: '5.5em',
                        }}
                      >
                        {label}
                      </span>
                    ) : null}
                    <span
                      style={{
                        fontVariantNumeric: 'tabular-nums',
                        fontWeight: 'var(--fw-semibold)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      {formatMoney(amountMinor, currency)}
                    </span>
                  </span>
                ))}
              </div>
            ))}
          </div>
        ) : null
      }
    />
  )
}
