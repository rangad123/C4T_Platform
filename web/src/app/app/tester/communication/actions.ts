'use server'

import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { actionFetch } from '@/lib/api/action-fetch'
import { requireRole } from '@/lib/auth/session'
import { formTrimmed } from '@/lib/form-data'
import { ApiError } from '@/lib/api/types'
import { failureDetail } from '@/lib/testing/workflow'

const BASE = '/app/tester/communication'

/**
 * Server Actions for the tester's side of a conversation.
 *
 * Deliberately the same shape as the customer's
 * (`app/customer/communication/actions.ts`) against the same endpoints: a
 * thread has two ends, and giving each end its own semantics is how they
 * drift. `thread.read`/`thread.post` grant to `thread:participant`, which is
 * role-agnostic, so the API needs nothing new to let a tester take part.
 */

/**
 * The sentence a refused message shows.
 *
 * Both forms RETURN it (`TrackedForm` with `keepInputOnRefusal`), so the
 * message the tester wrote stays in the box. They used to redirect, which
 * emptied it, and every 403 read "You are not part of that conversation",
 * including "This conversation is closed" on a thread the team closed while
 * the reply was being written, and a refused new conversation, which has no
 * conversation to be part of. A 4xx now shows the API's own sentence.
 */
function refusal(error: unknown): string {
  if (error instanceof ApiError && error.status === 404) {
    return 'That conversation is no longer there.'
  }
  return failureDetail(error) ?? 'That could not be sent. Try again in a moment.'
}

const EMPTY = 'Write a message before sending.'

/** Posts a reply into a thread the tester is part of. */
export async function postMessageAction(formData: FormData): Promise<string | undefined> {
  await requireRole(['TESTER'])

  const threadId = formTrimmed(formData, 'threadId')
  const body = formTrimmed(formData, 'body')
  if (!threadId) return undefined
  if (!body) return EMPTY

  try {
    await actionFetch(`communication/threads/${threadId}/messages`, {
      method: 'POST',
      body: { body },
    })
  } catch (error) {
    return refusal(error)
  }

  revalidatePath(BASE)
  redirect(`${BASE}?thread=${threadId}&notice=sent`)
}

/**
 * Starts a conversation about a project the tester is working on.
 *
 * Participants come from the project's own contacts, exactly as on the
 * customer side — a tester can no more be trusted to type user ids than a
 * customer can, and for the same reason: it would be both unusable and a way
 * to probe which ids exist.
 */
export async function startThreadAction(formData: FormData): Promise<string | undefined> {
  await requireRole(['TESTER'])

  const projectId = formTrimmed(formData, 'projectId')
  const subject = formTrimmed(formData, 'subject')
  const message = formTrimmed(formData, 'message')

  if (!projectId) return 'Choose which project this is about.'
  if (!message) return EMPTY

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
    return refusal(error)
  }

  revalidatePath(BASE)
  redirect(`${BASE}?thread=${thread.id}&notice=started`)
}
