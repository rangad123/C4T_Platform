import type { NoticeCopy } from '@/components/admin/Notice'
import { ApiError } from '@/lib/api/types'

/**
 * A suspended organisation: the API refuses its people a new project, a
 * submission or an invitation (`assertNotSuspended`); everything running goes
 * on. Pages that offer one of those hide it and show this notice instead.
 */
export const SUSPENDED_MESSAGE =
  'Your organisation is suspended, so you cannot create or submit projects or invite people. Running projects continue. Contact your account manager.'

export const SUSPENDED_NOTICE: Record<string, NoticeCopy> = {
  'org-suspended': { tone: 'warning', message: SUSPENDED_MESSAGE },
}

export function isSuspended(organisation: { status: string } | null | undefined): boolean {
  return organisation?.status === 'SUSPENDED'
}

/** Whether the API refused because the organisation is suspended, and not for another 403. */
export function refusedAsSuspended(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 403 &&
    error.message.includes('organisation is suspended')
  )
}
