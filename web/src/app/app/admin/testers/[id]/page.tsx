import type { ReactNode } from 'react'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { DetailShell } from '@/components/admin/DetailShell'
import { SectionTabs, resolveSection } from '@/components/admin/SectionTabs'
import { Panel } from '@/components/admin/Panel'
import { DescriptionList } from '@/components/admin/DescriptionList'
import { Avatar } from '@/components/admin/Avatar'
import { DownloadLink } from '@/components/admin/DownloadLink'
import { CountryFlag } from '@/components/admin/CountryFlag'
import { StatusBadge, SeverityBadge } from '@/components/admin/StatusBadge'
import { Table, type TableColumn } from '@/components/ds/admin/Table'
import { Pagination } from '@/components/ds/admin/Pagination'
import { EmptyState } from '@/components/ds/admin/EmptyState'
import { Badge } from '@/components/ds/core/Badge'
import { Button } from '@/components/ds/core/Button'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { Icon } from '@/components/ds/core/Icon'
import { Field } from '@/components/ds/forms/Field'
import { Select } from '@/components/ds/forms/Select'
import { Textarea } from '@/components/ds/forms/Textarea'
import { TrackedForm } from '@/components/ds/forms/TrackedForm'
import { requirePermission, hasPermission } from '@/lib/auth/session'
import { serverFetch, serverFetchOrNull } from '@/lib/api/server'
import { AiStudioAccessPanel } from '@/components/admin/AiStudioAccessPanel'
import { RevealPaymentDetails } from '@/components/finance/RevealPaymentDetails'
import { Modal } from '@/components/admin/Modal'
import { loadList, parsePage } from '@/lib/admin/list'
import { ApiError } from '@/lib/api/types'
import { formatDate, formatMoney, personName, stars, titleCase } from '@/lib/admin/format'
import { setTesterStatus, rateTesterAction, cancelPayoutRequestAction } from './actions'
import { recordTransferHref } from '@/lib/admin/payouts'
import { testerStatusChoices } from '@/lib/admin/tester-status'
import { otherWalletsLine, type OtherWallet } from '@/lib/domain/payout-gate'

/**
 * `/app/admin/testers/[id]` — one crowd tester, §2.2 "Onboard, verify, manage,
 * and monitor the crowd tester pool, including tester profiles and status".
 *
 * The route param is the **TesterProfile** id. Ratings are keyed by USER id, so
 * the ratings read uses `profile.user.id` from the response rather than the param
 * — passing the profile id there returns an empty list rather than an error,
 * which is the kind of bug that looks like "this tester has no reviews".
 *
 * Two columns: the profile, devices, skills and reviews on the left, because they
 * are the volume; the verification workflow and the performance counters on the
 * right, because each is one control or one short list.
 */

const BASE = '/app/admin/testers'
const RATINGS_PAGE_SIZE = 10

interface TesterDevice {
  id: string
  type: string
  manufacturer: string | null
  model: string
  osName: string | null
  osVersion: string | null
  screenSize: string | null
  ramGb: string | null
  network: string | null
  browser: string | null
  isPrimary: boolean
  createdAt: string
}

interface TesterDetail {
  id: string
  status: string
  headline: string | null
  bio: string | null
  experienceYears: number | null
  city: string | null
  countryCode: string | null
  /** Prisma Decimal — serialised as a STRING, not a number. See `toRating`. */
  ratingAverage: string | number | null
  ratingCount: number
  bugsReportedCount: number
  bugsAcceptedCount: number
  projectsCompletedCount: number
  verifiedAt: string | null
  ndaAcceptedAt: string | null
  linkedinUrl: string | null
  resumeFile: { id: string; originalName: string } | null
  createdAt: string
  user: {
    id: string
    email: string
    firstName: string | null
    lastName: string | null
    status: string
    avatarFileId: string | null
    phone: string | null
    timezone: string | null
    role: string
    lastLoginAt: string | null
    createdAt: string
  }
  devices: TesterDevice[]
  browsers: TesterBrowser[]
  skills: { skill: { id: string; name: string; slug: string } }[]
  languages: { code: string; proficiency: string }[]
  workHistory: WorkHistoryEntry[]
}

interface WorkHistoryEntry {
  id: string
  company: string
  jobTitle: string
  startDate: string
  endDate: string | null
  description: string | null
}

interface RatingRow {
  id: string
  subjectType: string
  score: number
  comment: string | null
  isVisible: boolean
  createdAt: string
  author: { id: string; firstName: string | null; lastName: string | null; role: string } | null
  project: { id: string; reference: string; title: string } | null
}

interface PlatformProjectRow {
  id: string
  reference: string
  title: string
  status: string
  createdAt: string
  organisation: { id: string; name: string } | null
}

interface ReportedBugRow {
  id: string
  reference: string
  title: string
  severity: string
  status: string
  createdAt: string
  project: { id: string; reference: string; title: string } | null
}

/**
 * `ratingAverage` is a `Decimal(3,2)` on the API side, and Prisma's Decimal
 * serialises through `toJSON` as a string — `"4.50"`, not `4.5`. Calling
 * `.toFixed()` on it straight from the response throws, so it is coerced once
 * here and every reader takes a real number or null.
 */
function toRating(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

const LANGUAGE_NAMES = new Intl.DisplayNames(['en'], { type: 'language' })

/** `hi` → `Hindi`. Falls back to the raw code for anything ISO does not know. */
function languageName(code: string): string {
  try {
    return LANGUAGE_NAMES.of(code) ?? code.toUpperCase()
  } catch {
    return code.toUpperCase()
  }
}

function yearsLabel(years: number): string {
  return years === 1 ? '1 year' : `${years} years`
}

/** A short muted line for a panel with nothing in it yet. */
function Muted({ children }: { children: ReactNode }) {
  return (
    <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: 'var(--type-body-sm-size)' }}>
      {children}
    </p>
  )
}

/** A score as decorative glyphs plus the number that actually carries the value. */
function Score({ score }: { score: number }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 'var(--space-2)' }}>
      <span aria-hidden="true" style={{ color: 'var(--accent-base)', letterSpacing: 1 }}>
        {stars(score)}
      </span>
      <span style={{ fontVariantNumeric: 'tabular-nums' }}>{score}</span>
    </span>
  )
}

const FORM_STYLE = {
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 'var(--space-5)',
}

/** A browser a tester can test in, and the OS it runs on. */
interface TesterBrowser {
  id: string
  browser: { id: string; name: string } | null
  browserVersion: { id: string; version: string } | null
  operatingSystem: { id: string; name: string } | null
  osVersionRef: {
    id: string
    version: string
    operatingSystem: { id: string; name: string }
  } | null
}

const browserColumns: readonly TableColumn<TesterBrowser>[] = [
  {
    key: 'browser',
    header: 'Browser',
    render: (row) => row.browser?.name ?? '—',
    renderSecondary: (row) => row.browserVersion?.version ?? undefined,
  },
  {
    key: 'os',
    header: 'Operating system',
    /*
      The OS is recorded twice over: a direct `operatingSystem` link, and the
      family implied by a specific `osVersionRef`. The version is the more
      precise of the two, so it leads and the bare family is the fallback.
    */
    render: (row) => row.osVersionRef?.operatingSystem.name ?? row.operatingSystem?.name ?? '—',
    renderSecondary: (row) => row.osVersionRef?.version ?? undefined,
  },
]

const deviceColumns: readonly TableColumn<TesterDevice>[] = [
  { key: 'type', header: 'Type', render: (device) => titleCase(device.type) },
  {
    key: 'model',
    header: 'Model',
    render: (device) => [device.manufacturer, device.model].filter(Boolean).join(' '),
    renderSecondary: (device) => device.screenSize ?? undefined,
  },
  {
    key: 'os',
    header: 'Operating system',
    render: (device) => device.osName ?? '—',
    renderSecondary: (device) => device.osVersion ?? undefined,
  },
  {
    key: 'specs',
    header: 'Hardware',
    render: (device) => (device.ramGb ? `${device.ramGb} GB` : '—'),
    renderSecondary: (device) =>
      [device.network, device.browser].filter(Boolean).join(' · ') || undefined,
  },
  {
    key: 'primary',
    header: 'Primary',
    render: (device) =>
      device.isPrimary ? (
        <Badge tone="accent" uppercase={false}>
          Primary
        </Badge>
      ) : (
        <span style={{ color: 'var(--text-muted)' }}>—</span>
      ),
  },
]

const workHistoryColumns: readonly TableColumn<WorkHistoryEntry>[] = [
  {
    key: 'company',
    header: 'Company',
    render: (entry) => entry.company,
    renderSecondary: (entry) => entry.jobTitle,
  },
  {
    key: 'dates',
    header: 'Dates',
    render: (entry) =>
      `${formatDate(entry.startDate)} — ${entry.endDate ? formatDate(entry.endDate) : 'Present'}`,
  },
  {
    key: 'description',
    header: 'Description',
    render: (entry) => entry.description ?? '—',
  },
]

const platformProjectColumns: readonly TableColumn<PlatformProjectRow>[] = [
  {
    key: 'title',
    header: 'Project',
    render: (row) => row.title,
    renderSecondary: (row) => [row.reference, row.organisation?.name].filter(Boolean).join(' · '),
  },
  { key: 'status', header: 'Status', render: (row) => <StatusBadge status={row.status} /> },
  { key: 'created', header: 'Raised', align: 'right', render: (row) => formatDate(row.createdAt) },
]

const reportedBugColumns: readonly TableColumn<ReportedBugRow>[] = [
  {
    key: 'title',
    header: 'Bug',
    render: (row) => row.title,
    renderSecondary: (row) => [row.reference, row.project?.reference].filter(Boolean).join(' · '),
  },
  {
    key: 'severity',
    header: 'Severity',
    render: (row) => <SeverityBadge severity={row.severity} />,
  },
  { key: 'status', header: 'Status', render: (row) => <StatusBadge status={row.status} /> },
  {
    key: 'reported',
    header: 'Reported',
    align: 'right',
    render: (row) => formatDate(row.createdAt),
  },
]

const paymentHistoryColumns: readonly TableColumn<PaymentHistoryRow>[] = [
  {
    key: 'reference',
    header: 'Transaction',
    render: (row) => row.reference,
    renderSecondary: (row) => titleCase(row.type),
  },
  {
    key: 'movement',
    header: 'Movement',
    render: (row) =>
      row.type === 'TESTER_EARNING' ? 'Credit' : row.type === 'TESTER_PAYOUT' ? 'Debit' : '—',
  },
  {
    key: 'amount',
    header: 'Amount',
    align: 'right',
    render: (row) => formatMoney(row.amountMinor, row.currency),
  },
  // When the money moved, as the tester's own statement shows it. The date it
  // was recorded is the import date on every migrated row.
  { key: 'date', header: 'Date', align: 'right', render: (row) => formatDate(row.occurredAt) },
]

const ratingColumns: readonly TableColumn<RatingRow>[] = [
  { key: 'score', header: 'Score', width: 130, render: (row) => <Score score={row.score} /> },
  {
    key: 'author',
    header: 'From',
    render: (row) => personName(row.author),
    renderSecondary: (row) => (row.author ? titleCase(row.author.role) : undefined),
  },
  {
    key: 'comment',
    header: 'Comment',
    render: (row) => row.comment ?? '—',
    renderSecondary: (row) => row.project?.title,
  },
  {
    key: 'visible',
    header: 'Visibility',
    render: (row) =>
      row.isVisible ? (
        <Badge tone="success" uppercase={false}>
          Visible
        </Badge>
      ) : (
        <Badge tone="error" uppercase={false}>
          Hidden
        </Badge>
      ),
  },
  { key: 'created', header: 'Left', align: 'right', render: (row) => formatDate(row.createdAt) },
]

/**
 * Seven panels, read for four different reasons: who this person is, what
 * they can test on, what they can test, and how they have performed. The
 * profile tab keeps the three identity panels together because they are
 * read as one thing; everything else earns its own tab.
 *
 * Verification and performance stay in the aside — they are the decision
 * you came to make, and they have to stay visible whichever tab is open.
 */
/**
 * Assignment statuses a rating may attach to — the same set
 * `assertMayRate` accepts on the API side. An invitation that was never
 * taken up is not work, so it cannot be rated, and offering the button on
 * one would be offering a guaranteed refusal.
 */
const RATEABLE_STATUSES = new Set(['ACCEPTED', 'ACTIVE', 'COMPLETED'])

/** One engagement of this tester, from `GET /testers/discover/:id/engagements`. */
interface TesterEngagement {
  status: string
  completedAt: string | null
  project: { id: string; reference: string; title: string }
  build: { id: string; name: string } | null
  bugsReported: number
  testerUserId: string
  alreadyRated: boolean
}

/** What cancelling a payout request comes back with. */
const PAYMENT_NOTICES: Record<string, { tone: 'success' | 'error'; message: string }> = {
  'payout-request-cancelled': {
    tone: 'success',
    message: 'The payout request has been cancelled. Its amount is available to withdraw again.',
  },
  'payout-request-gone': {
    tone: 'error',
    message: 'That payout request is no longer open. It may have been paid or cancelled already.',
  },
  'payout-removed': {
    tone: 'success',
    message: 'The payout recorded in error has been removed, and the wallet below is up to date.',
  },
  'credit-removed': {
    tone: 'success',
    message: 'The credit recorded in error has been removed, and the wallet below is up to date.',
  },
  'payout-request-cancel-failed': {
    tone: 'error',
    message: 'The payout request could not be cancelled. Try again in a moment.',
  },
}

/** What each outcome of the rating form says. The page owns this copy. */
const RATING_NOTICES: Record<string, { tone: 'success' | 'error'; message: string }> = {
  'rating-saved': { tone: 'success', message: 'Your rating has been saved.' },
  'tester-status-saved': { tone: 'success', message: 'The tester status has been updated.' },
  'tester-status-forbidden': {
    tone: 'error',
    message: 'You do not have permission to change a tester status.',
  },
  'tester-status-illegal': {
    tone: 'error',
    message: 'That status change was not accepted — reload the page and try again.',
  },
  'tester-status-archived': {
    tone: 'error',
    message: 'This account is archived. Reinstate it from Users first.',
  },
  'tester-status-failed': {
    tone: 'error',
    message: 'The tester status could not be changed. Try again.',
  },
  'rating-duplicate': {
    tone: 'error',
    message: 'You have already rated this tester on that project.',
  },
  'rating-not-worked-together': {
    tone: 'error',
    message: 'That tester did not work on that project.',
  },
  'rating-forbidden': { tone: 'error', message: 'You do not have permission to leave ratings.' },
  'rating-needs-project': { tone: 'error', message: 'Choose the project the rating is about.' },
  'rating-invalid': { tone: 'error', message: 'Give a score from 1 to 5.' },
  'rating-failed': { tone: 'error', message: 'The rating could not be saved. Try again.' },
}

const SECTIONS = [
  { value: 'profile', label: 'Profile', icon: 'user-check' },
  { value: 'devices', label: 'Assets', icon: 'smartphone' },
  { value: 'skills', label: 'Skills and languages', icon: 'briefcase' },
  { value: 'work', label: 'Work history', icon: 'clipboard-check' },
  { value: 'payment', label: 'Payment details', icon: 'credit-card' },
  { value: 'ratings', label: 'Ratings', icon: 'star' },
] as const

interface PaymentAccountDetail {
  id: string
  country: string
  paymentType: string
  status: string
  bankName: string | null
  branchName: string | null
  accountNumberLast4: string | null
  paypalEmailMasked: string | null
  paytmNumberLast4: string | null
}

interface WalletBalance {
  currency: string
  /** The tester's payout method, for the transfer form. */
  paymentType: string | null
  /** What the tester has asked to be paid and nobody has paid yet. */
  openRequest: { id: string; amountMinor: string; currency: string; createdAt: string } | null
  availableMinor: string
  creditedMinor: string
  paidOutMinor: string
  /** Withheld from payouts and paid to the government — not owed to the tester. */
  tdsDeductedMinor: string
  requestedMinor: string
  /** Money held in another currency than the payment details, never added into the figures above. */
  otherWallets?: readonly OtherWallet[]
}

interface PaymentHistoryRow {
  id: string
  reference: string
  type: string
  amountMinor: string
  currency: string
  occurredAt: string
}

export default async function TesterDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{
    ratingsPage?: string
    paymentPage?: string
    section?: string
    edit?: string
    rate?: string
    notice?: string
    aiPreset?: string
    aiStudioNotice?: string
    aiStudioReason?: string
  }>
}) {
  const viewer = await requirePermission('tester.read')

  const { id } = await params
  const {
    ratingsPage,
    paymentPage,
    section: rawSection,
    edit,
    rate,
    notice,
    aiPreset,
    aiStudioNotice,
    aiStudioReason,
  } = await searchParams
  const section = resolveSection(SECTIONS, rawSection)

  let tester: TesterDetail | null = null
  let loadError: 'forbidden' | 'unknown' | null = null

  try {
    // `serverFetch` already unwraps the `{ data }` envelope — this IS the profile.
    tester = await serverFetch<TesterDetail>(`testers/${id}`)
    // Defensive: an API version skew (mid-deploy, stale cache) could omit a
    // field this page now expects. Normalise rather than crash on `.length`.
    if (tester) tester.workHistory ??= []
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) notFound()
    loadError = err instanceof ApiError && err.status === 403 ? 'forbidden' : 'unknown'
  }

  if (!tester) {
    return (
      <DetailShell
        crumbs={[{ label: 'Testers', href: BASE }, { label: 'Unavailable' }]}
        eyebrow="Accounts"
        title="Tester unavailable"
      >
        {loadError === 'forbidden' ? (
          <EmptyState
            icon="lock"
            title="You don't have access to this tester"
            description="Ask an administrator to grant you the tester.read permission."
            action={
              <Button href={BASE} variant="secondary" iconLeft="arrow-left">
                Back to testers
              </Button>
            }
          />
        ) : (
          <EmptyState
            icon="alert-triangle"
            title="Couldn't load this tester"
            description="The testers service is unreachable. Refresh in a moment."
            action={
              <Button href={BASE} variant="secondary" iconLeft="arrow-left">
                Back to testers
              </Button>
            }
          />
        )}
      </DetailShell>
    )
  }

  const detailPath = `${BASE}/${tester.id}`
  // The URL to land on when a modal closes -- this page, on whichever
  // section the user was already on, with `edit` (and any error/echo
  // params a rejected submit added) stripped.
  const closedHref = section === SECTIONS[0].value ? detailPath : `${detailPath}?section=${section}`
  const verificationModalOpen = edit === 'verification'
  // The statuses this viewer may move the tester to; see testerStatusChoices.
  const statusChoices = testerStatusChoices(tester.status, tester.user.status, {
    canVerify: hasPermission(viewer, 'tester.verify'),
    canSuspend: hasPermission(viewer, 'tester.suspend'),
  })
  // Not for someone whose role was changed away from tester: the API refuses,
  // since suspending here suspends their account.
  const stillTester = tester.user.role === 'TESTER'
  const canVerify = statusChoices.length > 0 && stillTester
  // A sub-admin held to their assigned projects cannot reveal bank details (the API refuses).
  const scopedToProjects =
    viewer.role === 'SUB_ADMIN' && viewer.permissions.includes('project.scope_to_assigned')
  const canDecryptPayment = hasPermission(viewer, 'payment_account.decrypt') && !scopedToProjects
  const canReadTransactions = hasPermission(viewer, 'transaction.read')
  // Writing money is a separate grant from reading it — the payout shortcut
  // is hidden for anyone who could only look.
  const canWriteTransactions = hasPermission(viewer, 'transaction.write')
  const canRate = viewer.role === 'ADMIN' || viewer.role === 'SUB_ADMIN'

  /**
   * Each pair here backs exactly one section — fetching all five on every
   * visit meant opening Profile waited on the payout instrument, payment
   * history, ratings (with pagination) and both work-history lists, none of
   * which Profile renders. Gating each on the section that actually reads it
   * means a visit only pays for the data it shows, and running the pair each
   * section needs together (payment account + history, projects + bugs)
   * instead of one after another cuts the round trips further.
   */
  const [
    paymentAccount,
    walletBalance,
    paymentHistory,
    ratings,
    platformProjects,
    reportedBugs,
    engagements,
  ] = await Promise.all([
    section === 'payment'
      ? serverFetchOrNull<PaymentAccountDetail | null>(`payment-accounts?userId=${tester.user.id}`)
      : Promise.resolve(null),
    // §23 "Account details" — the tester's current wallet balance, not just
    // the payout instrument above. Same numbers the tester's own dashboard
    // shows (`GET /transactions/payouts/mine`), admin-targeted.
    section === 'payment' && canReadTransactions
      ? serverFetchOrNull<WalletBalance>(`transactions/payouts/${tester.user.id}`)
      : Promise.resolve(null),
    // §23 "Account details" — payment HISTORY, not just the payout instrument
    // above. Reuses the exact Transaction rows the Transactions module already
    // tracks for this tester as counterparty.
    section === 'payment' && canReadTransactions
      ? loadList<PaymentHistoryRow>('transactions', {
          // Paged, not capped: a migrated tester can hold hundreds of rows,
          // and a fixed first page of ten made everything older look missing.
          page: parsePage(paymentPage),
          limit: 25,
          query: {
            counterpartyId: tester.user.id,
            type: 'TESTER_EARNING,TESTER_PAYOUT',
            sort: 'occurredAt',
            order: 'desc',
          },
        })
      : Promise.resolve({ error: 'forbidden' as const }),
    // Ratings are keyed by user id, not profile id.
    section === 'ratings'
      ? loadList<RatingRow>('ratings', {
          page: parsePage(ratingsPage),
          limit: RATINGS_PAGE_SIZE,
          query: { subjectUserId: tester.user.id },
        })
      : Promise.resolve({ error: 'forbidden' as const }),
    // §23 "Work history" — actual platform activity, alongside the tester's
    // own self-reported prior experience below. Both use tester.user.id: the
    // projects/bugs relations key on User.id, not the tester profile's id.
    section === 'work'
      ? loadList<PlatformProjectRow>('projects', {
          page: 1,
          limit: 25,
          query: { testerId: tester.user.id, sort: 'createdAt', order: 'desc' },
        })
      : Promise.resolve({ error: 'forbidden' as const }),
    section === 'work'
      ? loadList<ReportedBugRow>('bugs', {
          page: 1,
          limit: 10,
          query: { reportedById: tester.user.id, sort: 'createdAt', order: 'desc' },
        })
      : Promise.resolve({ error: 'forbidden' as const }),
    /**
     * Every project this tester has actually been on, so a rating can name
     * one. Admin-side callers get the unscoped list — see the route's own
     * note on why "no organisations" and "all organisations" differ.
     *
     * Best-effort: a failure costs the rating control, not the page.
     */
    section === 'ratings' && canRate
      ? serverFetchOrNull<readonly TesterEngagement[]>(`testers/discover/${id}/engagements`)
      : Promise.resolve(null),
  ])

  const ratingRows = 'error' in ratings ? [] : ratings.items

  /**
   * The engagement the rating dialog is open for, if any. Resolved from the
   * loaded list rather than trusted from the URL, so a hand-edited `?rate=`
   * naming a project this tester was never on simply opens nothing.
   */
  const ratingTarget = rate ? engagements?.find((e) => e.project.id === rate) : undefined

  const ratingNotice = notice ? RATING_NOTICES[notice] : undefined
  const paymentNotice = notice ? PAYMENT_NOTICES[notice] : undefined

  const engagementColumns: readonly TableColumn<TesterEngagement>[] = [
    {
      key: 'project',
      header: 'Project',
      render: (row) => row.project.title,
      renderSecondary: (row) =>
        row.build ? `${row.project.reference} · ${row.build.name}` : row.project.reference,
    },
    { key: 'status', header: 'Assignment', render: (row) => <StatusBadge status={row.status} /> },
    { key: 'bugs', header: 'Bugs', align: 'right', render: (row) => String(row.bugsReported) },
    {
      key: 'rate',
      header: '',
      align: 'right',
      interactive: true,
      render: (row) =>
        row.alreadyRated ? (
          <span style={{ color: 'var(--text-muted)', fontSize: 'var(--type-body-sm-size)' }}>
            Rated
          </span>
        ) : RATEABLE_STATUSES.has(row.status) ? (
          <Button
            href={`${detailPath}?section=ratings&rate=${row.project.id}`}
            variant="ghost"
            size="sm"
            iconLeft="star"
          >
            Rate
          </Button>
        ) : null,
    },
  ]
  const average = toRating(tester.ratingAverage)
  const location = [tester.city, tester.countryCode].filter(Boolean).join(', ')

  return (
    <DetailShell
      crumbs={[{ label: 'Testers', href: BASE }, { label: personName(tester.user) }]}
      eyebrow="Accounts"
      title={personName(tester.user)}
      subtitle={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--space-3)' }}>
          <Avatar name={personName(tester.user)} fileId={tester.user.avatarFileId} size="md" />
          <span>
            {tester.user.email} · Applied {formatDate(tester.createdAt)}
          </span>
        </span>
      }
      badges={
        <>
          <StatusBadge status={tester.status} />
          {tester.ndaAcceptedAt ? (
            <Badge tone="success" uppercase={false}>
              NDA accepted
            </Badge>
          ) : (
            <Badge tone="warning" uppercase={false}>
              NDA not accepted
            </Badge>
          )}
        </>
      }
      tabs={<SectionTabs basePath={detailPath} tabs={SECTIONS} active={section} />}
      aside={
        <>
          <Panel
            title="Verification"
            description="Where this application sits in review. We notify the tester on every change."
            actions={
              canVerify ? (
                <Button
                  href={`${detailPath}?section=${section}&edit=verification`}
                  variant="primary"
                  size="sm"
                >
                  Edit
                </Button>
              ) : undefined
            }
          >
            {canVerify ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
                <StatusBadge status={tester.status} />
              </div>
            ) : (
              <div
                style={{
                  display: 'flex',
                  gap: 'var(--space-3)',
                  color: 'var(--text-secondary)',
                  fontSize: 'var(--type-body-sm-size)',
                  lineHeight: 1.55,
                }}
              >
                <Icon name="lock" size={20} style={{ flexShrink: 0 }} />
                <p style={{ margin: 0 }}>
                  {tester.status === 'ARCHIVED'
                    ? 'This account is archived. Reinstate it from Users first.'
                    : !stillTester
                      ? 'This person is no longer a tester. Their account is managed in Users.'
                      : 'Ask an administrator for the permission. tester.verify covers verifying a tester; tester.suspend covers suspending and reinstating one.'}
                </p>
              </div>
            )}
          </Panel>

          {canVerify ? (
            <Modal open={verificationModalOpen} closedHref={closedHref} title="Verification">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-7)' }}>
                <TrackedForm action={setTesterStatus} style={FORM_STYLE}>
                  <input type="hidden" name="id" value={tester.id} />
                  <Field
                    label="Status"
                    htmlFor="status"
                    hint="Suspending also suspends the account, so the tester is signed out on their next request."
                  >
                    <Select
                      id="status"
                      name="status"
                      defaultValue={tester.status}
                      options={statusChoices.map((status) => ({
                        value: status,
                        label: titleCase(status),
                      }))}
                    />
                  </Field>
                  <Field
                    label="Note to the tester"
                    htmlFor="note"
                    hint="Optional. We include it in the notification."
                  >
                    <Textarea
                      id="note"
                      name="note"
                      rows={3}
                      maxLength={1000}
                      placeholder="What changed, and what happens next"
                    />
                  </Field>
                  <SubmitButton variant="primary" fullWidth pendingLabel="Saving status…">
                    Save status
                  </SubmitButton>
                </TrackedForm>
              </div>
            </Modal>
          ) : null}

          {/* Keyed on the account, not this profile: grants belong to the user. */}
          <AiStudioAccessPanel
            viewer={viewer}
            user={tester.user}
            pagePath={closedHref}
            edit={edit}
            preset={aiPreset}
            notice={aiStudioNotice}
            reason={aiStudioReason}
          />

          <Panel
            title="Performance"
            description="Recomputed by the API after every bug and rating write."
          >
            <DescriptionList
              items={[
                {
                  label: 'Average rating',
                  value: average === null ? null : <Score score={Math.round(average * 10) / 10} />,
                },
                { label: 'Ratings received', value: tester.ratingCount },
                { label: 'Bugs reported', value: tester.bugsReportedCount },
                { label: 'Bugs accepted', value: tester.bugsAcceptedCount },
                { label: 'Projects completed', value: tester.projectsCompletedCount },
              ]}
            />
          </Panel>
        </>
      }
    >
      {section === 'profile' ? (
        <>
          <Panel title="Profile" description="Maintained by the tester, reviewed by us.">
            <DescriptionList
              items={[
                { label: 'Headline', value: tester.headline },
                {
                  label: 'Experience',
                  value:
                    tester.experienceYears === null ? null : yearsLabel(tester.experienceYears),
                },
                {
                  label: 'Location',
                  value: location ? (
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 'var(--space-2)',
                      }}
                    >
                      <CountryFlag countryCode={tester.countryCode} size={16} />
                      <span>{location}</span>
                    </span>
                  ) : null,
                },
                { label: 'Account', value: <StatusBadge status={tester.user.status} /> },
                {
                  label: 'NDA accepted',
                  value: tester.ndaAcceptedAt ? formatDate(tester.ndaAcceptedAt) : null,
                },
                {
                  label: 'Verified',
                  value: tester.verifiedAt ? formatDate(tester.verifiedAt) : null,
                },
                { label: 'Bio', value: tester.bio, wide: true },
              ]}
            />
          </Panel>

          <Panel title="Contact info" description="How to reach this tester outside the platform.">
            <DescriptionList
              items={[
                { label: 'Email', value: tester.user.email },
                { label: 'Phone', value: tester.user.phone },
                {
                  label: 'LinkedIn',
                  // A link only when it is an https URL: older profiles may hold
                  // free text from before the field was checked.
                  value: tester.linkedinUrl?.startsWith('https://') ? (
                    <a
                      href={tester.linkedinUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{ color: 'var(--text-brand)', wordBreak: 'break-all' }}
                    >
                      {tester.linkedinUrl}
                    </a>
                  ) : (
                    tester.linkedinUrl
                  ),
                },
                {
                  label: 'Resume',
                  value: tester.resumeFile ? (
                    <DownloadLink
                      fileId={tester.resumeFile.id}
                      name={tester.resumeFile.originalName}
                      basePath="/app/admin/download"
                    />
                  ) : null,
                },
              ]}
            />
          </Panel>

          <Panel
            title="Account details"
            description="The account this tester profile is attached to."
          >
            <DescriptionList
              items={[
                { label: 'Role', value: titleCase(tester.user.role) },
                { label: 'Member since', value: formatDate(tester.user.createdAt) },
                {
                  label: 'Last sign-in',
                  value: tester.user.lastLoginAt ? formatDate(tester.user.lastLoginAt) : 'Never',
                },
                { label: 'Timezone', value: tester.user.timezone },
              ]}
            />
          </Panel>
        </>
      ) : null}

      {section === 'devices' ? (
        <>
          <Panel
            title="Devices"
            description="What this tester can test on. One device is marked primary."
            flush={tester.devices.length > 0}
          >
            {tester.devices.length > 0 ? (
              <Table
                ariaLabel="Devices"
                columns={deviceColumns}
                rows={tester.devices}
                rowKey={(device) => device.id}
              />
            ) : (
              <Muted>
                No devices listed. A tester adds their own devices, and cannot be assigned
                device-specific work until they do.
              </Muted>
            )}
          </Panel>

          {/*
            Browsers under the same tab as devices, which is why it is labelled
            "Assets" rather than "Devices". A tester's kit is both halves, and
            the Browsers list links a tester's name straight here — landing on
            a page with no browser on it was the whole complaint.
          */}
          <Panel
            title="Browsers"
            description="What this tester can test in, and the operating system behind it."
            flush={tester.browsers.length > 0}
          >
            {tester.browsers.length > 0 ? (
              <Table
                ariaLabel="Browsers"
                columns={browserColumns}
                rows={tester.browsers}
                rowKey={(row) => row.id}
              />
            ) : (
              <Muted>
                No browsers listed. A tester adds their own, the same way they add a device.
              </Muted>
            )}
          </Panel>
        </>
      ) : null}

      {section === 'work' ? (
        <>
          <Panel
            title="Projects on this platform"
            description="Every project this tester has been assigned to, across every status."
            flush={'items' in platformProjects && platformProjects.items.length > 0}
          >
            {'error' in platformProjects ? (
              <Muted>Projects could not be loaded.</Muted>
            ) : platformProjects.items.length === 0 ? (
              <Muted>Not assigned to a project yet.</Muted>
            ) : (
              <Table
                ariaLabel="Projects on this platform"
                columns={platformProjectColumns}
                rows={platformProjects.items}
                rowKey={(row) => row.id}
                rowHref={(row) => `/app/admin/projects/${row.id}`}
              />
            )}
          </Panel>

          <Panel
            title="Bugs reported"
            description={
              tester.bugsReportedCount > 10
                ? `The 10 most recent of ${tester.bugsReportedCount} reports.`
                : `${tester.bugsReportedCount} report${tester.bugsReportedCount === 1 ? '' : 's'}.`
            }
            flush={'items' in reportedBugs && reportedBugs.items.length > 0}
          >
            {'error' in reportedBugs ? (
              <Muted>Bugs could not be loaded.</Muted>
            ) : reportedBugs.items.length === 0 ? (
              <Muted>No bugs reported yet.</Muted>
            ) : (
              <Table
                ariaLabel="Bugs reported"
                columns={reportedBugColumns}
                rows={reportedBugs.items}
                rowKey={(row) => row.id}
                rowHref={(row) => `/app/admin/bugs/${row.id}`}
              />
            )}
          </Panel>

          <Panel
            title="Prior experience"
            description="Testing and QA experience before this platform, maintained by the tester on their own profile."
            flush={tester.workHistory.length > 0}
          >
            {tester.workHistory.length > 0 ? (
              <Table
                ariaLabel="Prior experience"
                columns={workHistoryColumns}
                rows={tester.workHistory}
                rowKey={(entry) => entry.id}
              />
            ) : (
              <Muted>No prior experience listed yet.</Muted>
            )}
          </Panel>
        </>
      ) : null}

      {section === 'skills' ? (
        <>
          <Panel
            title="Skills and languages"
            description="Both sets are maintained by the tester on their own profile."
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-6)' }}>
              <div>
                <p
                  className="c4t-eyebrow"
                  style={{ color: 'var(--text-muted)', margin: '0 0 var(--space-3)' }}
                >
                  Skills
                </p>
                {tester.skills.length > 0 ? (
                  <ul
                    style={{
                      listStyle: 'none',
                      margin: 0,
                      padding: 0,
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: 'var(--space-2)',
                    }}
                  >
                    {tester.skills.map(({ skill }) => (
                      <li key={skill.id}>
                        <Badge tone="brand" uppercase={false}>
                          {skill.name}
                        </Badge>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <Muted>No skills recorded yet.</Muted>
                )}
              </div>

              <div>
                <p
                  className="c4t-eyebrow"
                  style={{ color: 'var(--text-muted)', margin: '0 0 var(--space-3)' }}
                >
                  Languages
                </p>
                {tester.languages.length > 0 ? (
                  <ul
                    style={{
                      listStyle: 'none',
                      margin: 0,
                      padding: 0,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 'var(--space-2)',
                      maxWidth: '40ch',
                    }}
                  >
                    {tester.languages.map((language) => (
                      <li
                        key={language.code}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          gap: 'var(--space-4)',
                          fontSize: 'var(--type-body-sm-size)',
                        }}
                      >
                        <span style={{ color: 'var(--text-primary)' }}>
                          {languageName(language.code)}
                        </span>
                        <span style={{ color: 'var(--text-secondary)' }}>
                          {titleCase(language.proficiency)}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <Muted>No languages recorded yet.</Muted>
                )}
              </div>
            </div>
          </Panel>
        </>
      ) : null}

      {section === 'payment' ? (
        <>
          <Panel
            title="Wallet"
            description="This tester's current balance — the same numbers their own dashboard shows."
          >
            {paymentNotice ? (
              <p
                role="status"
                style={{
                  margin: '0 0 var(--space-5)',
                  padding: 'var(--space-4) var(--space-5)',
                  borderRadius: 'var(--radius-card)',
                  background:
                    paymentNotice.tone === 'success'
                      ? 'var(--status-success-bg)'
                      : 'var(--status-error-bg)',
                  color:
                    paymentNotice.tone === 'success'
                      ? 'var(--status-success-fg)'
                      : 'var(--status-error-fg)',
                  fontSize: 'var(--type-body-sm-size)',
                }}
              >
                {paymentNotice.message}
              </p>
            ) : null}
            {!canReadTransactions ? (
              <Muted>
                Ask an administrator to grant you the transaction.read permission to view wallet
                balances.
              </Muted>
            ) : !walletBalance ? (
              <Muted>Could not load the wallet balance. Try refreshing.</Muted>
            ) : (
              <DescriptionList
                items={[
                  {
                    label: 'Available to withdraw',
                    value: formatMoney(walletBalance.availableMinor, walletBalance.currency),
                  },
                  {
                    label: 'Already requested',
                    value: formatMoney(walletBalance.requestedMinor, walletBalance.currency),
                  },
                  {
                    label: 'Credited total',
                    value: formatMoney(walletBalance.creditedMinor, walletBalance.currency),
                  },
                  {
                    label: 'Paid out',
                    value: formatMoney(walletBalance.paidOutMinor, walletBalance.currency),
                  },
                  {
                    label: 'TDS deducted',
                    value: formatMoney(walletBalance.tdsDeductedMinor, walletBalance.currency),
                  },
                  ...(otherWalletsLine(walletBalance.otherWallets, formatMoney)
                    ? [
                        {
                          label: 'Other currencies',
                          value: otherWalletsLine(walletBalance.otherWallets, formatMoney),
                          wide: true,
                        },
                      ]
                    : []),
                ]}
              />
            )}
            {walletBalance ? (
              /*
               * The transfer is recorded here. With an open request it is
               * recorded against it and settles it, moving the amount from
               * Already requested to Paid out; without one it moves what is
               * available straight to Paid out.
               */
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 'var(--space-4)',
                  marginTop: 'var(--space-5)',
                  paddingTop: 'var(--space-5)',
                  borderTop: '1px solid var(--border-subtle)',
                }}
              >
                {walletBalance.openRequest ? (
                  <>
                    <span style={{ color: 'var(--text-primary)' }}>
                      Payout requested on {formatDate(walletBalance.openRequest.createdAt)}:{' '}
                      {formatMoney(
                        walletBalance.openRequest.amountMinor,
                        walletBalance.openRequest.currency,
                      )}
                    </span>
                    {canWriteTransactions ? (
                      <div style={{ display: 'flex', gap: 'var(--space-3)', flexWrap: 'wrap' }}>
                        <Button
                          href={recordTransferHref({
                            testerId: tester.user.id,
                            amountMinor: walletBalance.openRequest.amountMinor,
                            currency: walletBalance.openRequest.currency,
                            requestId: walletBalance.openRequest.id,
                            paymentType: walletBalance.paymentType,
                          })}
                          variant="primary"
                          size="sm"
                          iconLeft="banknote"
                        >
                          Record bank transfer
                        </Button>
                        <form action={cancelPayoutRequestAction}>
                          <input type="hidden" name="testerProfileId" value={id} />
                          <input
                            type="hidden"
                            name="requestId"
                            value={walletBalance.openRequest.id}
                          />
                          <SubmitButton variant="secondary" size="sm" pendingLabel="Cancelling…">
                            Cancel request
                          </SubmitButton>
                        </form>
                      </div>
                    ) : null}
                  </>
                ) : (
                  <>
                    <Muted>
                      No payout requested. A bank transfer recorded now goes straight from Available
                      to withdraw to Paid out.
                    </Muted>
                    {canWriteTransactions ? (
                      <div style={{ display: 'flex', gap: 'var(--space-3)', flexWrap: 'wrap' }}>
                        {walletBalance.availableMinor !== '0' ? (
                          <Button
                            href={recordTransferHref({
                              testerId: tester.user.id,
                              amountMinor: walletBalance.availableMinor,
                              currency: walletBalance.currency,
                              paymentType: walletBalance.paymentType,
                            })}
                            variant="secondary"
                            size="sm"
                            iconLeft="banknote"
                          >
                            Record bank transfer
                          </Button>
                        ) : null}
                        {/* Money left in another currency is paid out by a direct transfer in it. */}
                        {(walletBalance.otherWallets ?? [])
                          .filter((w) => w.availableMinor !== '0')
                          .map((w) => (
                            <Button
                              key={w.currency}
                              href={recordTransferHref({
                                testerId: tester.user.id,
                                amountMinor: w.availableMinor,
                                currency: w.currency,
                                paymentType: walletBalance.paymentType,
                              })}
                              variant="secondary"
                              size="sm"
                              iconLeft="banknote"
                            >
                              {`Record bank transfer in ${w.currency}`}
                            </Button>
                          ))}
                      </div>
                    ) : null}
                  </>
                )}
              </div>
            ) : null}
          </Panel>

          <Panel
            title="Payment details"
            description="Where this tester's earnings get paid out. Maintained by the tester on their own profile. Sensitive fields are encrypted at rest and shown masked here by default."
          >
            {!paymentAccount ? (
              <Muted>No payment details on file yet.</Muted>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}>
                <DescriptionList
                  items={[
                    { label: 'Country', value: titleCase(paymentAccount.country) },
                    { label: 'Payout method', value: titleCase(paymentAccount.paymentType) },
                    { label: 'Status', value: titleCase(paymentAccount.status) },
                    ...(paymentAccount.bankName
                      ? [{ label: 'Bank', value: paymentAccount.bankName }]
                      : []),
                    ...(paymentAccount.branchName
                      ? [{ label: 'Branch', value: paymentAccount.branchName }]
                      : []),
                    ...(paymentAccount.accountNumberLast4
                      ? [
                          {
                            label: 'Account number',
                            value: `•••• ${paymentAccount.accountNumberLast4}`,
                          },
                        ]
                      : []),
                    ...(paymentAccount.paypalEmailMasked
                      ? [{ label: 'PayPal', value: paymentAccount.paypalEmailMasked }]
                      : []),
                    ...(paymentAccount.paytmNumberLast4
                      ? [{ label: 'Paytm', value: `•••• ${paymentAccount.paytmNumberLast4}` }]
                      : []),
                  ]}
                />

                {canDecryptPayment ? (
                  <RevealPaymentDetails paymentAccountId={paymentAccount.id} />
                ) : scopedToProjects ? (
                  <Muted>
                    You are limited to your assigned projects, so you cannot view decrypted details.
                  </Muted>
                ) : (
                  <Muted>
                    Ask an administrator to grant you the payment_account.decrypt permission to view
                    decrypted details.
                  </Muted>
                )}
              </div>
            )}
          </Panel>

          <Panel
            title="Payment history"
            description="Earnings and payouts recorded against this tester. The same rows the Transactions module tracks, filtered to this tester."
            flush={'items' in paymentHistory && paymentHistory.items.length > 0}
            actions={
              /*
               * Deliberately a link into the existing transaction form with
               * this tester pre-filled, not a payout form of its own. A
               * second way to write money would be a second set of rules to
               * keep in step with the first; this is one ledger reached from
               * a convenient place. The form already echoes these params.
               */
              /*
               * A CREDIT adds to the tester's wallet (TESTER_EARNING). The
               * bank transfer is not offered here: it is recorded against the
               * tester's request, from the Wallet panel above. A "Debit
               * payout" button here once recorded transfers that left the
               * request open, so the same money was paid out twice.
               */
              canWriteTransactions ? (
                <Button
                  href={`/app/admin/transactions/new?type=TESTER_EARNING&counterpartyId=${tester.user.id}${walletBalance?.paymentType ? `&currency=${walletBalance.currency}` : ''}`}
                  variant="primary"
                  size="sm"
                  iconLeft="plus"
                >
                  Credit wallet
                </Button>
              ) : undefined
            }
          >
            {'error' in paymentHistory ? (
              <Muted>
                {paymentHistory.error === 'forbidden'
                  ? 'Ask an administrator to grant you the transaction.read permission.'
                  : 'The transactions service is unreachable. Refresh in a moment.'}
              </Muted>
            ) : paymentHistory.items.length === 0 ? (
              <Muted>No earnings or payouts recorded yet.</Muted>
            ) : (
              <>
                <Table
                  ariaLabel="Payment history"
                  columns={paymentHistoryColumns}
                  rows={paymentHistory.items}
                  rowKey={(row) => row.id}
                  rowHref={(row) => `/app/admin/transactions/${row.id}`}
                />
                <div
                  style={{
                    padding: 'var(--space-5) var(--space-6)',
                    borderTop: '1px solid var(--border-subtle)',
                  }}
                >
                  <Pagination
                    page={paymentHistory.meta.page}
                    totalPages={Math.max(1, paymentHistory.meta.totalPages)}
                    total={paymentHistory.meta.total}
                    limit={paymentHistory.meta.limit}
                    hrefFor={(target) =>
                      target > 1
                        ? `${detailPath}?section=payment&paymentPage=${target}`
                        : `${detailPath}?section=payment`
                    }
                  />
                </div>
              </>
            )}
          </Panel>
        </>
      ) : null}

      {section === 'ratings' ? (
        <>
          {ratingNotice ? (
            <p
              role="status"
              style={{
                margin: 0,
                padding: 'var(--space-4) var(--space-5)',
                borderRadius: 'var(--radius-card)',
                background:
                  ratingNotice.tone === 'success'
                    ? 'var(--status-success-bg)'
                    : 'var(--status-error-bg)',
                color:
                  ratingNotice.tone === 'success'
                    ? 'var(--status-success-fg)'
                    : 'var(--status-error-fg)',
                fontSize: 'var(--type-body-sm-size)',
              }}
            >
              {ratingNotice.message}
            </p>
          ) : null}

          <Panel
            title="Ratings received"
            description="Reviews left on this tester. Hidden reviews stay listed, and are left out of the average."
            actions={
              <Link
                href={`/app/admin/ratings?subjectUserId=${tester.user.id}`}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 'var(--space-2)',
                  padding: 'var(--space-2) var(--space-3)',
                  borderRadius: 'var(--radius-input)',
                  border: '1px solid var(--border-default)',
                  fontSize: 'var(--type-body-sm-size)',
                  color: 'var(--text-primary)',
                  textDecoration: 'none',
                }}
              >
                View all
                <Icon name="arrow-right" size={14} />
              </Link>
            }
            flush={ratingRows.length > 0}
          >
            {'error' in ratings ? (
              <Muted>
                {ratings.error === 'forbidden'
                  ? 'Ask an administrator to grant you the rating.read permission.'
                  : 'The ratings service is unreachable. Refresh in a moment.'}
              </Muted>
            ) : ratingRows.length === 0 ? (
              <Muted>
                No ratings yet. One appears here when a customer reviews this tester on a project
                they worked on together.
              </Muted>
            ) : (
              <>
                <Table
                  ariaLabel="Ratings received"
                  columns={ratingColumns}
                  rows={ratingRows}
                  rowKey={(row) => row.id}
                />
                <div
                  style={{
                    padding: 'var(--space-5) var(--space-6)',
                    borderTop: '1px solid var(--border-subtle)',
                  }}
                >
                  <Pagination
                    page={ratings.meta.page}
                    totalPages={Math.max(1, ratings.meta.totalPages)}
                    total={ratings.meta.total}
                    limit={ratings.meta.limit}
                    hrefFor={(target) =>
                      target > 1
                        ? `${detailPath}?section=ratings&ratingsPage=${target}`
                        : `${detailPath}?section=ratings`
                    }
                  />
                </div>
              </>
            )}
          </Panel>

          {/*
            Rating is done from a piece of work, never from the person in the
            abstract: the API requires a project the tester was actually on,
            so the control belongs on the engagement rather than at the top of
            the record. Same reasoning, and same shape, as the customer's own
            crowdtester profile.
          */}
          {canRate ? (
            <Panel
              title="Rate this tester"
              description="Ratings attach to a project the tester worked on. Each project can be rated once by you."
              flush={!!engagements && engagements.length > 0}
            >
              {!engagements ? (
                <Muted>Their project history could not be loaded. Refresh in a moment.</Muted>
              ) : engagements.length === 0 ? (
                <Muted>
                  This tester has not been on a project yet, so there is nothing to rate.
                </Muted>
              ) : (
                <Table
                  ariaLabel="Projects available to rate"
                  columns={engagementColumns}
                  rows={[...engagements]}
                  // A tester can hold two engagements on the same project
                  // (one per build) with the same status, so the build has
                  // to be part of the key too.
                  rowKey={(row) => `${row.project.id}-${row.build?.id ?? 'none'}-${row.status}`}
                />
              )}
            </Panel>
          ) : null}

          {ratingTarget ? (
            <Modal
              open
              closedHref={`${detailPath}?section=ratings`}
              title={`Rate on ${ratingTarget.project.reference}`}
            >
              <TrackedForm action={rateTesterAction} style={FORM_STYLE}>
                <input type="hidden" name="testerProfileId" value={id} />
                <input type="hidden" name="subjectUserId" value={ratingTarget.testerUserId} />
                <input type="hidden" name="projectId" value={ratingTarget.project.id} />
                <input type="hidden" name="returnTo" value={`${detailPath}?section=ratings`} />
                <Field label="Score" htmlFor="rating-score" required>
                  <Select
                    id="rating-score"
                    name="score"
                    required
                    defaultValue="5"
                    options={[5, 4, 3, 2, 1].map((n) => ({
                      value: String(n),
                      label: `${n} out of 5`,
                    }))}
                  />
                </Field>
                <Field
                  label="Comment"
                  htmlFor="rating-comment"
                  hint="Optional. The tester can read this."
                >
                  <Textarea id="rating-comment" name="comment" rows={4} maxLength={2000} />
                </Field>
                <SubmitButton variant="primary" pendingLabel="Saving…">
                  Save rating
                </SubmitButton>
              </TrackedForm>
            </Modal>
          ) : null}
        </>
      ) : null}
    </DetailShell>
  )
}
