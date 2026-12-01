/** The Triage buttons and the progress they lead to. Server Components. */
import { ConfirmSubmit } from '@/components/admin/ConfirmSubmit'
import { Button } from '@/components/ds/core/Button'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { runTriage } from '@/lib/triage/run-actions'
import { STATE_LABELS } from '@/lib/triage/run'
import type { BugTriageState } from '@/lib/triage/types'
import styles from './run.module.css'

function Fields({ projectId, back, bugId }: { projectId: string; back: string; bugId?: string }) {
  return (
    <>
      <input type="hidden" name="projectId" value={projectId} />
      <input type="hidden" name="back" value={back} />
      {bugId ? <input type="hidden" name="bugId" value={bugId} /> : null}
    </>
  )
}

export function TriageAllButton({
  projectId,
  back,
  count,
}: {
  projectId: string
  back: string
  count: number
}) {
  if (count === 0) return null
  return (
    <form action={runTriage}>
      <Fields projectId={projectId} back={back} />
      <ConfirmSubmit
        iconLeft="list-ordered"
        size="sm"
        question={`Triage ${count} ${count === 1 ? 'report' : 'reports'} using your AI key?`}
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

/**
 * One report: its state and, for the platform side (`canRun`), the button that
 * state allows. `issueHref` links a triaged report to its issue.
 */
export function BugTriageControl({
  state,
  projectId,
  back,
  canRun,
  issueHref,
}: {
  state: BugTriageState
  projectId: string
  back: string
  canRun: boolean
  issueHref: string | null
}) {
  if (state.state === 'running') return <TriageProgress state={state} />
  const again = state.state !== 'none'
  return (
    <span className={styles.control} data-state={state.state}>
      {state.state === 'done' && issueHref ? (
        <Button href={issueHref} variant="ghost" size="sm" iconLeft="check-check">
          Triaged
        </Button>
      ) : again ? (
        <span className={styles.muted} title={state.message ?? undefined}>
          {STATE_LABELS[state.state]}
        </span>
      ) : null}
      {canRun && state.state !== 'done' ? (
        <form action={runTriage}>
          <Fields projectId={projectId} back={back} bugId={state.bugId} />
          <SubmitButton size="sm" variant="secondary" pendingLabel="Starting…">
            {again ? 'Triage again' : 'Triage'}
          </SubmitButton>
        </form>
      ) : null}
      {!canRun && state.state === 'none' ? (
        <span className={styles.muted}>{STATE_LABELS.none}</span>
      ) : null}
    </span>
  )
}
