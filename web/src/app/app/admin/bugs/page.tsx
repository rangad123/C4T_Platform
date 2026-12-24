import { requirePermission } from '@/lib/auth/session'
import { AdminListPage } from '@/components/admin/AdminListPage'
import { Avatar } from '@/components/admin/Avatar'
import { CountryFlag } from '@/components/admin/CountryFlag'
import { ListFilters } from '@/components/admin/ListFilters'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { StatusBadge, SeverityBadge } from '@/components/admin/StatusBadge'
import { Select } from '@/components/ds/forms/Select'
import { Input } from '@/components/ds/forms/Input'
import { loadList, parsePage, pageHrefBuilder } from '@/lib/admin/list'
import { formatDate, personName, searchTerm, titleCase, hasFilter } from '@/lib/admin/format'
import { bugHref } from '@/lib/admin/bug-back'
import { lastEditedColumn } from '@/components/bug-tracker/ProjectBugFilters'
import { bulkChangeBugStatusAction } from './actions'
import type { TableColumn } from '@/components/ds/admin/Table'
import { BUG_SEVERITIES, BUG_STATUSES, isOneOf } from '@/lib/domain/enums'

const PAGE_SIZE = 25
const BASE = '/app/admin/bugs'
const STATUSES = BUG_STATUSES
const SEVERITIES = BUG_SEVERITIES
const SORT_OPTIONS = [
  { value: 'createdAt', label: 'Reported' },
  { value: 'updatedAt', label: 'Last updated' },
  { value: 'severity', label: 'Severity' },
  { value: 'status', label: 'Status' },
  { value: 'reference', label: 'Reference' },
] as const
const SORT_FIELDS = SORT_OPTIONS.map((o) => o.value)

/** Independent of severity/status — what kind of defect this is. */
export const BUG_TYPES = [
  'CRASH',
  'APP_FREEZE',
  'FUNCTIONAL',
  'UI',
  'UX',
  'SECURITY',
  'PERFORMANCE',
] as const

interface BugRow {
  id: string
  reference: string
  title: string
  severity: string
  status: string
  type: string | null
  featureId: string | null
  feature: { id: string; name: string } | null
  deviceModel: string | null
  osName: string | null
  osVersion: string | null
  browser: string | null
  createdAt: string
  updatedAt: string
  project: { id: string; reference: string; title: string } | null
  reportedBy: {
    id: string
    firstName: string | null
    lastName: string | null
    /** Their picture, when they have uploaded one. Absent falls back to initials. */
    avatarFileId: string | null
    testerProfile: { countryCode: string | null } | null
  } | null
  _count: { attachments: number; comments: number }
}

/**
 * `/app/admin/bugs` — every defect reported across every project.
 *
 * Severity comes before status in the column order on purpose: triage reads
 * "how bad is it" first and "where is it in the workflow" second.
 *
 * The environment column collapses device / OS / browser into one line. They
 * are separate fields on the API because a report may only carry some of them,
 * but as three columns they were mostly em dashes.
 */
export default async function BugsPage({
  searchParams,
}: {
  searchParams: Promise<{
    status?: string
    severity?: string
    type?: string
    search?: string
    page?: string
    sort?: string
    order?: string
    /**
     * Project-scoped view. Set when arriving from a project's "View all
     * bugs" link — narrows the list to that project only. The API filter
     * accepts this on `listBugsQuery`.
     */
    projectId?: string
    /** Set by `bulkChangeBugStatusAction` — see the notice strip below. */
    notice?: string
    moved?: string
    skipped?: string
    /** Set by the bulk Jira export. */
    exported?: string
    error?: string
  }>
}) {
  await requirePermission('bug.read')

  const params = await searchParams

  /*
    What the bulk action actually did.

    The API reports `updated` and `skipped` per row — a bug already in the
    target status, or one the caller may not move, is skipped rather than
    failing the batch. Reporting only "done" made moving six of ten look
    identical to moving all ten.
  */
  const bulkNoticeCopy = ((): { tone: 'success' | 'warning' | 'error'; message: string } | null => {
    const p = params
    if (!p.notice && !p.error) return null
    if (p.notice === 'bulk-forbidden') {
      return { tone: 'error', message: 'You do not have permission to change those bugs.' }
    }
    if (p.notice === 'bulk-invalid') {
      return {
        tone: 'error',
        message: 'That change was not accepted. Pick a status or a severity.',
      }
    }
    if (p.notice === 'bulk-note-required') {
      return {
        tone: 'error',
        message: 'Rejecting a bug or marking it won’t fix needs a note. Add one and apply again.',
      }
    }
    if (p.notice === 'bulk-duplicate') {
      return {
        tone: 'error',
        message:
          'Mark duplicates one at a time, from the bug page, so each names the bug it duplicates.',
      }
    }
    if (p.notice === 'bulk-failed') {
      return { tone: 'error', message: 'Those bugs could not be updated. Try again in a moment.' }
    }
    if (p.notice === 'jira-bulk') {
      const exported = Number(p.exported ?? 0)
      const skipped = Number(p.skipped ?? 0)
      return {
        tone: skipped > 0 ? 'warning' : 'success',
        message:
          `${exported} bug${exported === 1 ? '' : 's'} exported to Jira.` +
          (skipped > 0
            ? ` ${skipped} skipped — already in Jira, no Jira connection for that organisation, or Jira refused it. The bug page says which.`
            : ''),
      }
    }
    if (p.error) return { tone: 'error', message: p.error.slice(0, 240) }
    if (p.notice !== 'bulk-applied') return null
    const moved = Number(p.moved ?? 0)
    const skipped = Number(p.skipped ?? 0)
    if (moved === 0 && skipped > 0) {
      return {
        tone: 'warning',
        message: `Nothing changed — all ${skipped} were already in that state or are not yours to move.`,
      }
    }
    return {
      tone: skipped > 0 ? 'warning' : 'success',
      message:
        skipped > 0
          ? `${moved} bug${moved === 1 ? '' : 's'} updated. ${skipped} skipped — already in that state, or not yours to move.`
          : `${moved} bug${moved === 1 ? '' : 's'} updated.`,
    }
  })()

  const bulkNotice = bulkNoticeCopy ? (
    <p
      role={bulkNoticeCopy.tone === 'success' ? 'status' : 'alert'}
      style={{
        margin: 0,
        padding: 'var(--space-4) var(--space-5)',
        borderRadius: 'var(--radius-card)',
        background:
          bulkNoticeCopy.tone === 'success'
            ? 'var(--status-success-bg)'
            : bulkNoticeCopy.tone === 'warning'
              ? 'var(--status-warning-bg)'
              : 'var(--status-error-bg)',
        color:
          bulkNoticeCopy.tone === 'success'
            ? 'var(--status-success-fg)'
            : bulkNoticeCopy.tone === 'warning'
              ? 'var(--status-warning-fg)'
              : 'var(--status-error-fg)',
      }}
    >
      {bulkNoticeCopy.message}
    </p>
  ) : null
  const status = STATUSES.includes(params.status as (typeof STATUSES)[number])
    ? params.status
    : undefined
  const severity = SEVERITIES.includes(params.severity as (typeof SEVERITIES)[number])
    ? params.severity
    : undefined
  const sort = SORT_FIELDS.includes(params.sort as (typeof SORT_FIELDS)[number])
    ? params.sort
    : undefined
  const order = params.order === 'asc' ? 'asc' : params.order === 'desc' ? 'desc' : undefined
  const type = isOneOf(BUG_TYPES, params.type as (typeof BUG_TYPES)[number])
    ? params.type
    : undefined
  const search = searchTerm(params.search)
  const projectId = params.projectId?.length === 25 ? params.projectId : undefined
  const page = parsePage(params.page)

  const result = await loadList<BugRow>('bugs', {
    page,
    limit: PAGE_SIZE,
    query: { status, severity, type, search, projectId, sort, order },
  })

  const hrefFor = pageHrefBuilder(BASE, { status, severity, type, search, projectId, sort, order })

  const columns: readonly TableColumn<BugRow>[] = [
    {
      key: 'select',
      // Owns the bulk-select checkbox. Without this the row link swallows the
      // click and the checkbox navigates instead of toggling.
      interactive: true,
      header: (
        <input
          type="checkbox"
          name="select-all"
          aria-label="Select all bugs on this page"
          form="bugs-bulk-form"
          style={{ margin: 0, cursor: 'pointer' }}
        />
      ),
      width: 36,
      render: (row) => (
        <input
          type="checkbox"
          name="ids"
          value={row.id}
          form="bugs-bulk-form"
          aria-label={`Select ${row.reference}`}
          style={{ margin: 0, cursor: 'pointer' }}
        />
      ),
    },
    {
      key: 'title',
      header: 'Bug',
      render: (row) => row.title,
      renderSecondary: (row) =>
        [row.reference, row.project?.reference, row.feature?.name].filter(Boolean).join(' · '),
    },
    {
      key: 'type',
      header: 'Type',
      render: (row) => (row.type ? titleCase(row.type) : '—'),
    },
    {
      key: 'severity',
      header: 'Severity',
      render: (row) => <SeverityBadge severity={row.severity} />,
    },
    { key: 'status', header: 'Status', render: (row) => <StatusBadge status={row.status} /> },
    {
      key: 'environment',
      header: 'Environment',
      render: (row) => {
        const bits = [
          row.deviceModel,
          [row.osName, row.osVersion].filter(Boolean).join(' ') || null,
          row.browser,
        ].filter(Boolean)
        return bits.length > 0 ? bits.join(' · ') : '—'
      },
    },
    {
      key: 'reporter',
      header: 'Reported by',
      render: (row) => {
        const countryCode = row.reportedBy?.testerProfile?.countryCode ?? null
        return (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--space-2)' }}>
            <Avatar
              name={personName(row.reportedBy)}
              fileId={row.reportedBy?.avatarFileId ?? null}
              size="sm"
            />
            <CountryFlag countryCode={countryCode} size={14} />
            <span>{personName(row.reportedBy)}</span>
          </span>
        )
      },
    },
    {
      key: 'created',
      header: 'Reported',
      align: 'right',
      render: (row) => formatDate(row.createdAt),
    },
    lastEditedColumn<BugRow>(),
  ]

  return (
    <AdminListPage
      eyebrow="Delivery"
      title="Bugs"
      description="Every defect across every project, newest first. Filter by severity to work the critical queue, or by status to find what is waiting on triage."
      crumbs={
        projectId
          ? [
              { label: 'Projects', href: '/app/admin/projects' },
              { label: 'Project', href: `/app/admin/projects/${projectId}` },
              { label: 'Bugs' },
            ]
          : [{ label: 'Bugs' }]
      }
      result={result}
      columns={columns}
      rowKey={(row) => row.id}
      rowHref={(row) => bugHref(`${BASE}/${row.id}`, hrefFor(page))}
      hrefFor={hrefFor}
      filtered={hasFilter([status, severity, type, search, projectId])}
      permission="bug.read"
      emptyIcon="clipboard-check"
      emptyTitle={projectId ? 'No bugs on this project yet' : 'No bugs reported yet'}
      emptyDescription={
        projectId
          ? 'Bugs filed against this project appear here. Clear the project filter to see all bugs.'
          : 'Defects appear here as soon as a tester files one against an active project.'
      }
      toolbar={
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          {bulkNotice}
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
                // A project-scoped list stays on its project while filtering and after Clear.
                hidden={{ projectId }}
                clearHref={projectId ? `${BASE}?projectId=${projectId}` : undefined}
                search={{ value: search, placeholder: 'Title or reference' }}
                selects={[
                  {
                    name: 'severity',
                    label: 'Severity',
                    options: SEVERITIES,
                    value: severity,
                    allLabel: 'All severities',
                  },
                  {
                    name: 'status',
                    label: 'Status',
                    options: STATUSES,
                    value: status,
                    allLabel: 'All statuses',
                  },
                  {
                    name: 'type',
                    label: 'Type',
                    options: BUG_TYPES,
                    value: type,
                    allLabel: 'All types',
                  },
                ]}
                sort={{
                  name: 'sort',
                  orderName: 'order',
                  options: SORT_OPTIONS,
                  value: sort,
                  order,
                }}
              />
            </div>
          </div>

          {/*
            Bulk-action form. The form lives here but the checkboxes it reads
            are inside the table rendered by `AdminListPage` below — they
            reference this form via `form="bugs-bulk-form"`, which is the
            standard HTML mechanism for submitting inputs from outside their
            owning form. Net effect: one form, two subtrees, no client JS.
          */}
          <form
            id="bugs-bulk-form"
            action={bulkChangeBugStatusAction}
            style={{
              display: 'flex',
              gap: 'var(--space-3)',
              alignItems: 'flex-end',
              flexWrap: 'wrap',
              padding: 'var(--space-4)',
              border: '1px solid var(--border-subtle)',
              borderRadius: 'var(--radius-card)',
              background: 'var(--surface-sunken)',
            }}
          >
            <Select
              name="status"
              defaultValue=""
              options={[
                { value: '', label: 'Set status…' },
                // A duplicate names the bug it duplicates; a batch has no one target.
                ...STATUSES.filter((value) => value !== 'DUPLICATE').map((value) => ({
                  value,
                  label: titleCase(value),
                })),
              ]}
              aria-label="Bulk status change"
            />
            <Select
              name="severity"
              defaultValue=""
              options={[
                { value: '', label: 'Set severity…' },
                ...SEVERITIES.map((value) => ({ value, label: titleCase(value) })),
              ]}
              aria-label="Bulk severity change"
            />
            <Input
              name="note"
              maxLength={2000}
              placeholder="Note (needed to reject or mark won’t fix)"
              aria-label="Note for the status change"
            />
            <SubmitButton variant="secondary" iconLeft="check-check" pendingLabel="Applying…">
              Apply to selected
            </SubmitButton>
            <SubmitButton
              variant="secondary"
              iconLeft="upload"
              name="intent"
              value="jira"
              pendingLabel="Exporting…"
            >
              Export selected to Jira
            </SubmitButton>
            <p
              style={{
                margin: 0,
                color: 'var(--text-muted)',
                fontSize: 'var(--type-body-sm-size)',
                flex: 1,
                minWidth: 240,
              }}
            >
              Tick the checkboxes on the rows you want to update, then choose a new status or
              severity and submit. Rows that cannot make the change are skipped rather than aborting
              the batch.
            </p>
          </form>
        </div>
      }
    />
  )
}
