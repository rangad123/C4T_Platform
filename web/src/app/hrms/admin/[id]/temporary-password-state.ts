/**
 * What the temporary-password form is showing. A separate file because the
 * Server Action module may only export functions, and both that action and the
 * client form need the same shape.
 */
export type TemporaryPasswordState =
  { status: 'idle' } | { status: 'done'; password: string } | { status: 'error'; message: string }

/**
 * What a typed temporary password must have: the same rule as every new
 * password (`api/src/lib/password-policy.ts`). This said only "at least 12
 * characters", so HR typed a long lowercase one and was refused with the same
 * sentence it had just followed.
 */
export const TEMPORARY_PASSWORD_RULE =
  'A password needs at least 12 characters, with an uppercase and a lowercase letter, a number and a symbol.'
