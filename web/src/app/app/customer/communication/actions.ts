'use server'

import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { actionFetch } from '@/lib/api/action-fetch'
import { requireRole } from '@/lib/auth/session'
import { formTrimmed } from '@/lib/form-data'
import { ApiError } from '@/lib/api/types'
import { failureDetail } from '@/lib/testing/workflow'

const BASE = '/app/customer/communication'

/**
 * A refusal is RETURNED as the sentence to show, not redirected: both forms
 * are `TrackedForm` with `keepInputOnRefusal`, so the message the customer
 * wrote stays in the box. A redirect reloaded the page and the text was gone.
 */
const FAILED = 'That could not be sent. Try again in a moment.'

function refusalFor(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 404) return 'You are not part of that conversation.'
    // Closed after the page was opened. The API says 403 for it, which is not "not yours".
    if (error.status === 403 && error.message.includes('closed')) {
      return 'This conversation has been closed. Start a new one if you need to follow up.'
    }
  }
  return failureDetail(error) ?? FAILED
}

/**
 * Posts a reply into a thread.
 *
 * `thread.post` requires `thread:participant`, so the API refuses a thread the
 * caller is not in — this action does not need to check, and could not check
 * as reliably.
 */
export async function postMessageAction(formData: FormData): Promise<string | undefined> {
  await requireRole(['CUSTOMER'])

  const threadId = formTrimmed(formData, 'threadId')
  const body = formTrimmed(formData, 'body')
  if (!threadId) return FAILED
  if (!body) return 'Write a message before sending.'

  try {
    await actionFetch(`communication/threads/${threadId}/messages`, {
      method: 'POST',
      body: { body },
    })
  } catch (error) {
    return refusalFor(error)
  }

  revalidatePath(BASE)
  redirect(`${BASE}?thread=${threadId}&notice=sent`)
}

/**
 * Starts a conversation about one project.
 *
 * Participants are not chosen by the customer: they come from that project's
 * own contacts, which the API already decides (its managers and the
 * organisation's owners). Letting a client type user ids would be both
 * unusable and a way to probe which ids exist.
 */
export async function startThreadAction(formData: FormData): Promise<string | undefined> {
  await requireRole(['CUSTOMER'])

  const projectId = formTrimmed(formData, 'projectId')
  const subject = formTrimmed(formData, 'subject')
  const message = formTrimmed(formData, 'message')

  if (!projectId) return 'Choose which project this is about.'
  if (!message) return 'Write a message before sending.'

  const participantIds = formData.getAll('participantIds').map(String).filter(Boolean)
  if (participantIds.length === 0) {
    return 'That project has nobody assigned to talk to yet. Try another, or contact support.'
  }

  let thread: { id: string }
  try {
    thread = await actionFetch<{ id: string }>('communication/threads', {
      method: 'POST',
      body: {
        type: 'PROJECT',
        projectId,
        subject: subject || undefined,
        participantIds,
        message,
      },
    })
  } catch (error) {
    return failureDetail(error) ?? FAILED
  }

  revalidatePath(BASE)
  redirect(`${BASE}?thread=${thread.id}&notice=started`)
}
