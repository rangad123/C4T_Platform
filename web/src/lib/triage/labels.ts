import type {
  BugSeverity,
  BugType,
  TriageIssueStatus,
  TriageMatchKind,
  TriagePriority,
} from './types'

/** Badge tones (same names as `Badge`'s `tone` prop). */
export type TriageTone = 'neutral' | 'brand' | 'accent' | 'success' | 'warning' | 'error' | 'info'

interface Labelled {
  label: string
  tone: TriageTone
}

/** Every triage issue status, in words a project manager reads. */
export const STATUS_LABELS: Record<TriageIssueStatus, Labelled> = {
  NEW: { label: 'New', tone: 'info' },
  NEEDS_INFO: { label: 'Needs information', tone: 'warning' },
  CONFIRMED: { label: 'Approved', tone: 'success' },
  IN_PROGRESS: { label: 'In progress', tone: 'accent' },
  FIXED: { label: 'Fixed', tone: 'success' },
  RETESTING: { label: 'Retesting', tone: 'accent' },
  VERIFIED: { label: 'Verified', tone: 'success' },
  REOPENED: { label: 'Reopened', tone: 'warning' },
  NOT_A_BUG: { label: 'Not a bug', tone: 'neutral' },
  MERGED: { label: 'Merged', tone: 'neutral' },
}

export const PRIORITY_LABELS: Record<TriagePriority, Labelled> = {
  P0: { label: 'P0 critical', tone: 'error' },
  P1: { label: 'P1 high', tone: 'warning' },
  P2: { label: 'P2 medium', tone: 'info' },
  P3: { label: 'P3 low', tone: 'neutral' },
}

export const SEVERITY_LABELS: Record<BugSeverity, Labelled> = {
  CRITICAL: { label: 'Critical', tone: 'error' },
  HIGH: { label: 'High', tone: 'warning' },
  MEDIUM: { label: 'Medium', tone: 'info' },
  LOW: { label: 'Low', tone: 'neutral' },
}

export const CATEGORY_LABELS: Record<BugType, string> = {
  CRASH: 'Crash',
  APP_FREEZE: 'App freeze',
  FUNCTIONAL: 'Functional',
  UI: 'UI',
  UX: 'UX',
  SECURITY: 'Security',
  PERFORMANCE: 'Performance',
}

export function categoryLabel(category: string | null | undefined): string {
  return category ? (CATEGORY_LABELS[category as BugType] ?? category) : 'Not set'
}

export const MATCH_KIND_LABELS: Record<TriageMatchKind, string> = {
  EXACT_DUPLICATE: 'Exact duplicate',
  LIKELY_DUPLICATE: 'Likely duplicate',
  RELATED: 'Related',
  INDEPENDENT: 'Different issue',
}

/** Unknown values (an API enum the web does not know yet) render plainly instead of crashing. */
export function statusLabel(status: string): Labelled {
  return STATUS_LABELS[status as TriageIssueStatus] ?? { label: status, tone: 'neutral' }
}
export function priorityLabel(priority: string): Labelled {
  return PRIORITY_LABELS[priority as TriagePriority] ?? { label: priority, tone: 'neutral' }
}
export function severityLabel(severity: string): Labelled {
  return SEVERITY_LABELS[severity as BugSeverity] ?? { label: severity, tone: 'neutral' }
}

/** The value to show: the person's when set, else the engine's recommendation. */
export function effectiveValue<T extends string>(human: T | null | undefined, recommended: T): T {
  return human ?? recommended
}
