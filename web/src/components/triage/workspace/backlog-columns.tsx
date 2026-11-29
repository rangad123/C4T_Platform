import type { TableColumn } from '@/components/ds/admin/Table'
import {
  TriagePriorityBadge,
  TriageSeverityBadge,
  TriageStatusBadge,
} from '@/components/triage/TriageBadges'
import { formatDate } from '@/lib/admin/format'
import { firstAndMore, formatPercent } from '@/lib/triage/format'
import { effectiveValue } from '@/lib/triage/labels'
import type { IssueListRow } from '@/lib/triage/types'
import styles from './workspace.module.css'

/** The backlog's 11 columns (PHASE_3_DESIGN §3.2), each one named field of IssueListRow. */
export function backlogColumns(): readonly TableColumn<IssueListRow>[] {
  return [
    {
      key: 'bug',
      header: 'Bug',
      render: (r) => r.title,
      renderSecondary: (r) => (
        <span className={styles.ref}>
          {r.fixRank !== null ? `${r.reference} · #${r.fixRank}` : r.reference}
        </span>
      ),
    },
    {
      key: 'severity',
      header: 'Severity',
      render: (r) => {
        const v = effectiveValue(r.severity, r.recommended.severity)
        return <TriageSeverityBadge severity={v.value} suggested={v.suggested} />
      },
    },
    {
      key: 'priority',
      header: 'Priority',
      render: (r) => {
        const v = effectiveValue(r.priority, r.recommended.priority)
        return <TriagePriorityBadge priority={v.value} suggested={v.suggested} />
      },
    },
    {
      key: 'confidence',
      header: 'Confidence',
      align: 'right',
      render: (r) => <span className={styles.num}>{formatPercent(r.recommended.confidence)}</span>,
    },
    { key: 'status', header: 'Status', render: (r) => <TriageStatusBadge status={r.status} /> },
    { key: 'areas', header: 'Affected functionality', render: (r) => firstAndMore(r.areas) },
    {
      key: 'duplicates',
      header: 'Duplicates',
      align: 'right',
      render: (r) => <span className={styles.num}>{r.duplicateCount}</span>,
    },
    {
      key: 'reporters',
      header: 'Reporters',
      align: 'right',
      render: (r) => <span className={styles.num}>{r.reporterCount}</span>,
    },
    { key: 'assignee', header: 'Assigned to', render: (r) => r.assignee?.name ?? 'Unassigned' },
    { key: 'first', header: 'First reported', render: (r) => formatDate(r.firstReportedAt) },
    { key: 'last', header: 'Last reported', render: (r) => formatDate(r.lastReportedAt) },
  ]
}
