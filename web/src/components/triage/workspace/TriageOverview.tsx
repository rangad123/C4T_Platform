import Link from 'next/link'
import { KpiCard } from '@/components/admin/KpiCard'
import { formatDate } from '@/lib/admin/format'
import type { TriageInsights } from '@/lib/triage/types'
import { overviewTiles } from './tiles'
import type { Portal } from './query'
import styles from './workspace.module.css'

const DIMENSION: Record<'browser' | 'os' | 'device', string> = {
  browser: 'Browser',
  os: 'OS',
  device: 'Device',
}

/** Overview: eight linked tiles from named API counts, then three short history lists (each hidden when empty). */
export function TriageOverview({
  insights,
  portal,
  projectId,
}: {
  insights: TriageInsights
  portal: Portal
  projectId: string
}) {
  const { areas, environments, recurring, windowDays } = insights.history
  return (
    <section className={styles.section} aria-labelledby="triage-overview">
      <h2 id="triage-overview" className={styles.sectionTitle}>
        Overview
      </h2>
      <div className={styles.tiles}>
        {overviewTiles(insights.counts, portal, projectId).map((t) => (
          <KpiCard key={t.key} icon={t.icon} label={t.label} value={t.value} href={t.href} />
        ))}
      </div>
      {areas.length + environments.length + recurring.length > 0 ? (
        <div className={styles.lists}>
          {areas.length > 0 ? (
            <div className={styles.list}>
              <h3 className={styles.listTitle}>Often affected areas</h3>
              <ul className={styles.listItems}>
                {areas.slice(0, 5).map((a) => (
                  <li key={a.area} className={styles.listItem}>
                    <span>{a.area}</span>
                    <span className={styles.num}>
                      {a.issueCount} {a.issueCount === 1 ? 'issue' : 'issues'}
                      {a.reopenedCount > 0 ? ` · ${a.reopenedCount} reopened` : ''}
                    </span>
                  </li>
                ))}
              </ul>
              <p className={styles.muted}>In the last {windowDays} days</p>
            </div>
          ) : null}
          {environments.length > 0 ? (
            <div className={styles.list}>
              <h3 className={styles.listTitle}>Repeated environments</h3>
              <ul className={styles.listItems}>
                {environments.slice(0, 5).map((e) => (
                  <li key={`${e.dimension}:${e.value}`} className={styles.listItem}>
                    <span>
                      {DIMENSION[e.dimension]}: {e.value}
                    </span>
                    <span className={styles.num}>
                      {e.issueCount} {e.issueCount === 1 ? 'issue' : 'issues'}
                    </span>
                  </li>
                ))}
              </ul>
              <p className={styles.muted}>In the last {windowDays} days</p>
            </div>
          ) : null}
          {recurring.length > 0 ? (
            <div className={styles.list}>
              <h3 className={styles.listTitle}>Came back</h3>
              <ul className={styles.listItems}>
                {recurring.slice(0, 5).map((r) => (
                  <li key={r.issueId} className={styles.listItem}>
                    <Link className={styles.link} href={`/app/${portal}/triage/${r.issueId}`}>
                      {r.reference}
                    </Link>
                    <span className={styles.num}>
                      {r.count} {r.count === 1 ? 'time' : 'times'} · last {formatDate(r.lastAt)}
                    </span>
                  </li>
                ))}
              </ul>
              <p className={styles.muted}>In the last {windowDays} days</p>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
