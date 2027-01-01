import type { CSSProperties } from 'react'
import { dashboardAssignments } from '@/lib/projects/tester-dashboard'
import { requireRole } from '@/lib/auth/session'
import { serverFetchOrNull, serverFetchPage } from '@/lib/api/server'
import { Topbar } from '@/components/admin/shell/Topbar'
import { Avatar } from '@/components/admin/Avatar'
import { Card, CardGrid } from '@/components/admin/Card'
import { ActivityFeed, type ActivityItem } from '@/components/admin/ActivityFeed'
import { resolveNotificationHref } from '@/lib/notifications/href'
import { StatusBadge } from '@/components/admin/StatusBadge'
import { Icon } from '@/components/ds/core/Icon'
import { Button } from '@/components/ds/core/Button'
import { Table, type TableColumn } from '@/components/ds/admin/Table'
import { EmptyState } from '@/components/ds/admin/EmptyState'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { Notice, type NoticeCopy } from '@/components/admin/Notice'
import { formatDate, formatMoney, formatRating, titleCase } from '@/lib/admin/format'
import { otherWalletsLine, payoutBlocker, type OtherWallet } from '@/lib/domain/payout-gate'
import { Panel } from '@/components/admin/Panel'
import { requestPayoutAction, cancelPayoutRequestAction } from './actions'
import { resendVerificationEmail } from './profile/actions'

const ROOT = { label: 'Tester', href: '/app/tester' }

interface EarningsSummary {
  currency: string
  earnedTotalMinor: string
  paidOutMinor: string
  tdsDeductedMinor: string
}

/** `GET /v1/transactions/payouts/mine` — the authoritative payout state. */
interface PayoutState {
  currency: string
  availableMinor: string
  /** Every earning, credited the moment it's recorded. */
  creditedMinor: string
  /** Open payout requests — asked for, not yet paid. */
  requestedMinor: string
  minimumMinor: string
  hasPaymentAccount: boolean
  meetsMinimum: boolean
  emailVerified: boolean
  /** A request is not a ledger row: it has no reference and no status, only an amount and a date. */
  openRequest: { id: string; amountMinor: string; currency: string; createdAt: string } | null
  canRequest: boolean
  /** Money held in another currency than the payment details, never added into the figures above. */
  otherWallets?: readonly OtherWallet[]
}

const NOTICES: Record<string, NoticeCopy> = {
  /** Sent by `/app/ai-studio` to an account without the `ai_studio.access` grant. */
  'ai-studio-no-access': {
    tone: 'warning',
    message: "You don't have access to AI Studio. Ask your Crowd4Test administrator.",
  },
  /**
   * A Google sign-in that found an existing account of a different kind. One
   * email is one account, so the role chosen at sign-up cannot override the
   * role that account already has — said here rather than left to guess.
   */
  'google-existing-account': {
    tone: 'info',
    message:
      'You already had an account with that Google address, so we signed you into it rather than making a second one.',
  },
  'payout-requested': {
    tone: 'success',
    message:
      'Your payout request has been submitted. It will appear in your history once it has been paid.',
  },
  'payout-cancelled': {
    tone: 'success',
    message: 'Your payout request has been cancelled. The money is available again.',
  },
  'payout-rejected': {
    tone: 'warning',
    message:
      'That request could not be submitted. Check the balance and payment details shown below, then try again.',
  },
  'email-not-verified': {
    tone: 'error',
    message: 'Verify your email address before requesting a payout.',
  },
  'payout-failed': {
    tone: 'error',
    message: 'We could not submit that request. Try again in a moment.',
  },
}

interface TransactionRow {
  id: string
  reference: string
  type: string
  amountMinor: string
  currency: string
  description: string | null
  project: { id: string; reference: string; title: string } | null
  occurredAt: string
}

/**
 * `GET /v1/testers/me` — only the standing figures this page shows. The
 * profile page reads the same endpoint for the whole record.
 */
interface TesterStanding {
  /**
   * A Prisma `Decimal`, so it arrives as a STRING — never call `toFixed` on
   * it directly. `formatRating` coerces; see its own note, which exists
   * because this is an easy thing to get wrong.
   */
  ratingAverage: string | number | null
  ratingCount: number
  bugsAcceptedCount: number
  projectsCompletedCount: number
}

/** A row of `GET /v1/badges/awards/mine` — recognition this tester has earned. */
interface BadgeAward {
  id: string
  note: string | null
  createdAt: string
  badge: { id: string; slug: string; name: string; description: string | null; icon: string }
  project: { id: string; reference: string; title: string } | null
  awardedBy: { id: string; firstName: string | null; lastName: string | null; role: string } | null
}

/** A row of `GET /v1/projects/my-assignments` — the tester's own standing. */
interface AssignmentRow {
  status: string
  invitedAt: string
  /** Which build THIS row is on — a tester can hold one row per build now. */
  build: { id: string; name: string }
  project: {
    id: string
    reference: string
    title: string
    status: string
    endDate: string | null
    organisation: { id: string; name: string } | null
    /** The application under test, when one was uploaded. */
    logo: { id: string } | null
  } | null
}

const STAT_TILE_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--space-2)',
  padding: 'var(--space-5)',
  border: '1px solid var(--border-default)',
  borderRadius: 'var(--radius-card)',
  background: 'var(--surface-raised)',
}

/**
 * One plain-English line for what actually needs a look today. An invitation
 * outranks everything else — it blocks a tester from being assigned work at
 * all — then payout state, since "there is money waiting" or "your request
 * is in progress" is the next thing worth knowing without reading the tiles.
 */
function buildNarrative(openInvitations: number | null, payout: PayoutState | null): string {
  // A failed read is not "nothing waiting": an unanswered invitation may be in it.
  if (openInvitations === null) return 'Your invitations could not be loaded. Refresh in a moment.'
  if (openInvitations > 0) {
    return `You have ${openInvitations} invitation${openInvitations === 1 ? '' : 's'} waiting on an answer.`
  }
  if (!payout) return 'Nothing waiting on you right now.'
  if (payout.openRequest) {
    return `Your payout request for ${formatMoney(payout.openRequest.amountMinor, payout.openRequest.currency)} is in progress.`
  }
  if (payout.canRequest) {
    return `${formatMoney(payout.availableMinor, payout.currency)} is ready to withdraw.`
  }
  if (!payout.hasPaymentAccount && BigInt(payout.availableMinor || '0') > 0n) {
    return 'You have earnings ready, but no payment details on file yet.'
  }
  return 'Nothing waiting on you right now.'
}

function StatTile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div style={STAT_TILE_STYLE}>
      <span className="c4t-eyebrow" style={{ color: 'var(--text-muted)' }}>
        {label}
      </span>
      <span
        style={{
          fontSize: 'var(--type-heading-md-size)',
          fontWeight: 'var(--fw-semibold)',
          color: 'var(--text-primary)',
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        {value}
      </span>
      {hint ? (
        <span style={{ fontSize: 'var(--type-body-sm-size)', color: 'var(--text-secondary)' }}>
          {hint}
        </span>
      ) : undefined}
    </div>
  )
}

/**
 * `/app/tester` — the tester home.
 *
 * The landing page of the tester portal, and its earnings view (§21 "Tester
 * Account / Finance"). Every number here is a live read from the same ledger
 * the admin Transactions list uses — `GET /v1/transactions/summary/mine` and
 * `GET /v1/transactions`, both auto-scoped to the caller by
 * `transactionScope` — nothing on this page is mocked.
 *
 * The rest of the portal hangs off the sidebar: bug reporting with evidence
 * upload (`/bugs`), profile self-service (`/profile`), and the announcements
 * feed (`/announcements`).
 *
 * What is deliberately NOT shown: a Credit Fund / Release Fund split, a
 * payment method, or a TDS figure. The schema has no two-stage credit/release
 * semantics and no payment-method or tax-deduction fields, so rendering those
 * would misstate an account holder's actual position. "Available balance" is
 * computed as approved earnings minus paid-out amounts, which is the only
 * reading of "balance" this ledger can actually support — and it is labelled
 * with that formula rather than presented as an unqualified number.
 */
export default async function TesterHomePage({
  searchParams,
}: {
  searchParams: Promise<{ notice?: string }>
}) {
  const user = await requireRole(['TESTER'], '/app/tester')
  const { notice } = await searchParams

  const [summary, transactions, assignments, payout, standing, badges] = await Promise.all([
    serverFetchOrNull<EarningsSummary>('transactions/summary/mine'),
    serverFetchOrNull<readonly TransactionRow[]>(
      'transactions?limit=50&sort=occurredAt&order=desc',
    ),
    serverFetchOrNull<readonly AssignmentRow[]>('projects/my-assignments?limit=100'),
    serverFetchOrNull<PayoutState>('transactions/payouts/mine'),
    serverFetchOrNull<TesterStanding>('testers/me'),
    serverFetchOrNull<readonly BadgeAward[]>('badges/awards/mine'),
  ])

  /**
   * The activity feed's rows. Read AND unread, unlike the bell — see
   * `ActivityFeed` for why a dashboard wants the ones already seen.
   *
   * Its own try/catch, matching the admin dashboard: a dashboard that renders
   * nothing because one panel's endpoint is briefly unavailable is worse than
   * a dashboard missing one panel, and `serverFetchPage` throws where
   * `serverFetchOrNull` would not.
   */
  let activity: ActivityItem[] | null = null
  try {
    const { data } = await serverFetchPage<Omit<ActivityItem, 'href'> & { link: string | null }>(
      'notifications',
      { query: { page: 1, limit: 30 } },
    )
    activity = data.map(({ link, ...row }) => ({
      ...row,
      href: resolveNotificationHref(link, user.role),
    }))
  } catch {
    activity = null
  }

  /**
   * An invitation needs answering before anything else on this page matters,
   * so those sort to the front. Read wide and cut to six afterwards: reading
   * only the newest six rows counted just the invitations among them, and a
   * tester whose six newest rows were all declined saw "No projects yet".
   */
  const { cards: liveAssignments, openInvitations } = dashboardAssignments(assignments ?? [])

  const currency = summary?.currency ?? 'INR'

  /**
   * The balance comes from the API, not from arithmetic here.
   *
   * This page used to derive it as `earnedApproved − paidOut`, which counts
   * only payouts that have already SETTLED. A request still pending was
   * therefore invisible, and the figure told a tester they could withdraw
   * money they had already asked for. `payouts/mine` subtracts every payout
   * that has not been cancelled or failed, which is the number the request
   * endpoint itself enforces against.
   */
  const availableBalanceMinor = payout?.availableMinor ?? null
  const narrative = buildNarrative(assignments === null ? null : openInvitations, payout)

  const columns: readonly TableColumn<TransactionRow>[] = [
    {
      key: 'reference',
      header: 'Reference',
      render: (row) => row.reference,
      renderSecondary: (row) => row.description ?? row.project?.reference ?? undefined,
    },
    { key: 'type', header: 'Type', render: (row) => titleCase(row.type) },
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
    {
      key: 'date',
      header: 'Date',
      align: 'right',
      render: (row) => formatDate(row.occurredAt),
    },
  ]

  return (
    <>
      <Topbar root={ROOT} crumbs={[{ label: 'Dashboard' }]} />
      <main
        id="main"
        style={{
          padding: 'var(--space-9)',
          maxWidth: 960,
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--space-8)',
        }}
      >
        <Notice code={notice} notices={NOTICES} />

        {/* Where a new sign-up lands, so the one step left is said here and
            not only on the profile page. */}
        {!user.emailVerified ? (
          <Panel
            title="Verify your email"
            description={`We sent a link to ${user.email}. Projects can't reach you and your application can't be reviewed until this is done.`}
          >
            <form action={resendVerificationEmail}>
              <input type="hidden" name="email" value={user.email} />
              <SubmitButton variant="primary" iconLeft="mail" pendingLabel="Sending…">
                Resend verification email
              </SubmitButton>
            </form>
          </Panel>
        ) : null}

        <header style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
          <span className="c4t-eyebrow" style={{ color: 'var(--text-muted)' }}>
            Dashboard
          </span>
          <h1 className="c4t-display-md" style={{ margin: 0 }}>
            Welcome back{user.firstName ? `, ${user.firstName}` : ''}
          </h1>
          <p style={{ margin: 0, color: 'var(--text-primary)', fontWeight: 'var(--fw-medium)' }}>
            {narrative}
          </p>
        </header>

        {/*
          THE TOP OF THE PAGE, and deliberately so.

          How the work has been received — the rating the crowd pool sorts on,
          the badges the delivery team and customers have handed over, and the
          notifications waiting underneath. This is the part of the record a
          tester can still influence; earnings, at the foot of the page, are
          its consequence rather than its driver.

          This used to sit below "Your projects" on a work-first argument. The
          order now leads with standing instead — a tester who opens this page
          sees how they are doing and what needs their attention before the
          list of what to do next.
        */}
        <section style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'baseline',
              justifyContent: 'space-between',
              gap: 'var(--space-4)',
              flexWrap: 'wrap',
            }}
          >
            <h2
              style={{
                margin: 0,
                fontSize: 'var(--type-body-md-size)',
                fontWeight: 'var(--fw-semibold)',
                color: 'var(--text-primary)',
              }}
            >
              Ratings and badges
            </h2>
            <Button href="/app/tester/profile" variant="link" size="sm" iconRight="arrow-right">
              View your profile
            </Button>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
              gap: 'var(--space-4)',
            }}
          >
            <StatTile
              label="Rating"
              value={
                standing === null
                  ? '—'
                  : standing.ratingAverage != null
                    ? formatRating(standing.ratingAverage, { suffix: false })
                    : 'Not rated yet'
              }
              hint={
                standing?.ratingCount
                  ? `Across ${standing.ratingCount} rating${standing.ratingCount === 1 ? '' : 's'}`
                  : 'Given by the teams you work with'
              }
            />
            <StatTile
              label="Badges earned"
              value={badges === null ? '—' : String(badges.length)}
              hint="Recognition for specific work"
            />
            <StatTile
              label="Bugs accepted"
              value={standing === null ? '—' : String(standing.bugsAcceptedCount)}
              hint="Reports the team acted on"
            />
            <StatTile
              label="Projects completed"
              value={standing === null ? '—' : String(standing.projectsCompletedCount)}
              hint="Finished engagements"
            />
          </div>

          {badges && badges.length > 0 ? (
            <ul
              style={{
                listStyle: 'none',
                margin: 0,
                padding: 0,
                display: 'flex',
                flexWrap: 'wrap',
                gap: 'var(--space-3)',
              }}
            >
              {badges.map((award) => (
                <li
                  key={award.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 'var(--space-3)',
                    padding: 'var(--space-3) var(--space-4)',
                    border: '1px solid var(--border-default)',
                    borderRadius: 'var(--radius-card)',
                    background: 'var(--surface-raised)',
                  }}
                  /* The project and the note are the whole story of why this
                     was given, and they do not fit on the chip itself. */
                  title={[
                    award.badge.description,
                    award.project ? `Earned on ${award.project.title}` : null,
                    award.note,
                  ]
                    .filter(Boolean)
                    .join(' — ')}
                >
                  <Icon name={award.badge.icon} size={20} />
                  <span style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span
                      style={{
                        fontSize: 'var(--type-body-sm-size)',
                        fontWeight: 'var(--fw-semibold)',
                      }}
                    >
                      {award.badge.name}
                    </span>
                    {award.project ? (
                      <span
                        style={{
                          fontSize: 'var(--type-caption-size)',
                          color: 'var(--text-muted)',
                        }}
                      >
                        {award.project.reference}
                      </span>
                    ) : null}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p
              style={{
                margin: 0,
                color: 'var(--text-secondary)',
                fontSize: 'var(--type-body-sm-size)',
              }}
            >
              No badges yet. Project teams award these for work on a specific build — thorough
              coverage, clear reports, quick turnarounds.
            </p>
          )}
        </section>

        <section style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          <h2
            style={{
              margin: 0,
              fontSize: 'var(--type-body-md-size)',
              fontWeight: 'var(--fw-semibold)',
              color: 'var(--text-primary)',
            }}
          >
            Latest activity
          </h2>
          <ActivityFeed items={activity} />
        </section>

        {/*
          The work itself, under the standing above it. Money stays last: a
          tester opens this page to see where they stand and what needs
          answering, then what they are meant to be doing — the ledger at the
          foot is the record of what they already did.
        */}
        <section style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'baseline',
              justifyContent: 'space-between',
              gap: 'var(--space-4)',
              flexWrap: 'wrap',
            }}
          >
            <h2
              style={{
                margin: 0,
                fontSize: 'var(--type-body-md-size)',
                fontWeight: 'var(--fw-semibold)',
                color: 'var(--text-primary)',
              }}
            >
              Your projects
            </h2>
            <Button href="/app/tester/projects" variant="link" size="sm" iconRight="arrow-right">
              View all projects
            </Button>
          </div>

          {assignments === null ? (
            <EmptyState
              icon="alert-triangle"
              title="Your projects could not be loaded"
              description="Refresh in a moment."
            />
          ) : liveAssignments.length === 0 ? (
            <EmptyState
              icon="briefcase"
              title="No projects yet"
              description="When a project invites you to test, it appears here."
            />
          ) : (
            <CardGrid min={260}>
              {liveAssignments.map((a) => (
                <Card
                  key={`${a.project!.id}:${a.build.id}`}
                  href={`/app/tester/projects/${a.project!.id}?buildId=${a.build.id}`}
                  /* Logo beside the name, the same as the Projects list and
                     the customer's own — a dashboard card is the shortest
                     glance of the three and the one that needs the mark
                     most. */
                  title={
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 'var(--space-3)',
                      }}
                    >
                      <Avatar
                        name={a.project!.title}
                        fileId={a.project!.logo?.id ?? null}
                        size="sm"
                        shape="rounded"
                      />
                      <span>{a.project!.title}</span>
                    </span>
                  }
                  meta={[a.project!.reference, a.project!.organisation?.name, a.build.name]
                    .filter(Boolean)
                    .join(' · ')}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 'var(--space-2)',
                      flexWrap: 'wrap',
                    }}
                  >
                    <StatusBadge status={a.status} />
                    {a.project!.endDate ? (
                      <span
                        style={{ color: 'var(--text-muted)', fontSize: 'var(--type-caption-size)' }}
                      >
                        Ends {formatDate(a.project!.endDate)}
                      </span>
                    ) : null}
                  </div>
                </Card>
              ))}
            </CardGrid>
          )}
        </section>

        <section style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          <h2
            style={{
              margin: 0,
              fontSize: 'var(--type-body-md-size)',
              fontWeight: 'var(--fw-semibold)',
              color: 'var(--text-primary)',
            }}
          >
            Earnings
          </h2>
          {summary ? (
            <>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                  gap: 'var(--space-4)',
                }}
              >
                <StatTile
                  label="Available to withdraw"
                  value={
                    availableBalanceMinor === null
                      ? '—'
                      : formatMoney(availableBalanceMinor, currency)
                  }
                  hint="Credited, minus anything already paid out or requested"
                />
                <StatTile
                  label="Credited"
                  value={formatMoney(payout?.creditedMinor ?? summary.earnedTotalMinor, currency)}
                  hint="Every earning recorded, paid out or not"
                />
                <StatTile
                  label="Paid out"
                  value={formatMoney(summary.paidOutMinor, currency)}
                  hint="Received by you, after TDS"
                />
                <StatTile
                  label="Requested"
                  value={payout ? formatMoney(payout.requestedMinor, currency) : '—'}
                  hint="Asked for, not yet paid"
                />
                <StatTile
                  label="TDS deducted"
                  value={formatMoney(summary.tdsDeductedMinor, currency)}
                  hint="Tax paid to the government on your behalf. Not part of your balance."
                />
              </div>
              {otherWalletsLine(payout?.otherWallets, formatMoney) ? (
                <p
                  style={{
                    margin: 0,
                    fontSize: 'var(--type-body-sm-size)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  {otherWalletsLine(payout?.otherWallets, formatMoney)}
                </p>
              ) : null}

              {/* ── Requesting a payout ──────────────────────────────────────
                Every branch below is driven by `payout`, which the API
                computes. The button is never rendered enabled on a state the
                server would reject — and the server re-checks all of it
                anyway, because a disabled button is not authorisation. */}
              {payout ? (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 'var(--space-4)',
                    flexWrap: 'wrap',
                    padding: 'var(--space-5)',
                    border: '1px solid var(--border-default)',
                    borderRadius: 'var(--radius-card)',
                    background: 'var(--surface-raised)',
                  }}
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-1)' }}>
                    <span
                      style={{
                        fontSize: 'var(--type-body-sm-size)',
                        fontWeight: 'var(--fw-semibold)',
                      }}
                    >
                      {payout.openRequest ? 'Payout in progress' : 'Request a payout'}
                    </span>
                    <span
                      style={{
                        fontSize: 'var(--type-body-sm-size)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      {
                        {
                          'open-request': payout.openRequest
                            ? `${formatMoney(payout.openRequest.amountMinor, payout.openRequest.currency)} requested on ${formatDate(payout.openRequest.createdAt)}`
                            : '',
                          'no-account': 'Add your payment details before you can be paid.',
                          'below-minimum': `You can request a payout once your balance reaches ${formatMoney(payout.minimumMinor, payout.currency)}.`,
                          'email-unverified':
                            'Verify your email address before requesting a payout.',
                          ready: `${formatMoney(payout.availableMinor, payout.currency)} is ready to be paid to your saved account.`,
                        }[payoutBlocker(payout) ?? 'ready']
                      }
                    </span>
                  </div>

                  {payout.openRequest ? (
                    <form action={cancelPayoutRequestAction}>
                      <input type="hidden" name="id" value={payout.openRequest.id} />
                      <SubmitButton variant="secondary" pendingLabel="Cancelling…">
                        Cancel request
                      </SubmitButton>
                    </form>
                  ) : payout.hasPaymentAccount ? (
                    <form action={requestPayoutAction}>
                      <SubmitButton
                        variant="primary"
                        disabled={!payout.canRequest}
                        pendingLabel="Requesting…"
                      >
                        Request {formatMoney(payout.availableMinor, payout.currency)}
                      </SubmitButton>
                    </form>
                  ) : (
                    <Button href="/app/tester/profile?section=payment" variant="secondary">
                      Add payment details
                    </Button>
                  )}
                </div>
              ) : (
                <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
                  Your payout status could not be loaded, so payouts cannot be requested right now.
                  Refresh in a moment.
                </p>
              )}

              <p
                style={{
                  margin: 0,
                  fontSize: 'var(--type-body-sm-size)',
                  color: 'var(--text-muted)',
                }}
              >
                <Icon name="info" size={14} style={{ verticalAlign: '-2px', marginRight: 4 }} />
                Each earning is added to your balance as soon as it is recorded. When you ask to be
                paid, that amount is set aside until it has been paid out, so the same money can
                never be requested twice.
              </p>
            </>
          ) : (
            <EmptyState
              icon="alert-triangle"
              title="Could not load your earnings"
              description="The service is unreachable. Refresh in a moment."
            />
          )}
        </section>

        <section style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          <h2
            style={{
              margin: 0,
              fontSize: 'var(--type-body-md-size)',
              fontWeight: 'var(--fw-semibold)',
              color: 'var(--text-primary)',
            }}
          >
            Transaction history
          </h2>
          {transactions === null ? (
            <EmptyState
              icon="alert-triangle"
              title="Your transactions could not be loaded"
              description="Refresh in a moment."
            />
          ) : transactions.length === 0 ? (
            <EmptyState
              icon="credit-card"
              title="No transactions yet"
              description="Earnings and payouts appear here once a project you tested on records one."
            />
          ) : (
            <Table
              ariaLabel="Transaction history"
              columns={columns}
              rows={transactions}
              rowKey={(row) => row.id}
            />
          )}
        </section>

        <section
          style={{
            padding: 'var(--space-5)',
            border: '1px solid var(--border-subtle)',
            borderRadius: 'var(--radius-card)',
            background: 'var(--surface-sunken)',
            display: 'flex',
            flexDirection: 'column',
            gap: 'var(--space-2)',
          }}
        >
          <span className="c4t-eyebrow" style={{ color: 'var(--text-muted)' }}>
            Your workspace
          </span>
          <p
            style={{
              margin: 0,
              color: 'var(--text-secondary)',
              fontSize: 'var(--type-body-sm-size)',
            }}
          >
            Everything above is live: your earnings and transaction history, your profile and
            devices, filing bug reports with screenshots or recordings attached, and announcements
            from the platform and from projects you are on.
          </p>
        </section>
      </main>
    </>
  )
}
