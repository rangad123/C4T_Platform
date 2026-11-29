import {
  TriagePriorityBadge,
  TriageSeverityBadge,
  TriageStatusBadge,
} from '@/components/triage/TriageBadges'
import { effectiveValue } from '@/lib/triage/labels'
import type { IssueDetail } from '@/lib/triage/types'

/** Header badges: status, then effective severity and priority ("suggested" until a person decides). */
export function TriagePrioritySeverity({ detail }: { detail: IssueDetail }) {
  const { issue, assessment } = detail
  const severity = effectiveValue(issue.severity, assessment.recommended.severity)
  const priority = effectiveValue(issue.priority, assessment.recommended.priority)
  return (
    <>
      <TriageStatusBadge status={issue.status} />
      <TriageSeverityBadge severity={severity.value} suggested={severity.suggested} />
      <TriagePriorityBadge priority={priority.value} suggested={priority.suggested} />
    </>
  )
}
