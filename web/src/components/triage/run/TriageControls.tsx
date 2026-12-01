/** Triage all, and the progress it leads to. Server Components. */
import { ConfirmSubmit } from '@/components/admin/ConfirmSubmit'
import { Button } from '@/components/ds/core/Button'
import { runTriage } from '@/lib/triage/run-actions'
import { STATE_LABELS, toTriage, triageAllQuestion } from '@/lib/triage/run'
import type { BugTriageState, TriageStateView } from '@/lib/triage/types'
import styles from './run.module.css'

export function TriageAllButton({
  projectId,
  back,
  summary,
}: {
  projectId: string
  back: string
  summary: TriageStateView['summary']
}) {
  const count = toTriage(summary)
  if (count === 0) return null
  return (
    <form action={runTriage}>
      <input type="hidden" name="projectId" value={projectId} />
      <input type="hidden" name="back" value={back} />
      <ConfirmSubmit
        iconLeft="list-ordered"
        size="sm"
        question={triageAllQuestion(summary)}
        confirmLabel="Yes, triage"
        pendingLabel="Starting…"
      >
        {`Triage all (${count})`}
      </ConfirmSubmit>
    </form>
  )
}

/** Step n of 3, with the words for it. */
export function TriageProgress({ state }: { state: BugTriageState }) {
  const step = state.step ?? 1
  const label = `Step ${step} of 3: ${state.stepLabel ?? 'Waiting'}`
  return (
    <span className={styles.progress} data-state="running">
      <progress className={styles.bar} max={3} value={step} aria-label={label} />
      <span className={styles.muted}>{label}</span>
    </span>
  )
}

/** One report's state, and a link to its issue once triaged. */
export function BugTriageStatus({
  state,
  issueHref,
}: {
  state: BugTriageState
  issueHref: string | null
}) {
  if (state.state === 'running') return <TriageProgress state={state} />
  if (state.state === 'done' && issueHref) {
    return (
      <Button href={issueHref} variant="ghost" size="sm" iconLeft="check-check">
        Triaged
      </Button>
    )
  }
  return (
    <span className={styles.muted} title={state.message ?? undefined}>
      {STATE_LABELS[state.state]}
    </span>
  )
}
