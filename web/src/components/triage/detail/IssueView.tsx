import {
  AssignmentSection,
  ChangesSection,
  DescriptionSection,
  DuplicateSection,
  RootCauseSection,
  TriageResultSection,
} from './IssueSections'
import type { IssueSlots, IssueViewData } from './types'
import styles from './detail.module.css'

/**
 * The issue page body: the sections a developer needs to understand the bug, then the two decisions
 * that end triage (Final Triage Approval, Bug Closure).
 */
export function IssueView({ data, slots }: { data: IssueViewData; slots: IssueSlots }) {
  return (
    <div className={styles.column}>
      {slots.notice}
      <ChangesSection data={data} />
      <DescriptionSection data={data} />
      <TriageResultSection data={data} slots={slots} />
      <DuplicateSection data={data} slots={slots} />
      <AssignmentSection data={data} slots={slots} />
      <RootCauseSection data={data} />
      {slots.actions}
    </div>
  )
}
