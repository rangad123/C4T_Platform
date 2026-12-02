import { Badge } from '@/components/ds/core/Badge'
import { priorityLabel, severityLabel, statusLabel } from '@/lib/triage/labels'

export function TriageStatusBadge({ status }: { status: string }) {
  const { label, tone } = statusLabel(status)
  return (
    <Badge tone={tone} uppercase={false}>
      {label}
    </Badge>
  )
}

export function TriagePriorityBadge({ priority }: { priority: string }) {
  const { label, tone } = priorityLabel(priority)
  return (
    <Badge tone={tone} uppercase={false}>
      {label}
    </Badge>
  )
}

export function TriageSeverityBadge({ severity }: { severity: string }) {
  const { label, tone } = severityLabel(severity)
  return (
    <Badge tone={tone} uppercase={false}>
      {label}
    </Badge>
  )
}
