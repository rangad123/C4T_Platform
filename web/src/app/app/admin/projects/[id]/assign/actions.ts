'use server'

import { revalidatePath } from 'next/cache'
import { actionFetch } from '@/lib/api/action-fetch'
import { ApiError } from '@/lib/api/types'
import { requirePermission } from '@/lib/auth/session'
import { assignRefusalMessage } from '@/lib/projects/assign-refusal'

/**
 * Invite the selected testers onto the build.
 *
 * Returns its result rather than redirecting, which is the opposite of every
 * other mutation in this portal and deliberate: the workspace has to report
 * how many were invited AND how many the API skipped, and a redirect can only
 * carry one notice code. The caller shows the outcome in place and offers the
 * roster as a link.
 *
 * `revalidatePath` still runs, so the roster and the project page are already
 * rebuilt by the time the reader follows that link — no manual refresh.
 */

/** `assignTestersSchema.notes` in the API. */
const NOTES_MAX = 1000

export interface AssignResult {
  ok: boolean
  invited?: number
  reinvited?: number
  skipped?: number
  message?: string
}

export async function assignSelectedTesters(input: {
  projectId: string
  buildId: string
  testerIds: string[]
  notes?: string
  configurations?: { testerId: string; deviceId?: string | null; browserId?: string | null }[]
}): Promise<AssignResult> {
  await requirePermission('project.assign')

  if (!input.projectId || !input.buildId) {
    return { ok: false, message: 'That project or build is no longer available.' }
  }
  if (input.testerIds.length === 0) {
    return { ok: false, message: 'Select at least one tester first.' }
  }
  // The API takes at most 1,000 characters. A template (up to 10,000) put
  // into the message by code passes the textarea's own limit, and the 422
  // came back as "Try again in a moment", which never works.
  const notesLength = input.notes?.trim().length ?? 0
  if (notesLength > NOTES_MAX) {
    return {
      ok: false,
      message: `The message is ${notesLength.toLocaleString('en-IN')} characters long. Shorten it to ${NOTES_MAX.toLocaleString('en-IN')} or fewer before sending.`,
    }
  }

  try {
    const result = await actionFetch<{ invited: number; reinvited: number; skipped: number }>(
      `projects/${input.projectId}/assignments`,
      {
        method: 'POST',
        body: {
          testerIds: input.testerIds,
          buildId: input.buildId,
          ...(input.notes ? { notes: input.notes } : {}),
          ...(input.configurations && input.configurations.length > 0
            ? { configurations: input.configurations }
            : {}),
        },
      },
    )

    revalidatePath(`/app/admin/projects/${input.projectId}`)
    return {
      ok: true,
      invited: result.invited,
      reinvited: result.reinvited,
      skipped: result.skipped,
    }
  } catch (error) {
    const status = error instanceof ApiError ? error.status : 0
    const message = assignRefusalMessage(status, error instanceof ApiError ? error.message : '')
    return { ok: false, message }
  }
}
