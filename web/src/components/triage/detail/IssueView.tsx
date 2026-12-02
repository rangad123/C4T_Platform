import {
  AssignmentSection,
  CategorizationSection,
  DescriptionSection,
  DuplicateSection,
  PrioritySection,
  RootCauseSection,
  SeveritySection,
} from './IssueSections'
import type { IssueSlots, IssueViewData } from './types'
import styles from './detail.module.css'

/**
 * The issue page body: the seven sections a developer needs to understand the bug, then the two
 * decisions that end triage (Final Triage Approval, Bug Closure).
 */
export function IssueView({ data, slots }: { data: IssueViewData; slots: IssueSlots }) {
  return (
    <div className={styles.column}>
      {slots.notice}
      <DescriptionSection data={data} />
      <CategorizationSection data={data} />
      <DuplicateSection data={data} slots={slots} />
      <SeveritySection data={data} slots={slots} />
      <PrioritySection data={data} slots={slots} />
      <AssignmentSection data={data} slots={slots} />
      <RootCauseSection data={data} />
      {slots.actions}
    </div>
  )
}
