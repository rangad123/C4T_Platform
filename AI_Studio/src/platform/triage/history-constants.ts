/** History thresholds (from Crowd4Test's triage history/constants.ts). The single place they are set; there is no setting. */

/** Items per list in the AI history block. */
export const CONTEXT_MAX = 10;
/** Text cap for notes and root causes in the AI history block. */
export const CONTEXT_TEXT_MAX = 500;
/**
 * One reopen writes several rows (a decision, a status change), seconds apart. Reopen rows of one bug this close together count as one
 * event.
 */
export const SAME_EVENT_MS = 5 * 60_000;
