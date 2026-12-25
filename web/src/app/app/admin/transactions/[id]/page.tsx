import Link from 'next/link'
import { notFound } from 'next/navigation'
import { DetailShell } from '@/components/admin/DetailShell'
import { Notice, type NoticeCopy } from '@/components/admin/Notice'
import { Panel } from '@/components/admin/Panel'
import { DescriptionList, type DescriptionItem } from '@/components/admin/DescriptionList'
import { RoleBadge } from '@/components/admin/StatusBadge'
import { Badge } from '@/components/ds/core/Badge'
import { Button } from '@/components/ds/core/Button'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { EmptyState } from '@/components/ds/admin/EmptyState'
import { Field } from '@/components/ds/forms/Field'
import { Input } from '@/components/ds/forms/Input'
import { Select } from '@/components/ds/forms/Select'
import { Textarea } from '@/components/ds/forms/Textarea'
import { serverFetch } from '@/lib/api/server'
import { ApiError } from '@/lib/api/types'
import { formatDate, formatMoney, personName, titleCase } from '@/lib/admin/format'
import { hasPermission, requirePermission } from '@/lib/auth/session'
import { saveTransactionDetails, savePayoutDetails, removePayoutAction } from './actions'
import { PAYMENT_METHOD_OPTIONS } from '@/lib/domain/enums'

/**
 * `/app/admin/transactions/[id]` — one ledger entry.
 *
 * §2.2 "Transactions": a payment or billing RECORD tied to a project, a
 * Customer or a Tester. §5 excludes gateway integration, so this page never
 * moves money — a row is the record of something that happened in a bank or an
 * accounting package, and the copy says so.
 *
 * A row has no status: its type says what it is (an earning is a credit, a
 * payout is a debit that has already been paid).
 *
 * Amount, currency, type and the linked records are read-only: the API's patch
 * schema accepts only description, externalRef and the payout details. A wrong
 * amount is corrected by recording an ADJUSTMENT against it, not by editing
 * history.
 */

const BASE = '/app/admin/transactions'

interface TransactionDetail {
  id: string
  reference: string
  type: string
  /** Minor units. A BigInt column, serialised as a string — never parse it as a float. */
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
  createdAt: string
  organisation: { id: string; name: string } | null
  project: { id: string; reference: string; title: string } | null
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
    email: string
    role: string
    testerProfile: { id: string } | null
  } | null
  recordedBy: { id: string; firstName: string | null; lastName: string | null } | null
  /** The tester's payout request this payout settled, when it did. */
  settledRequest: { id: string; createdAt: string } | null
}

const recordLink = {
  color: 'var(--text-brand)',
  textDecoration: 'underline',
  textUnderlineOffset: 3,
}

/**
 * What each write on this page can come back with.
 *
 * The save actions used to post straight through, so an API refusal reached
 * Next's error boundary as a crash screen. They now land here.
 */
const NOTICES: Record<string, NoticeCopy> = {
  'tx-details-saved': { tone: 'success', message: 'The details have been saved.' },
  'tx-payout-saved': { tone: 'success', message: 'The payout details have been saved.' },
  'tx-forbidden': { tone: 'error', message: 'This transaction is not yours to change.' },
  'tx-missing': { tone: 'error', message: 'This transaction no longer exists.' },
  'tx-conflict': {
    tone: 'error',
    message: 'That change is no longer allowed. Reload the page.',
  },
  'tx-invalid': {
    tone: 'error',
    message:
      'Some values were not accepted. Enter amounts like 1500.50. TDS is for payouts only, and Net paid and TDS together cannot exceed the amount.',
  },
  'tx-failed': { tone: 'error', message: 'That change could not be saved. Try again in a moment.' },
  'tx-remove-reason': {
    tone: 'error',
    message: 'Say why this entry is being removed, in at least five characters.',
  },
  'tx-remove-paid': {
    tone: 'error',
    message: 'This credit has already been paid out or asked for in a payout request, so it stays.',
  },
  'tx-remove-drawn': {
    tone: 'error',
    message: 'This credit was paid from the funds locked for its build, so it stays.',
  },
  'tx-remove-settled': {
    tone: 'error',
    message:
      'This payout settled the tester’s payout request, so it stays. If it is a duplicate, remove the other copy.',
  },
}

export default async function TransactionDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ notice?: string }>
}) {
  const user = await requirePermission('transaction.read')
  const canWrite = hasPermission(user, 'transaction.write')

  const { id } = await params
  const { notice } = await searchParams

  let tx: TransactionDetail | null = null
  let loadError: 'forbidden' | 'unknown' | null = null

  try {
    tx = await serverFetch<TransactionDetail>(`transactions/${id}`)
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) notFound()
    if (err instanceof ApiError && err.status === 403) loadError = 'forbidden'
    else loadError = 'unknown'
  }

  if (loadError || !tx) {
    return (
      <DetailShell
        crumbs={[{ label: 'Transactions', href: BASE }, { label: 'Unavailable' }]}
        eyebrow="Operations"
        title="Transaction"
      >
        <EmptyState
          icon={loadError === 'forbidden' ? 'lock' : 'alert-triangle'}
          title={
            loadError === 'forbidden'
              ? "You don't have access to this transaction"
              : "Couldn't load this transaction"
          }
          description={
            loadError === 'forbidden'
              ? 'Ask an administrator to grant you the transaction.read permission.'
              : 'The transactions service is unreachable. Refresh in a moment.'
          }
          action={
            <Button href={BASE} variant="secondary" iconLeft="arrow-left">
              Back to transactions
            </Button>
          }
        />
      </DetailShell>
    )
  }

  /** `personName` returns an em dash for a missing person; null is what the
   *  DescriptionList and the subtitle both want instead. */
  const recordedByName = tx.recordedBy ? personName(tx.recordedBy) : null

  /** What the row does to a tester's wallet — named the way the Credit / Debit buttons are. */
  const direction =
    tx.type === 'TESTER_EARNING' ? 'Credit' : tx.type === 'TESTER_PAYOUT' ? 'Debit' : null

  const entryItems: readonly DescriptionItem[] = [
    { label: 'Occurred on', value: formatDate(tx.occurredAt) },
    { label: 'External reference', value: tx.externalRef },
    { label: 'Recorded on', value: formatDate(tx.createdAt) },
    { label: 'Description', value: tx.description, wide: true },
  ]

  const linkItems: readonly DescriptionItem[] = [
    {
      label: 'Organisation',
      value: tx.organisation ? (
        <Link href={`/app/admin/organisations/${tx.organisation.id}`} style={recordLink}>
          {tx.organisation.name}
        </Link>
      ) : null,
    },
    {
      label: 'Project',
      value: tx.project ? (
        <Link href={`/app/admin/projects/${tx.project.id}`} style={recordLink}>
          {tx.project.reference} · {tx.project.title}
        </Link>
      ) : null,
    },
    {
      label: 'Counterparty',
      value: tx.counterparty ? (
        <span
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-start',
            gap: 'var(--space-2)',
          }}
        >
          <Link
            href={
              tx.counterparty.role === 'TESTER' && tx.counterparty.testerProfile
                ? `/app/admin/testers/${tx.counterparty.testerProfile.id}?section=payment`
                : `/app/admin/users/${tx.counterparty.id}`
            }
            style={recordLink}
          >
            {personName(tx.counterparty)}
          </Link>
          <RoleBadge role={tx.counterparty.role} />
        </span>
      ) : null,
    },
    {
      label: 'Recorded by',
      value: tx.recordedBy ? (
        <Link href={`/app/admin/users/${tx.recordedBy.id}`} style={recordLink}>
          {recordedByName}
        </Link>
      ) : null,
    },
    {
      label: 'Bank details',
      value: tx.paymentAccount
        ? [
            titleCase(tx.paymentAccount.paymentType),
            tx.paymentAccount.bankName,
            tx.paymentAccount.accountNumberLast4
              ? `•••• ${tx.paymentAccount.accountNumberLast4}`
              : null,
            tx.paymentAccount.paypalEmailMasked,
            tx.paymentAccount.paytmNumberLast4
              ? `•••• ${tx.paymentAccount.paytmNumberLast4}`
              : null,
          ]
            .filter(Boolean)
            .join(' · ')
        : null,
    },
    { label: 'Build / contest reference', value: tx.buildOrContestRef },
    ...(tx.type === 'TESTER_PAYOUT'
      ? [
          {
            label: 'Payout request',
            value: tx.settledRequest
              ? `Settles the request made on ${formatDate(tx.settledRequest.createdAt)}`
              : 'Settles no request — a direct transfer',
          },
        ]
      : []),
  ]

  /**
   * A second copy of a bank transfer (a payout that settled no request), or a
   * credit recorded by mistake. The API refuses a credit that was paid out or
   * drawn from a build's locked funds, and says so.
   */
  const removable =
    canWrite &&
    ((tx.type === 'TESTER_PAYOUT' && !tx.settledRequest) || tx.type === 'TESTER_EARNING')
  const isPayout = tx.type === 'TESTER_PAYOUT'

  return (
    <DetailShell
      crumbs={[{ label: 'Transactions', href: BASE }, { label: tx.reference }]}
      eyebrow="Operations"
      title={tx.reference}
      subtitle={
        recordedByName
          ? `${titleCase(tx.type)} · recorded by ${recordedByName} on ${formatDate(tx.createdAt)}`
          : `${titleCase(tx.type)} · recorded ${formatDate(tx.createdAt)}`
      }
      badges={
        <>
          {direction ? (
            <Badge tone={direction === 'Credit' ? 'success' : 'info'} uppercase={false}>
              {direction}
            </Badge>
          ) : null}
          <Badge tone="neutral" uppercase={false}>
            {titleCase(tx.type)}
          </Badge>
        </>
      }
      aside={
        <Panel title="This is a record, not a payment">
          <p
            style={{
              margin: 0,
              color: 'var(--text-secondary)',
              fontSize: 'var(--type-body-sm-size)',
              lineHeight: 1.55,
            }}
          >
            Payment gateway integration is out of scope, so this row is bookkeeping. The money moves
            through your bank or your accounting package. A credit sits in the tester’s wallet until
            they ask to be paid, and a payout is recorded against that request only once the money
            has been sent.
          </p>
        </Panel>
      }
    >
      <Notice code={notice} notices={NOTICES} />
      <Panel title="Ledger entry">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-6)' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
            <span
              className="c4t-display-md"
              style={{ color: 'var(--text-primary)', fontVariantNumeric: 'tabular-nums' }}
            >
              {formatMoney(tx.amountMinor, tx.currency)}
            </span>
            <span
              style={{
                fontFamily: 'var(--font-mono)',
                fontSize: 'var(--type-body-sm-size)',
                color: 'var(--text-muted)',
              }}
            >
              {tx.amountMinor} minor units · {tx.currency}
            </span>
          </div>

          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 'var(--space-6)',
              paddingTop: 'var(--space-5)',
              borderTop: '1px solid var(--border-subtle)',
            }}
          >
            {tx.type === 'TESTER_PAYOUT' ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span className="c4t-eyebrow" style={{ color: 'var(--text-muted)' }}>
                  Net paid
                </span>
                <span style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--text-primary)' }}>
                  {formatMoney(tx.paidAmountMinor, tx.currency)}
                </span>
              </div>
            ) : null}
            {tx.tdsAmountMinor ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span className="c4t-eyebrow" style={{ color: 'var(--text-muted)' }}>
                  TDS
                </span>
                <span style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--text-primary)' }}>
                  {formatMoney(tx.tdsAmountMinor, tx.currency)}
                </span>
              </div>
            ) : null}
            {tx.paymentMethod ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span className="c4t-eyebrow" style={{ color: 'var(--text-muted)' }}>
                  Payment method
                </span>
                <span style={{ color: 'var(--text-primary)' }}>{titleCase(tx.paymentMethod)}</span>
              </div>
            ) : null}
          </div>

          <div
            style={{
              paddingTop: 'var(--space-6)',
              borderTop: '1px solid var(--border-subtle)',
            }}
          >
            <DescriptionList items={entryItems} />
          </div>
        </div>
      </Panel>

      <Panel
        title="Linked records"
        description="Who the entry belongs to. Amount, currency and type are fixed once recorded."
      >
        <DescriptionList items={linkItems} />
      </Panel>

      {canWrite ? (
        <Panel
          title="Reconciliation"
          description="The two fields that let someone match this row to an invoice or a bank line."
        >
          <form
            action={saveTransactionDetails}
            style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}
          >
            <input type="hidden" name="id" value={tx.id} />
            <Field
              label="Description"
              htmlFor="description"
              hint="What this covers. Visible to the counterparty in their portal."
            >
              <Textarea
                id="description"
                name="description"
                rows={4}
                maxLength={1000}
                defaultValue={tx.description ?? ''}
                placeholder="Sprint 4 regression pass, 12 testers"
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
                defaultValue={tx.externalRef ?? ''}
                placeholder="INV-2026-0142"
              />
            </Field>
            <div>
              <SubmitButton variant="secondary" pendingLabel="Saving…">
                Save reconciliation details
              </SubmitButton>
            </div>
          </form>
        </Panel>
      ) : null}

      {canWrite ? (
        <Panel
          title="Payout details"
          description="§21-27 — drives whether this row appears under Indian or International, and what the tester actually received after TDS."
        >
          <form
            action={savePayoutDetails}
            style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}
          >
            <input type="hidden" name="id" value={tx.id} />
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
                gap: 'var(--space-4)',
              }}
            >
              <Field label="Payment method" htmlFor="paymentMethod">
                <Select
                  id="paymentMethod"
                  name="paymentMethod"
                  defaultValue={tx.paymentMethod ?? ''}
                  options={[{ value: '', label: 'Not set' }, ...PAYMENT_METHOD_OPTIONS]}
                />
              </Field>
              <Field
                label="Net paid"
                htmlFor="paidAmount"
                hint="Major units, e.g. 1500.50. Blank leaves it unchanged."
              >
                <Input id="paidAmount" name="paidAmount" inputMode="decimal" placeholder="0.00" />
              </Field>
              <Field
                label="TDS amount"
                htmlFor="tdsAmount"
                hint="Major units. Blank leaves it unchanged; 0 removes it."
              >
                <Input id="tdsAmount" name="tdsAmount" inputMode="decimal" placeholder="0.00" />
              </Field>
              <Field
                label="Build / contest reference"
                htmlFor="buildOrContestRef"
                hint="Free text — the build or contest this payout is for, if not already covered by the linked project."
              >
                <Input
                  id="buildOrContestRef"
                  name="buildOrContestRef"
                  maxLength={160}
                  defaultValue={tx.buildOrContestRef ?? ''}
                />
              </Field>
            </div>
            <div>
              <SubmitButton variant="secondary" pendingLabel="Saving…">
                Save payout details
              </SubmitButton>
            </div>
          </form>
        </Panel>
      ) : null}

      {removable ? (
        <Panel
          title={
            isPayout ? 'Remove a payout recorded in error' : 'Remove a credit recorded in error'
          }
          description={
            isPayout
              ? 'For a second copy of one bank transfer. The wallet counts every payout, so a duplicate takes the same money out twice. Removing it puts the amount back where it belongs. The removed entry and your reason stay in the audit log.'
              : 'For a credit that should never have been recorded. Only while it has not been paid out: the tester’s available balance must still cover it. Removing it takes the amount out of their wallet. The removed entry and your reason stay in the audit log.'
          }
        >
          <form
            action={removePayoutAction}
            style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}
          >
            <input type="hidden" name="id" value={tx.id} />
            <input type="hidden" name="type" value={tx.type} />
            {tx.counterparty?.testerProfile ? (
              <input
                type="hidden"
                name="testerProfileId"
                value={tx.counterparty.testerProfile.id}
              />
            ) : null}
            <Field
              label="Reason"
              htmlFor="reason"
              hint="Why this entry is wrong, for the audit log. At least five characters."
            >
              <Textarea
                id="reason"
                name="reason"
                rows={3}
                minLength={5}
                maxLength={500}
                required
                placeholder={
                  isPayout ? 'Recorded twice for one bank transfer' : 'Credited to the wrong tester'
                }
              />
            </Field>
            <div>
              <SubmitButton variant="secondary" pendingLabel="Removing…">
                {isPayout ? 'Remove this payout' : 'Remove this credit'}
              </SubmitButton>
            </div>
          </form>
        </Panel>
      ) : null}
    </DetailShell>
  )
}
