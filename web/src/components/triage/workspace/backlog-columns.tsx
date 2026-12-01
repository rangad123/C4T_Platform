import type { TableColumn } from '@/components/ds/admin/Table'
import {
  TriagePriorityBadge,
  TriageSeverityBadge,
  TriageStatusBadge,
} from '@/components/triage/TriageBadges'
import { TriageProgress } from '@/components/triage/run/TriageControls'
import { plural } from '@/lib/triage/format'
import { effectiveValue } from '@/lib/triage/labels'
import { STATE_LABELS } from '@/lib/triage/run'
import type { BugTriageState, IssueListRow } from '@/lib/triage/types'
import styles from './workspace.module.css'

/** The triaged issues, what to act on first (at 390 the table scrolls sideways). */
export function backlogColumns(
  states: ReadonlyMap<string, BugTriageState>,
): readonly TableColumn<IssueListRow>[] {
  return [
    {
      key: 'issue',
      header: 'Issue',
      render: (r) => r.title,
      renderSecondary: (r) => (
        <span className={styles.ref}>
          {r.duplicateCount > 0
            ? `${r.reference} · ${plural(r.duplicateCount + 1, 'report')}`
            : r.reference}
        </span>
      ),
    },
    { key: 'status', header: 'Status', render: (r) => <TriageStatusBadge status={r.status} /> },
    {
      key: 'priority',
      header: 'Priority',
      render: (r) => (
        <TriagePriorityBadge priority={effectiveValue(r.priority, r.recommended.priority).value} />
      ),
    },
    {
      key: 'severity',
      header: 'Severity',
      render: (r) => (
        <TriageSeverityBadge severity={effectiveValue(r.severity, r.recommended.severity).value} />
      ),
    },
    { key: 'assignee', header: 'Assigned to', render: (r) => r.assignee?.name ?? 'Unassigned' },
    {
      key: 'triage',
      header: 'Triage',
      render: (r) => {
        const state = states.get(r.id)
        if (!state) return '—'
        return state.state === 'running' ? (
          <TriageProgress state={state} />
        ) : (
          STATE_LABELS[state.state]
        )
      },
    },
  ]
}
