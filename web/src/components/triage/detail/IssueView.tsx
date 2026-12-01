import {
  ActivitySection,
  CauseSection,
  HistorySection,
  ImpactSection,
  MatchesSection,
  PlanSection,
  TriageDoneSection,
  ReportsSection,
  ReproduceSection,
  SummarySection,
} from './IssueSections'
import type { IssueSlots, IssueViewData } from './types'
import styles from './detail.module.css'

/** While a fix is out for retest, its verification is the live state, so it moves up. */
const RETEST_LIVE = ['FIXED', 'RETESTING', 'REOPENED']

/**
 * The issue page body (KEEP-CUT 2a): the result line and the next-action bar,
 * then the AI's summary, recommendation and plan, then the evidence. The aside
 * (assign, Jira) sits beside them on desktop and after the plan on a phone.
 */
export function IssueView({ data, slots }: { data: IssueViewData; slots: IssueSlots }) {
  const live = RETEST_LIVE.includes(data.detail.issue.status)
  return (
    <div className={styles.column}>
      {slots.notice}
      {slots.status}
      <div className={styles.layout}>
        <div className={`${styles.column} ${styles.top}`}>
          <TriageDoneSection data={data} slots={slots} />
          <SummarySection data={data} slots={slots} />
          <CauseSection data={data} slots={slots} />
          <PlanSection data={data} slots={slots} />
          {live ? slots.regression : null}
        </div>
        <div className={`${styles.column} ${styles.aside}`}>
          {slots.assign}
          {slots.jira}
        </div>
        <div className={`${styles.column} ${styles.rest}`}>
          <ReproduceSection data={data} />
          {data.detail.reports.length > 1 ? <ReportsSection data={data} slots={slots} /> : null}
          <MatchesSection data={data} slots={slots} />
          <ImpactSection data={data} slots={slots} />
          {slots.elsewhere}
          <HistorySection data={data} />
          {live ? null : slots.regression}
          <ActivitySection data={data} />
        </div>
      </div>
    </div>
  )
}
