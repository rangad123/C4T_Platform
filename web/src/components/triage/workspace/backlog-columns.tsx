import type { TableColumn } from '@/components/ds/admin/Table'
import {
  TriagePriorityBadge,
  TriageSeverityBadge,
  TriageStatusBadge,
} from '@/components/triage/TriageBadges'
import { formatDate } from '@/lib/admin/format'
import { firstAndMore, plural } from '@/lib/triage/format'
import { effectiveValue } from '@/lib/triage/labels'
import type { IssueListRow } from '@/lib/triage/types'
import styles from './workspace.module.css'

/** The issue list's 8 columns, what to act on first (at 390 the table scrolls sideways). */
export function backlogColumns(): readonly TableColumn<IssueListRow>[] {
  return [
    {
      key: 'issue',
      header: 'Issue',
      render: (r) => r.title,
      renderSecondary: (r) => (
        <span className={styles.ref}>
          {r.fixRank !== null ? `${r.reference} · #${r.fixRank}` : r.reference}
        </span>
      ),
    },
    { key: 'status', header: 'Status', render: (r) => <TriageStatusBadge status={r.status} /> },
    {
      key: 'priority',
      header: 'Priority',
      render: (r) => {
        const v = effectiveValue(r.priority, r.recommended.priority)
        return <TriagePriorityBadge priority={v.value} suggested={v.suggested} />
      },
    },
    {
      key: 'severity',
      header: 'Severity',
      render: (r) => {
        const v = effectiveValue(r.severity, r.recommended.severity)
        return <TriageSeverityBadge severity={v.value} suggested={v.suggested} />
      },
    },
    { key: 'assignee', header: 'Assigned to', render: (r) => r.assignee?.name ?? 'Unassigned' },
    { key: 'areas', header: 'Area', render: (r) => firstAndMore(r.areas) },
    {
      key: 'reports',
      header: 'Reports',
      render: (r) => (
        <span className={styles.num}>
          {r.duplicateCount + 1} · {plural(r.reporterCount, 'tester')}
        </span>
      ),
    },
    { key: 'last', header: 'Last reported', render: (r) => formatDate(r.lastReportedAt) },
  ]
}
