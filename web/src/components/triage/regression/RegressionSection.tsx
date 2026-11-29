/**
 * "Fix verification" on the issue page (PHASE_4_DESIGN §3.2). Presentational:
 * every line comes from `detail.regression` (rebuilt by the API from decisions,
 * the bugs' status history and test reports) and `detail.history`.
 */
import { Panel } from '@/components/admin/Panel'
import { formatDate } from '@/lib/admin/format'
import { plural } from '@/lib/triage/format'
import type { DecisionContext } from '@/lib/triage/decisions'
import type { IssueDetail } from '@/lib/triage/types'
import { peopleIndex } from '../detail/text'
import styles from '../detail/detail.module.css'

type Round = IssueDetail['regression']['rounds'][number]

const OUTCOME: Record<Round['outcome'], string> = {
  VERIFIED: 'Verified',
  REOPENED: 'Reopened',
  PENDING: 'Waiting for the retest',
  SUPERSEDED: 'Sent again later',
}

const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`)

function caseTitles(detail: IssueDetail): Map<string, string> {
  const m = new Map(detail.impact.testCases.map((t) => [t.id, t.title]))
  for (const c of detail.regression.repeatCatchers) m.set(c.testCaseId, c.title)
  return m
}

/** One sentence per round, newest first. */
export function roundSentence(round: Round, detail: IssueDetail): string {
  const people = peopleIndex(detail)
  const titles = caseTitles(detail)
  const by = round.sentById ? people.get(round.sentById) : undefined
  const parts = [`Sent for retesting ${formatDate(round.sentAt)}${by ? ` by ${by}` : ''}`]
  const verified = round.reports.filter((r) => r.outcome === 'VERIFIED').length
  if (round.reports.length)
    parts.push(`${verified} of ${plural(round.reports.length, 'report')} verified`)
  const failed = new Map<string, number>()
  for (const x of round.executions)
    if (x.result === 'FAIL') failed.set(x.testCaseId, (failed.get(x.testCaseId) ?? 0) + 1)
  for (const [id, n] of failed)
    parts.push(`test case "${titles.get(id) ?? 'a related test case'}" failed ${times(n)}`)
  if (failed.size === 0 && round.failedExecutions > 0)
    parts.push(`${plural(round.failedExecutions, 'test run')} failed`)
  parts.push(OUTCOME[round.outcome])
  return parts.join(' · ')
}

export function RegressionSection({ ctx }: { ctx: DecisionContext }) {
  const { detail } = ctx
  const portalBase = ctx.basePath.replace(/\/triage$/, '')
  const reg = detail.regression
  const titles = caseTitles(detail)
  const refs = new Map(detail.reports.map((r) => [r.bugId, r.reference]))
  const returns = detail.history.returnedAfterFix
  const latest = reg.rounds[0]
  const unassigned = latest?.unassignedCaseIds ?? []
  if (
    !reg.rounds.length &&
    !reg.suspectedRegressions.length &&
    !reg.repeatCatchers.length &&
    !returns.length
  )
    return null
  const testing = `${portalBase}/projects/${detail.issue.projectId}?section=testing`
  return (
    <Panel title="Fix verification">
      <div className={styles.stack}>
        {reg.rounds.length ? (
          <ul className={styles.list}>
            {reg.rounds.map((r) => (
              <li key={r.round}>{roundSentence(r, detail)}</li>
            ))}
          </ul>
        ) : null}
        {unassigned.length ? (
          <ul className={styles.list}>
            {unassigned.map((id) => (
              <li key={id}>
                No tester is assigned to {titles.get(id) ?? 'a related test case'}.{' '}
                <a className={styles.link} href={testing}>
                  Open testing
                </a>
              </li>
            ))}
          </ul>
        ) : null}
        {reg.suspectedRegressions.length ? (
          <>
            <h3 className={styles.subheading}>Suspected regression</h3>
            <ul className={styles.list}>
              {reg.suspectedRegressions.map((s) => (
                <li key={s.testReportId}>
                  Test case &quot;{titles.get(s.testCaseId) ?? 'a related test case'}&quot; failed
                  on {formatDate(s.at)}, after the fix was verified.
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {reg.repeatCatchers.map((c) => (
          <p key={c.testCaseId}>
            Catches this issue repeatedly: {c.title} ({times(c.catches)})
          </p>
        ))}
        {returns.map((r, i) => {
          const on = refs.get(r.bugId)
          const when =
            r.daysToReturn === null
              ? 'after the fix'
              : r.daysToReturn === 0
                ? 'the same day as the fix'
                : `${r.daysToReturn} ${r.daysToReturn === 1 ? 'day' : 'days'} after the fix`
          return (
            <p key={`${r.bugId}-${i}`}>
              Came back {when}
              {on ? ` (${on})` : ''}.
            </p>
          )
        })}
      </div>
    </Panel>
  )
}
