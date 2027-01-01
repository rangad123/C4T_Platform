import { serverFetchOrNull } from '@/lib/api/server'

/** Shown beside the buttons on an administrator's own request. */
export const OWN_LEAVE_NOTE =
  'You can approve or cancel your own leave because there is no other active HR administrator. The audit log records that you did it yourself.'

/** The API decides again when it is approved or cancelled; this only decides whether the buttons show. */
export async function mayApproveOwnLeave(): Promise<boolean> {
  const own = await serverFetchOrNull<{ allowed: boolean }>('hrms/leaves/own-approval')
  return own?.allowed === true
}
