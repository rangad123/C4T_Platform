import { Icon } from '@/components/ds/core/Icon'
import type { TriageSummaryView } from '@/lib/triage/types'
import styles from './workspace.module.css'

const bugs = (n: number) => (n === 1 ? '1 bug' : `${n} bugs`)

/** The five counts, most urgent first. Each line is one fact a project manager acts on. */
export function insightLines(s: TriageSummaryView) {
  const are = (n: number) => (n === 1 ? 'is' : 'are')
  return [
    {
      key: 'fixNow',
      icon: 'alert-triangle',
      tone: 'error',
      text: `${bugs(s.fixNow)} should be fixed immediately (Critical or P0)`,
    },
    {
      key: 'duplicates',
      icon: 'link-2',
      tone: 'accent',
      text: `${s.duplicates} possible duplicate ${s.duplicates === 1 ? 'bug' : 'bugs'} detected`,
    },
    {
      key: 'invalid',
      icon: 'circle-help',
      tone: 'neutral',
      text: `${bugs(s.invalid)} ${are(s.invalid)} invalid or cannot be reproduced`,
    },
    {
      key: 'deferred',
      icon: 'trending-down',
      tone: 'info',
      text: `${bugs(s.deferred)} can be deferred to the next release (P3)`,
    },
    {
      key: 'awaiting',
      icon: 'clipboard-check',
      tone: 'success',
      text: `${bugs(s.awaiting)} awaiting your approval for final triage`,
    },
  ] as const
}

/** AI triage insights: the counts of what triage found in the project's bugs. */
export function InsightLines({ summary }: { summary: TriageSummaryView }) {
  if (summary.triaged === 0) {
    return <p className={styles.muted}>Nothing has been triaged in this project yet.</p>
  }
  return (
    <ul className={styles.insights}>
      {insightLines(summary).map((l) => (
        <li key={l.key} className={styles.insight}>
          <span className={`${styles.insightIcon} ${styles[l.tone]}`}>
            <Icon name={l.icon} size={16} />
          </span>
          <span>
            <strong>{summary[l.key]}</strong> {l.text.replace(/^\d+ /, '')}
          </span>
        </li>
      ))}
    </ul>
  )
}
