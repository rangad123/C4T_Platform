import { Badge } from '@/components/ds/core/Badge'
import { priorityLabel, severityLabel, statusLabel } from '@/lib/triage/labels'
import styles from './triage.module.css'

/** The muted "suggested" marker: the value is the engine's, not yet decided by a person. */
function WithMarker({ suggested, children }: { suggested?: boolean; children: React.ReactNode }) {
  if (!suggested) return <>{children}</>
  return (
    <span className={styles.valueWithMarker}>
      {children}
      <span className={styles.suggested}>suggested</span>
    </span>
  )
}

export function TriageStatusBadge({ status }: { status: string }) {
  const { label, tone } = statusLabel(status)
  return (
    <Badge tone={tone} uppercase={false}>
      {label}
    </Badge>
  )
}

export function TriagePriorityBadge({
  priority,
  suggested,
}: {
  priority: string
  suggested?: boolean
}) {
  const { label, tone } = priorityLabel(priority)
  return (
    <WithMarker suggested={suggested}>
      <Badge tone={tone} uppercase={false}>
        {label}
      </Badge>
    </WithMarker>
  )
}

export function TriageSeverityBadge({
  severity,
  suggested,
}: {
  severity: string
  suggested?: boolean
}) {
  const { label, tone } = severityLabel(severity)
  return (
    <WithMarker suggested={suggested}>
      <Badge tone={tone} uppercase={false}>
        {label}
      </Badge>
    </WithMarker>
  )
}
