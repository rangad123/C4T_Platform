import { randomUUID } from 'node:crypto'
import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { DetailShell } from '@/components/admin/DetailShell'
import { Panel } from '@/components/admin/Panel'
import { Button } from '@/components/ds/core/Button'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { Icon } from '@/components/ds/core/Icon'
import { Field } from '@/components/ds/forms/Field'
import { Input } from '@/components/ds/forms/Input'
import { Select, type SelectOption } from '@/components/ds/forms/Select'
import { Textarea } from '@/components/ds/forms/Textarea'
import { serverFetch, serverFetchPage } from '@/lib/api/server'
import { ApiError, type ValidationDetail } from '@/lib/api/types'
import { personName, titleCase } from '@/lib/admin/format'
import { requirePermission } from '@/lib/auth/session'
import { formTrimmed } from '@/lib/form-data'
import { PAYMENT_METHOD_OPTIONS } from '@/lib/domain/enums'

/**
 * `/app/admin/transactions/new` — record a ledger entry.
 *
 * §2.2 gives an Admin the ability to record payment and billing rows against a
 * project, a Customer or a Tester. §5 keeps payment gateway integration out of
 * scope, so this form writes a RECORD and nothing else: no card is charged, no
 * payout is sent. The page says that in as many words, because "record a
 * payout" and "pay someone" are one click apart and only one of them is true.
 *
 * MONEY. `amountMinor` is a BigInt column. The admin types major units (rupees
 * and paise); `toMinorUnits` converts by string surgery, never by
 * `amount * 100` — 19.99 * 100 is 1998.9999999999998 in IEEE 754, which would
 * round to ₹19.98 or ₹19.99 depending on which way the coercion fell, and a
 * ledger that is a paisa out is a ledger nobody trusts.
 *
 * FORM STATE. There is no client JavaScript here. A rejected submit redirects
 * back with the values in the query string, so the admin gets an error message
 * and keeps everything they typed.
 */

const BASE = '/app/admin/transactions'

// Tester payouts only -- see the same note in ../page.tsx. Customer
// invoices/payments/refunds are handled offline and are not offered here;
// the API's TransactionType enum and CUSTOMER_TYPES coherence rule are
// untouched, this form just never sends those values.
const TYPES = ['TESTER_EARNING', 'TESTER_PAYOUT', 'ADJUSTMENT'] as const

/** Mirrors the API's own coherence rule, so the message arrives without a round trip. */
const COUNTERPARTY_REQUIRED: readonly string[] = ['TESTER_EARNING', 'TESTER_PAYOUT']

const CURRENCIES = ['INR', 'USD', 'EUR', 'GBP'] as const

/**
 * Named for what the entry DOES to the tester's wallet, not for the enum
 * behind it. The buttons that link here say "Credit" and "Debit", and a form
 * that then offered "Tester earning" and "Tester payout" would read as a
 * different thing arrived at by accident. The stored value is unchanged.
 */
const TYPE_LABELS: Record<(typeof TYPES)[number], string> = {
  TESTER_EARNING: 'Credit — add funds to the tester’s wallet',
  TESTER_PAYOUT: 'Debit — record a bank transfer to the tester',
  ADJUSTMENT: 'Adjustment',
}

const TYPE_OPTIONS: readonly SelectOption[] = TYPES.map((type) => ({
  value: type,
  label: TYPE_LABELS[type],
}))
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

/** The keys the form echoes back through the URL when a submit is rejected. */
const ECHO_KEYS = [
  'type',
  'amount',
  'tdsAmount',
  'payoutRequestId',
  'currency',
  'projectId',
  'buildId',
  'counterpartyId',
  'description',
  'externalRef',
  'occurredAt',
  'paymentMethod',
  'buildOrContestRef',
  // The form key. Echoed on a refusal, so a retry after a failure that the
  // API did in fact record is recognised as the same payout.
  'key',
] as const

type EchoKey = (typeof ECHO_KEYS)[number]
type Echo = Partial<Record<EchoKey, string>>

/**
 * Major units → an integer string of minor units.
 *
 * Accepts `1500`, `1500.5`, `1500.50` and a pasted `1,500.50`. Returns null for
 * anything else, including zero and negatives — the API requires a positive
 * amount, and a negative correction is recorded as an ADJUSTMENT or a REFUND
 * rather than as a negative row.
 *
 * The result is only ever a digit string, which matters: the API coerces it with
 * `BigInt()`, and `BigInt('19.99')` throws rather than validating.
 */
function toMinorUnits(input: string): string | null {
  const cleaned = input.replace(/[\s,]/g, '')
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null

  const [whole, fraction = ''] = cleaned.split('.')
  const minor = `${whole}${`${fraction}00`.slice(0, 2)}`.replace(/^0+(?=\d)/, '')

  if (/^0+$/.test(minor)) return null
  // 15 digits of paise is ₹10 trillion. Beyond that the column would overflow
  // and the insert would fail as a 500, so it is rejected here as a value.
  if (minor.length > 15) return null
  return minor
}

/** The first field-level message from a 422, which is far more use than "Validation failed". */
function firstDetail(details: unknown): string | null {
  if (!Array.isArray(details)) return null
  const first = details[0] as Partial<ValidationDetail> | undefined
  if (!first?.message) return null
  return first.field ? `${first.field}: ${first.message}` : first.message
}

function backToForm(message: string, echo: Echo): string {
  const sp = new URLSearchParams()
  for (const key of ECHO_KEYS) {
    const value = echo[key]
    if (value) sp.set(key, value)
  }
  sp.set('error', message.slice(0, 240))
  return `${BASE}/new?${sp.toString()}`
}

async function recordTransaction(formData: FormData): Promise<void> {
  'use server'
  await requirePermission('transaction.write')

  const echo: Echo = {}
  for (const key of ECHO_KEYS) {
    const value = formTrimmed(formData, key)
    if (value) echo[key] = value
  }

  const type = echo.type ?? ''
  const currency = (echo.currency ?? 'INR').toUpperCase()
  const occurredAt = echo.occurredAt ?? ''
  const amountMinor = toMinorUnits(echo.amount ?? '')
  // A TDS of zero is no TDS: "0" and "0.00" were refused as invalid.
  const noTds = !echo.tdsAmount || /^0*(\.0{1,2})?$/.test(echo.tdsAmount.replace(/[\s,]/g, ''))
  const tdsAmountMinor = noTds ? null : toMinorUnits(echo.tdsAmount ?? '')

  if (!(TYPES as readonly string[]).includes(type)) {
    redirect(backToForm('Choose a transaction type.', echo))
  }
  if (!noTds && !tdsAmountMinor) {
    redirect(
      backToForm(
        'Enter TDS in major units with at most two decimal places, or leave it blank.',
        echo,
      ),
    )
  }
  if (!(CURRENCIES as readonly string[]).includes(currency)) {
    redirect(backToForm('Choose a currency.', echo))
  }
  if (!amountMinor) {
    redirect(
      backToForm(
        'Enter an amount greater than zero, in major units with at most two decimal places.',
        echo,
      ),
    )
  }
  if (occurredAt && !DATE_ONLY.test(occurredAt)) {
    redirect(backToForm('Enter the date it occurred as a calendar date.', echo))
  }
  const label = titleCase(type).toLowerCase()
  if (COUNTERPARTY_REQUIRED.includes(type) && !echo.counterpartyId) {
    redirect(backToForm(`Pick a tester — a ${label} needs one.`, echo))
  }

  let createdId: string | null = null
  let failure: string | null = null

  try {
    const created = await serverFetch<{ id: string }>('transactions', {
      method: 'POST',
      body: {
        type,
        amountMinor,
        currency,
        ...(tdsAmountMinor ? { tdsAmountMinor } : {}),
        ...(echo.payoutRequestId ? { payoutRequestId: echo.payoutRequestId } : {}),
        // A resubmitted payout form returns the payout it already recorded.
        ...(type === 'TESTER_PAYOUT' && echo.key ? { key: echo.key } : {}),
        ...(echo.projectId ? { projectId: echo.projectId } : {}),
        ...(echo.buildId ? { buildId: echo.buildId } : {}),
        ...(echo.counterpartyId ? { counterpartyId: echo.counterpartyId } : {}),
        ...(echo.description ? { description: echo.description.slice(0, 1000) } : {}),
        ...(echo.externalRef ? { externalRef: echo.externalRef.slice(0, 120) } : {}),
        ...(occurredAt ? { occurredAt } : {}),
        ...(echo.paymentMethod ? { paymentMethod: echo.paymentMethod } : {}),
        ...(echo.buildOrContestRef
          ? { buildOrContestRef: echo.buildOrContestRef.slice(0, 160) }
          : {}),
      },
    })
    createdId = created.id
  } catch (err) {
    if (err instanceof ApiError) {
      failure = firstDetail(err.details) ?? err.message
      // The key already recorded a different payout. Echoed back, it was
      // refused again on every retry and on a reload of the same address; the
      // form comes back with a fresh one, and the message says to check first.
      if (err.status === 409) delete echo.key
    } else {
      failure = 'The transactions service is unreachable. Try again in a moment.'
    }
  }

  if (!createdId) {
    redirect(backToForm(failure ?? 'The entry was not recorded. Try again.', echo))
  }

  revalidatePath(BASE)
  redirect(`${BASE}/${createdId}`)
}

interface ProjectRow {
  id: string
  reference: string
  title: string
  organisation: { id: string; name: string } | null
}
interface TesterRow {
  id: string
  email: string
  firstName: string | null
  lastName: string | null
}

/**
 * A tolerant list read for a picker.
 *
 * A sub-admin can hold `transaction.write` without `organisation.read` or
 * `user.read`. That must not blow up the page — the picker renders empty with a
 * line saying so, and the fields that do not need it still work.
 */
async function loadRows<T>(
  path: string,
  query: Record<string, string | number>,
): Promise<{ rows: T[]; failed: boolean }> {
  try {
    const { data } = await serverFetchPage<T>(path, { query })
    return { rows: data, failed: false }
  } catch {
    return { rows: [], failed: true }
  }
}

/**
 * One record, for a value the form carries rather than picks. Null on any
 * failure — the caller falls back to naming the id, which is worse to read
 * but still correct, rather than failing the whole page over a label.
 */
async function loadOne<T>(path: string): Promise<T | null> {
  try {
    return await serverFetch<T>(path)
  } catch {
    return null
  }
}

/** 100 is the API's maximum page size, so a picker shows at most that many. */
const PICKER_LIMIT = 100

/**
 * The hint under a picker, which has three jobs: name the missing permission
 * when the list could not be read, say so when nothing exists yet, and admit
 * when the list is truncated rather than letting an admin conclude a record is
 * missing.
 */
function pickerHint(args: {
  failed: boolean
  count: number
  permission: string
  empty: string
  hint: string
}): string {
  if (args.failed) {
    return `This list could not be loaded. Ask an administrator for the ${args.permission} permission.`
  }
  if (args.count === 0) return args.empty
  if (args.count === PICKER_LIMIT) return `${args.hint} Showing the first ${PICKER_LIMIT}.`
  return args.hint
}

export default async function NewTransactionPage({
  searchParams,
}: {
  searchParams: Promise<Partial<Record<EchoKey | 'error', string>>>
}) {
  await requirePermission('transaction.write')

  const params = await searchParams

  /**
   * Arrived from a tester's own record — the "Credit"/"Debit" buttons there
   * link here with the tester already decided. That one fact changes two
   * things below: the counterparty is carried rather than picked, and the
   * project list narrows to the projects that tester is actually on.
   */
  const fixedTesterId = params.counterpartyId ?? ''

  const [projects, testers, fixedTester, fixedWallet] = await Promise.all([
    loadRows<ProjectRow>('projects', {
      limit: PICKER_LIMIT,
      sort: 'title',
      order: 'asc',
      /**
       * `GET /projects` already filters on assignment, so this needs no new
       * endpoint. Offering every project on the platform invited an entry
       * filed against work the tester was never on — and the list is long
       * enough that picking the neighbouring row is easy to do by accident.
       *
       * The status narrowing matters as much as the filter: `testerId` alone
       * means "ever assigned", which includes projects the tester was REMOVED
       * from or only ever INVITED to. Neither is somewhere to send money.
       */
      ...(fixedTesterId
        ? { testerId: fixedTesterId, testerAssignmentStatus: 'ACCEPTED,ACTIVE,COMPLETED' }
        : {}),
    }),
    // Only loaded when there is actually a picker to fill.
    fixedTesterId
      ? Promise.resolve({ rows: [] as TesterRow[], failed: false })
      : loadRows<TesterRow>('users', {
          limit: PICKER_LIMIT,
          role: 'TESTER',
          status: 'ACTIVE',
          sort: 'email',
          order: 'asc',
        }),
    fixedTesterId ? loadOne<TesterRow>(`users/${fixedTesterId}`) : Promise.resolve(null),
    // The tester's payout currency, for a link that did not say (the Credit
    // link on a project's assignments): a credit must match it, and the
    // form's INR default was refused for every tester paid in dollars.
    fixedTesterId && !params.currency
      ? loadOne<{ currency: string; paymentType: string | null }>(
          `transactions/payouts/${fixedTesterId}`,
        )
      : Promise.resolve(null),
  ])
  const defaultCurrency =
    params.currency ?? (fixedWallet?.paymentType ? fixedWallet.currency : 'INR')

  const projectOptions: SelectOption[] = projects.rows.map((project) => ({
    value: project.id,
    label: project.organisation
      ? `${project.reference} · ${project.title} — ${project.organisation.name}`
      : `${project.reference} · ${project.title}`,
  }))
  const testerOptions: SelectOption[] = testers.rows.map((tester) => ({
    value: tester.id,
    label: `${personName(tester)} — ${tester.email}`,
  }))

  // Today in India: the UTC date was still yesterday until 05:30 IST.
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  const error = params.error?.slice(0, 240)

  return (
    <DetailShell
      crumbs={[{ label: 'Transactions', href: BASE }, { label: 'New entry' }]}
      eyebrow="Operations"
      title="Record a transaction"
      subtitle="An invoice, a payment, a tester's earning or a payout. One row per event."
      aside={
        <>
          <Panel title="This records a payment, it does not make one">
            <p
              style={{
                margin: 0,
                color: 'var(--text-secondary)',
                fontSize: 'var(--type-body-sm-size)',
                lineHeight: 1.55,
              }}
            >
              Payment gateway integration is out of scope, so saving this form moves no money.
              Sending a payout, collecting an invoice and refunding a customer all still happen in
              your bank or your accounting package. This is the record of it.
            </p>
          </Panel>

          <Panel title="What happens on save">
            <ul
              style={{
                margin: 0,
                paddingLeft: 'var(--space-6)',
                display: 'flex',
                flexDirection: 'column',
                gap: 'var(--space-3)',
                color: 'var(--text-secondary)',
                fontSize: 'var(--type-body-sm-size)',
                lineHeight: 1.55,
              }}
            >
              <li>The entry gets a reference and appears in the ledger.</li>
              <li>
                A credit adds to the tester’s wallet at once. A debit is a bank transfer: record it
                after the money has been sent. If the tester has asked to be paid, it settles that
                request; if not, it is taken from what they have available to withdraw.
              </li>
              <li>
                The counterparty, if there is one, is notified that a transaction was recorded.
              </li>
              {params.payoutRequestId ? (
                <li>This settles the tester’s open payout request and closes it.</li>
              ) : null}
              <li>
                A row is written to the audit log against your account, and the amount, currency and
                type can no longer be edited.
              </li>
            </ul>
          </Panel>
        </>
      }
    >
      <Panel
        title="Entry"
        description="Amounts are entered in major units and stored as an integer number of minor units."
      >
        <form
          action={recordTransaction}
          style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-6)' }}
        >
          {error ? (
            <p
              role="alert"
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: 'var(--space-3)',
                margin: 0,
                padding: 'var(--space-4) var(--space-5)',
                background: 'var(--status-error-bg)',
                color: 'var(--status-error-fg)',
                border: '1px solid var(--border-default)',
                borderRadius: 'var(--radius-card)',
                fontSize: 'var(--type-body-sm-size)',
                lineHeight: 1.5,
              }}
            >
              <Icon name="alert-triangle" size={18} />
              <span>{error}</span>
            </p>
          ) : null}

          {/* One per rendered form, echoed back on a refusal, so a resubmit
              finds the payout it already recorded. Inside the form: placed in
              the side panel it was never submitted. */}
          <input
            type="hidden"
            name="key"
            value={/^[A-Za-z0-9_-]{8,100}$/.test(params.key ?? '') ? params.key : randomUUID()}
          />

          {/* Set when this form was opened from a tester's payout request:
              recording the payout closes that request in the same step. */}
          {params.payoutRequestId ? (
            <input type="hidden" name="payoutRequestId" value={params.payoutRequestId} />
          ) : null}

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
              gap: 'var(--space-6)',
            }}
          >
            <Field label="Type" htmlFor="type" required hint="What kind of event this row records.">
              <Select
                id="type"
                name="type"
                required
                defaultValue={params.type ?? ''}
                placeholder="Choose a type"
                options={TYPE_OPTIONS}
              />
            </Field>

            <Field
              label="Amount"
              htmlFor="amount"
              required
              hint="Major units, up to two decimal places — 1500.50 is stored as 150050."
            >
              <Input
                id="amount"
                name="amount"
                required
                inputMode="decimal"
                autoComplete="off"
                placeholder="1500.00"
                defaultValue={params.amount ?? ''}
                style={{ fontVariantNumeric: 'tabular-nums' }}
              />
            </Field>

            <Field
              label="TDS withheld"
              htmlFor="tdsAmount"
              hint="Optional, payouts only. What the tester receives is the amount minus this."
            >
              <Input
                id="tdsAmount"
                name="tdsAmount"
                inputMode="decimal"
                autoComplete="off"
                placeholder="0.00"
                defaultValue={params.tdsAmount ?? ''}
                style={{ fontVariantNumeric: 'tabular-nums' }}
              />
            </Field>

            <Field
              label="Currency"
              htmlFor="currency"
              hint="A credit must match the tester's payment details: INR for an Indian bank account or Paytm, USD for a non-Indian bank account or PayPal. A payout in another currency is accepted up to what the tester holds in it. Filled in when this form is opened from the tester's record."
            >
              <Select
                id="currency"
                name="currency"
                defaultValue={defaultCurrency}
                options={CURRENCIES}
              />
            </Field>

            <Field
              label="Occurred on"
              htmlFor="occurredAt"
              hint="The date of the event, not the date you entered it."
            >
              <Input
                id="occurredAt"
                name="occurredAt"
                type="date"
                defaultValue={params.occurredAt ?? today}
              />
            </Field>

            <Field
              label="External reference"
              htmlFor="externalRef"
              hint="The invoice number, UTR or payout batch id this row mirrors."
            >
              <Input
                id="externalRef"
                name="externalRef"
                maxLength={120}
                autoComplete="off"
                placeholder="INV-2026-0142"
                defaultValue={params.externalRef ?? ''}
              />
            </Field>

            <Field
              label="Payment method"
              htmlFor="paymentMethod"
              hint="Drives whether this row appears under Indian or International."
            >
              <Select
                id="paymentMethod"
                name="paymentMethod"
                defaultValue={params.paymentMethod ?? ''}
                options={[{ value: '', label: 'Not set' }, ...PAYMENT_METHOD_OPTIONS]}
              />
            </Field>

            <Field
              label="Build / contest reference"
              htmlFor="buildOrContestRef"
              hint="Free text — only needed if this isn't already covered by the linked project."
            >
              <Input
                id="buildOrContestRef"
                name="buildOrContestRef"
                maxLength={160}
                autoComplete="off"
                defaultValue={params.buildOrContestRef ?? ''}
              />
            </Field>
          </div>

          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 'var(--space-6)',
              paddingTop: 'var(--space-6)',
              borderTop: '1px solid var(--border-subtle)',
            }}
          >
            <Field
              label="Project"
              htmlFor="projectId"
              hint={pickerHint({
                failed: projects.failed,
                count: projectOptions.length,
                permission: 'project.read',
                empty: fixedTesterId
                  ? 'This tester is not on any project yet.'
                  : 'No projects exist yet.',
                hint: fixedTesterId
                  ? 'Optional. Only the projects this tester is on.'
                  : 'Optional. Attach the entry to the project it was billed against.',
              })}
            >
              <Select
                id="projectId"
                name="projectId"
                defaultValue={params.projectId ?? ''}
                placeholder="No project"
                options={projectOptions}
              />
            </Field>

            {/*
              Carried, not chosen. A build only reaches this form from the
              "Pay" link on a tester's assignment, which already knows which
              build the work was for — so there is nothing here to pick, and a
              picker would need every build of every project loaded to offer
              one. The API rejects a build that does not belong to the project
              above, so this cannot quietly file a payout against the wrong one.
            */}
            {params.buildId ? <input type="hidden" name="buildId" value={params.buildId} /> : null}

            {/*
              Carried, not chosen — the same treatment `buildId` gets above.
              This form is reached from the tester's own record, so who the
              entry is for is already settled; re-asking turned a decided fact
              back into a question, with every active tester listed as if any
              of them were a plausible answer.

              Still posted, as a hidden field: the action's own
              `COUNTERPARTY_REQUIRED` check reads `counterpartyId`, and a
              payout with no counterparty is refused there.
            */}
            {fixedTesterId ? (
              <>
                <input type="hidden" name="counterpartyId" value={fixedTesterId} />
                <Field label="Counterparty" hint="Set by the tester record this was opened from.">
                  <p
                    style={{
                      margin: 0,
                      padding: 'var(--space-4) 0',
                      color: 'var(--text-primary)',
                      fontSize: 'var(--type-body-md-size)',
                    }}
                  >
                    {fixedTester
                      ? `${personName(fixedTester)} — ${fixedTester.email}`
                      : 'The tester this entry is for.'}
                  </p>
                </Field>
              </>
            ) : (
              <Field
                label="Counterparty"
                htmlFor="counterpartyId"
                hint={pickerHint({
                  failed: testers.failed,
                  count: testerOptions.length,
                  permission: 'tester.read',
                  empty: 'No active testers exist yet.',
                  hint: 'Active testers only. Required for a tester earning and a tester payout.',
                })}
              >
                <Select
                  id="counterpartyId"
                  name="counterpartyId"
                  defaultValue={params.counterpartyId ?? ''}
                  placeholder="No counterparty"
                  options={testerOptions}
                />
              </Field>
            )}

            <Field
              label="Description"
              htmlFor="description"
              hint="What the amount covers. The counterparty sees this in their portal."
            >
              <Textarea
                id="description"
                name="description"
                rows={4}
                maxLength={1000}
                defaultValue={params.description ?? ''}
                placeholder="Sprint 4 regression pass, 12 testers"
              />
            </Field>
          </div>

          <div style={{ display: 'flex', gap: 'var(--space-4)', flexWrap: 'wrap' }}>
            <SubmitButton variant="primary" pendingLabel="Recording…">
              Record the transaction
            </SubmitButton>
            <Button href={BASE} variant="secondary">
              Cancel
            </Button>
          </div>
        </form>
      </Panel>
    </DetailShell>
  )
}
