/** History thresholds (from Crowd4Test's triage history/constants.ts). The single place they are set; there is no setting. */

/** Areas and environments count bugs last reported within this many days. */
export const WINDOW_DAYS = 90;
/** An area is "frequently affected" from this many distinct bugs. */
export const HOT_AREA_MIN = 2;
/** A browser / OS / device is a repeated failure from this many distinct bugs. */
export const REPEAT_ENV_MIN = 3;
/** Similar historical root causes shown per bug. */
export const SIMILAR_MAX = 5;
/** Items per list in the AI history block, and prior decisions shown per bug. */
export const CONTEXT_MAX = 10;
/** Text cap for notes and root causes in the AI history block. */
export const CONTEXT_TEXT_MAX = 500;
/**
 * One reopen writes several rows (a decision, a status change), seconds apart. Reopen rows of one bug this close together count as one
 * event.
 */
export const SAME_EVENT_MS = 5 * 60_000;
