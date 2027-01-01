import 'server-only'
import { ApiError } from '@/lib/api/types'
import { hrActionFetch } from './hr-action-fetch'

/**
 * A DELETE through `hrActionFetch`. A 404 means the row is already gone (a
 * second press of Remove, or another tab removed it), which is what the press
 * asked for, so it ends the same way as a delete that went through. It used to
 * escape as an unhandled error and show the crash screen.
 */
export async function hrActionDelete(path: string): Promise<void> {
  try {
    await hrActionFetch(path, { method: 'DELETE' })
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return
    throw error
  }
}
