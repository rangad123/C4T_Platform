import { Badge } from '@/components/ds/core/Badge'
import type { TableColumn } from '@/components/ds/admin/Table'
import {
  TriagePriorityBadge,
  TriageSeverityBadge,
  TriageStatusBadge,
} from '@/components/triage/TriageBadges'
import { formatPercent, plural } from '@/lib/triage/format'
import { categoryLabel, effectiveValue } from '@/lib/triage/labels'
import type { IssueListRow } from '@/lib/triage/types'
import styles from './workspace.module.css'

const initials = (name: string) =>
  name
    .split(/\s+/)
    .map((w) => w.charAt(0))
    .join('')
    .slice(0, 2)
    .toUpperCase()

/** Confident enough to act on at 80, to read twice below 50. */
const confidenceTone = (n: number) => (n >= 80 ? 'success' : n >= 50 ? 'info' : 'warning')

/**
 * The triaged bugs, what to act on first (at 390 the table scrolls sideways). The bug ID is the
 * testers' reference of the report that started the issue, never the issue's own.
 */
export function backlogColumns(): readonly TableColumn<IssueListRow>[] {
  return [
    {
      key: 'bug',
      header: 'Bug ID',
      render: (r) => <span className={styles.ref}>{r.bugRefs[0] ?? '—'}</span>,
      renderSecondary: (r) =>
        r.duplicateCount > 0 ? (
          <span className={styles.muted}>+{plural(r.duplicateCount, 'duplicate')}</span>
        ) : null,
    },
    { key: 'title', header: 'Title', render: (r) => r.title },
    { key: 'category', header: 'Category', render: (r) => categoryLabel(r.category) },
    {
      key: 'severity',
      header: 'Severity',
      render: (r) => (
        <TriageSeverityBadge severity={effectiveValue(r.severity, r.recommended.severity)} />
      ),
    },
    {
      key: 'priority',
      header: 'Priority',
      render: (r) => (
        <TriagePriorityBadge priority={effectiveValue(r.priority, r.recommended.priority)} />
      ),
    },
    {
      key: 'assignee',
      header: 'Assigned to',
      render: (r) =>
        r.assignee ? (
          <>
            <span className={styles.avatar} aria-hidden="true">
              {initials(r.assignee.name)}
            </span>
            {r.assignee.name}
          </>
        ) : (
          <span className={styles.muted}>Unassigned</span>
        ),
    },
    { key: 'status', header: 'Status', render: (r) => <TriageStatusBadge status={r.status} /> },
    {
      key: 'confidence',
      header: 'AI confidence',
      render: (r) => (
        <Badge tone={confidenceTone(r.recommended.confidence)} uppercase={false}>
          {formatPercent(r.recommended.confidence)}
        </Badge>
      ),
    },
  ]
}
