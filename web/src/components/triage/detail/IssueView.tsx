import {
  CauseSection,
  DecisionsSection,
  HistorySection,
  ImpactSection,
  IssueFacts,
  MatchesSection,
  PlanSection,
  PrioritySection,
  ReportsSection,
  ReproduceSection,
  RunsSection,
  SummarySection,
} from './IssueSections'
import type { IssueSlots, IssueViewData } from './types'
import styles from './detail.module.css'

/** The issue page body: sections in §4 order, decision slots where §7.3 puts them. */
export function IssueView({ data, slots }: { data: IssueViewData; slots: IssueSlots }) {
  return (
    <div className={styles.column}>
      {slots.notice}
      <div className={styles.layout}>
        <div className={styles.column}>
          <SummarySection data={data} slots={slots} />
          <PrioritySection data={data} slots={slots} />
          <ReproduceSection data={data} />
          <ReportsSection data={data} slots={slots} />
          <MatchesSection data={data} slots={slots} />
          {slots.elsewhere}
          <CauseSection data={data} slots={slots} />
          <ImpactSection data={data} slots={slots} />
          <HistorySection data={data} />
          {slots.regression}
          <PlanSection data={data} slots={slots} />
          <DecisionsSection data={data} />
          <RunsSection data={data} />
        </div>
        <div className={styles.column}>
          <IssueFacts data={data} />
          {slots.status}
          {slots.assign}
          {slots.edit}
          {slots.jira}
        </div>
      </div>
    </div>
  )
}
