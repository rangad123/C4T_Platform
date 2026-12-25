/**
 * What the assignment workspace says when the API refuses an invitation.
 *
 * 400 and 409 carry the API's own sentence: 409 is either the project not
 * taking testers or a cap ("already at its limit of 5 testers"), and saying
 * "check its status" for a full project sent the reader to the wrong place.
 */
export function assignRefusalMessage(status: number, apiMessage: string): string {
  if ((status === 400 || status === 409) && apiMessage) return apiMessage
  if (status === 409) return 'This project is not accepting testers right now — check its status.'
  if (status === 403) return 'You do not have permission to assign testers on this project.'
  if (status === 404) return 'That project or build no longer exists. Reload and try again.'
  return 'The invitations could not be sent. Try again in a moment.'
}
