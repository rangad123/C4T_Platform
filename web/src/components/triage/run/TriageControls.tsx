/** Triage all, and the progress it leads to. Server Components. */
import { ConfirmSubmit } from '@/components/admin/ConfirmSubmit'
import { Button } from '@/components/ds/core/Button'
import { Select } from '@/components/ds/forms/Select'
import { runTriage } from '@/lib/triage/run-actions'
import {
  STATE_LABELS,
  allReports,
  freshTriageQuestion,
  toTriage,
  triageAllQuestion,
} from '@/lib/triage/run'
import type { BugTriageState, TriageAiKey, TriageAiKeys, TriageStateView } from '@/lib/triage/types'
import styles from './run.module.css'

/** "Name · model", and a warning when the key's last test failed. */
const keyLabel = (k: TriageAiKey) =>
  `${k.label} · ${k.model}${k.status === 'failed' ? ' (last test failed)' : ''}`

export function TriageAllButton({
  projectId,
  back,
  summary,
  aiKeys,
}: {
  projectId: string
  back: string
  summary: TriageStateView['summary']
  aiKeys: TriageAiKeys | null
}) {
  const count = toTriage(summary)
  if (allReports(summary) === 0) return null
  const keys = aiKeys?.ok ? aiKeys : null
  const picker = Boolean(keys && keys.keys.length > 0)
  return (
    <form action={runTriage} className={styles.runForm}>
      <input type="hidden" name="projectId" value={projectId} />
      <input type="hidden" name="back" value={back} />
      {keys && keys.keys.length > 0 ? (
        <label className={styles.keyPick}>
          <span className={styles.muted}>AI key for triage</span>
          <Select
            name="keyId"
            defaultValue={keys.chosenId ?? ''}
            required={!keys.keys.some((k) => k.id === keys.chosenId)}
            placeholder="Choose a key"
            options={keys.keys.map((k) => ({ value: k.id, label: keyLabel(k) }))}
          />
          <span className={styles.muted}>
            Choosing a key here also makes it your key in AI Studio, and any triage still running
            uses it.
          </span>
        </label>
      ) : aiKeys && !aiKeys.ok ? (
        <p className={styles.muted}>{aiKeys.message}</p>
      ) : aiKeys ? (
        <p className={styles.muted}>
          You have no AI key yet. Add one in AI Studio, Settings, AI keys.
        </p>
      ) : null}
      <div className={styles.runButtons}>
        <ConfirmSubmit
          iconLeft="refresh-cw"
          size="sm"
          name="fresh"
          value="1"
          question={freshTriageQuestion(summary, picker)}
          confirmLabel="Yes, triage again"
          pendingLabel="Starting…"
        >
          Fresh triage
        </ConfirmSubmit>
        {count > 0 ? (
          <ConfirmSubmit
            iconLeft="list-ordered"
            size="sm"
            question={triageAllQuestion(summary, picker)}
            confirmLabel="Yes, triage"
            pendingLabel="Starting…"
          >
            {`Triage all (${count})`}
          </ConfirmSubmit>
        ) : null}
      </div>
    </form>
  )
}

/** The steps this report has finished, of 3, and the one it is on; a report still waiting has finished none. */
export function TriageProgress({ state }: { state: BugTriageState }) {
  const waiting = state.stepLabel === 'Waiting'
  const step = state.step ?? 1
  const label = waiting ? 'Waiting in line' : `Step ${step} of 3: ${state.stepLabel ?? 'Waiting'}`
  return (
    <span className={styles.progress} data-state="running">
      <progress className={styles.bar} max={3} value={waiting ? 0 : step - 1} aria-label={label} />
      <span className={styles.muted}>{label}</span>
    </span>
  )
}

/** The whole Triage all: how many of its reports have finished. Nothing when nothing runs. */
export function TriageBatchProgress({ progress }: { progress: TriageStateView['progress'] }) {
  if (!progress) return null
  const label = `${progress.done} of ${progress.total} reports triaged`
  return (
    <span className={styles.progress} data-state="running">
      <progress
        className={styles.bar}
        max={progress.total}
        value={progress.done}
        aria-label={label}
      />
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
