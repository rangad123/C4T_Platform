import type { IconName } from '@/components/ds/core/icon-registry'
import type { TriageInsights } from '@/lib/triage/types'
import { LIVE_CSV, OPEN_CSV, workspaceHref, type Portal } from './query'

export interface Tile {
  key: keyof TriageInsights['counts']
  label: string
  icon: IconName
  value: number
  href: string
}

/** The eight Overview tiles (PHASE_3_DESIGN §3.1), each one named API count and the list behind it. */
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
    t('total', 'Unique issues', 'list-ordered', backlog({ status: LIVE_CSV })),
    t('newReports', 'New reports', 'bug', `/app/${portal}/bugs?projectId=${projectId}&status=NEW`),
    t('urgent', 'Critical or high priority', 'alert-triangle', backlog({ sort: 'fixOrder' })),
    t('duplicateReports', 'Duplicate reports', 'link-2', backlog({ sort: 'fixOrder' })),
    t('needsReview', 'Awaiting review', 'clock', backlog({ status: OPEN_CSV })),
    t('recurredAfterFix', 'Recurring', 'repeat', backlog({ sort: 'lastReportedAt' })),
    t('fixed', 'Fixed', 'check-check', backlog({ status: 'FIXED,RETESTING,VERIFIED' })),
    t('reopened', 'Reopened', 'refresh-cw', backlog({ status: 'REOPENED' })),
  ]
}
