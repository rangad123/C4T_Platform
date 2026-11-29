import { Panel } from '@/components/admin/Panel'
import { KpiCard } from '@/components/admin/KpiCard'
import { Button } from '@/components/ds/core/Button'
import type { SessionUser } from '@/lib/api/types'
import type { TriageInsights } from '@/lib/triage/types'
import { countsLine, overviewTiles } from './tiles'
import { workspaceHref, type Portal } from './query'
import type { Loaded } from './load'
import styles from './workspace.module.css'

/** The project page tab that holds the project's Bug triage. */
export const TRIAGE_TAB = { value: 'triage', label: 'Bug triage', icon: 'list-ordered' } as const

/**
 * Who gets the tab. Mirrors the API's `triageScope`: admins; sub-admins with
 * bug.read or who manage this project; customers (the page is already their
 * organisation's). Testers and users never.
 */
export function seesProjectTriage(
  user: Pick<SessionUser, 'id' | 'role' | 'permissions'>,
  managerIds: readonly string[],
): boolean {
  if (user.role === 'CUSTOMER' || user.role === 'ADMIN') return true
  if (user.role !== 'SUB_ADMIN') return false
  return user.permissions.includes('bug.read') || managerIds.includes(user.id)
}

/** The tab body: the counts and a link to the project's full triage. */
export function ProjectTriagePanel({
  insights,
  portal,
  projectId,
}: {
  insights: Loaded<TriageInsights>
  portal: Portal
  projectId: string
}) {
  return (
    <Panel
      title="Bug triage"
      description={
        'ok' in insights
          ? countsLine(insights.ok.counts)
          : insights.error === 'denied'
            ? 'You cannot see triage for this project.'
            : "Couldn't load the counts. Refresh in a moment."
      }
      actions={
        <Button href={workspaceHref(portal, { projectId })} variant="primary" size="sm">
          Open bug triage
        </Button>
      }
    >
      {'ok' in insights ? (
        <div className={styles.tiles}>
          {overviewTiles(insights.ok.counts, portal, projectId).map((t) => (
            <KpiCard key={t.key} icon={t.icon} label={t.label} value={t.value} href={t.href} />
          ))}
        </div>
      ) : null}
    </Panel>
  )
}
