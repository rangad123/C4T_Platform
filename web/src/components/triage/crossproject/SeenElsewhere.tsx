/**
 * "Seen in other projects" (PHASE_4_DESIGN §1.2). Presentational only, so it renders under node:test.
 * Named rows are the same organisation's issues the reader can also open; the anonymised line is platform staff only
 * (the API returns null for everyone else). Hidden when both are empty.
 */
import Link from 'next/link'
import { Panel } from '@/components/admin/Panel'
import { Badge } from '@/components/ds/core/Badge'
import { TriageStatusBadge } from '@/components/triage/TriageBadges'
import { priorityLabel } from '@/lib/triage/labels'
import type { DecisionContext } from '@/lib/triage/decisions'
import type { SeenElsewhere as SeenElsewhereData } from '@/lib/triage/types'
import styles from '@/components/triage/detail/detail.module.css'

const SIGNAL_WORDS: Record<
  SeenElsewhereData['sameOrganisation'][number]['signals'][number],
  string
> = {
  errorSignature: 'same error',
  endpoint: 'same endpoint',
  stackTop: 'same code location',
  component: 'same root-cause component',
}

const ORGS: Record<'3-9' | '10+', string> = { '3-9': '3–9', '10+': '10 or more' }

/** The one anonymised sentence, plain words, no names. */
export function platformSentence(p: NonNullable<SeenElsewhereData['platformWide']>): string {
  const parts = [`This error also appears in ${ORGS[p.organisations]} other organisations.`]
  const o = p.outcomes
  if (o) {
    const bits = [`${o.notABugPercent} % were not a bug`]
    if (o.medianDaysToFix !== null) {
      bits.push(
        `fixes took a median of ${o.medianDaysToFix} ${o.medianDaysToFix === 1 ? 'day' : 'days'}`,
      )
    }
    if (o.commonPriority)
      bits.push(`the most common priority was ${priorityLabel(o.commonPriority).label}`)
    parts.push(`Elsewhere, ${bits.join('; ')}.`)
  }
  return parts.join(' ')
}

/** The issue-page slot: reads `detail.elsewhere`. */
export function SeenElsewhere({ ctx }: { ctx: DecisionContext }) {
  return <SeenElsewhereView elsewhere={ctx.detail.elsewhere} basePath={ctx.basePath} />
}

/** `basePath` is the portal's triage root, `/app/admin/triage` or `/app/customer/triage`. */
export function SeenElsewhereView({
  elsewhere,
  basePath,
}: {
  elsewhere: SeenElsewhereData
  basePath: string
}) {
  const named = elsewhere.sameOrganisation
  const anon = elsewhere.platformWide
  if (named.length === 0 && !anon) return null
  return (
    <Panel title="Seen in other projects">
      <div className={styles.stack}>
        {named.length > 0 ? (
          <ul className={styles.list} aria-label="Issues in other projects of this organisation">
            {named.map((r) => (
              <li key={r.issueId}>
                <span className={styles.row}>
                  <Link href={`${basePath}/${r.issueId}`}>
                    {r.reference} · {r.title}
                  </Link>
                  <TriageStatusBadge status={r.status} />
                </span>
                <span className={styles.muted}>
                  {r.projectTitle} · {r.signals.map((s) => SIGNAL_WORDS[s]).join(', ')}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        {anon ? (
          <div className={styles.stack}>
            <span>
              <Badge tone="neutral" uppercase={false}>
                Anonymised, platform only
              </Badge>
            </span>
            <p className={styles.text}>{platformSentence(anon)}</p>
          </div>
        ) : null}
      </div>
    </Panel>
  )
}
