import type { IconName } from '@/components/ds/core/icon-registry'
import { plural } from '@/lib/triage/format'
import type { TriageInsights } from '@/lib/triage/types'
import { OPEN_CSV, workspaceHref, type Portal } from './query'

export interface Tile {
  key: keyof TriageInsights['counts']
  label: string
  icon: IconName
  value: number
  href: string
}

/** The five Overview tiles, each one named API count and the list behind it; the decision queue first. */
export function overviewTiles(
  counts: TriageInsights['counts'],
  portal: Portal,
  projectId: string,
): Tile[] {
  const backlog = (params: Record<string, string>) =>
    workspaceHref(portal, { projectId, ...params })
  const t = (key: Tile['key'], label: string, icon: IconName, href: string): Tile => ({
    key,
    label,
    icon,
    value: counts[key],
    href,
  })
  return [
    t('needsReview', 'Needs a decision', 'clock', backlog({ status: OPEN_CSV })),
    t('urgent', 'Critical or high', 'alert-triangle', backlog({ priority: 'P0,P1' })),
    t('reopened', 'Reopened', 'refresh-cw', backlog({ status: 'REOPENED' })),
    t(
      'fixed',
      'Fixed or retesting',
      'check-check',
      backlog({ status: 'FIXED,RETESTING,VERIFIED' }),
    ),
    t('newReports', 'New reports', 'bug', `/app/${portal}/bugs?projectId=${projectId}&status=NEW`),
  ]
}

/** "11 issues · 55 reports · 44 duplicates grouped" (the last part only when there are any). */
export function countsLine(counts: TriageInsights['counts']): string {
  return [
    plural(counts.total, 'issue'),
    plural(counts.total + counts.duplicateReports, 'report'),
    ...(counts.duplicateReports > 0
      ? [plural(counts.duplicateReports, 'duplicate grouped', 'duplicates grouped')]
      : []),
  ].join(' · ')
}
