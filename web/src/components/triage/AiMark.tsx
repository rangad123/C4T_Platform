import { Icon } from '@/components/ds/core/Icon'
import type { TriageReviewState } from '@/lib/triage/types'
import styles from './triage.module.css'

export interface AiMarkProps {
  /** PROPOSED: not yet confirmed; ACCEPTED: accepted by `actorName`; REJECTED: history only. */
  state: TriageReviewState
  /** Who accepted it (from the matching ACCEPT decision). */
  actorName?: string | null
  model?: string | null
  promptVersion?: string | null
}

const STATE_TEXT: Record<TriageReviewState, string> = {
  PROPOSED: 'not yet confirmed',
  ACCEPTED: 'accepted',
  REJECTED: 'rejected',
  SUPERSEDED: 'replaced by a newer suggestion',
}

/**
 * Marks AI-made content. Use it on every item whose source/method is AI or whose
 * plan/factor source is 'ai'; never on a person's value.
 */
export function AiMark({ state, actorName, model, promptVersion }: AiMarkProps) {
  const title = [model && `Model: ${model}`, promptVersion && `Prompt: ${promptVersion}`]
    .filter(Boolean)
    .join(' · ')
  const stateText =
    state === 'ACCEPTED' && actorName ? `accepted by ${actorName}` : STATE_TEXT[state]
  return (
    <span className={styles.aiMark} title={title || undefined} data-ai-mark={state}>
      <span className={styles.aiBadge}>
        <Icon name="sparkles" size={16} />
        AI suggestion
      </span>
      <span className={styles.aiState}>{stateText}</span>
    </span>
  )
}
