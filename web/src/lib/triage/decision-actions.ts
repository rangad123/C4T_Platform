'use server'

import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { actionFetch } from '@/lib/api/action-fetch'
import { requireRole } from '@/lib/auth/session'
import { formTrimmed } from '@/lib/form-data'
import { basePathFor, outcomeUrl, runAnalysis, runDecision } from './decisions'

/**
 * The Server Actions behind the triage forms. `decide` serves every decision, both portals.
 * Only async functions are exported: a `const` export from a 'use server'
 * module unregisters every action in it.
 *
 * It re-authorises (an action is a POST endpoint, reachable without the
 * page), takes the portal from the session role, never from the form, and
 * catches every API failure: a 4xx sentence goes back next to the control,
 * a 5xx or network failure becomes a generic sentence. `redirect` stays
 * outside the try. A success redirects to the clean issue URL, which drops
 * `?edit=` so the modal closes.
 */
export async function decide(formData: FormData): Promise<void> {
  const user = await requireRole(['ADMIN', 'SUB_ADMIN', 'CUSTOMER'])
  const basePath = basePathFor(user.role)
  const issueId = formTrimmed(formData, 'issueId')
  if (!basePath || !issueId) redirect(basePath ?? '/app')

  const target = {
    basePath,
    issueId,
    projectId: formTrimmed(formData, 'projectId'),
    panel: formTrimmed(formData, 'panel') || 'status',
    edit: formTrimmed(formData, 'edit'),
  }
  const outcome = await runDecision(formData, issueId, (path, body) =>
    actionFetch(path, { method: 'POST', body }),
  )
  if (outcome.kind === 'saved') {
    revalidatePath(`${basePath}/${issueId}`)
    revalidatePath(basePath)
  }
  redirect(outcomeUrl(target, outcome))
}

/** Starts the AI analysis of one issue on the caller's own AI key. Platform side only. */
export async function analyse(formData: FormData): Promise<void> {
  const user = await requireRole(['ADMIN', 'SUB_ADMIN'])
  const basePath = basePathFor(user.role)
  const issueId = formTrimmed(formData, 'issueId')
  if (!basePath || !issueId) redirect(basePath ?? '/app')

  const projectId = formTrimmed(formData, 'projectId')
  const target = { basePath, issueId, projectId, panel: 'analyse', edit: '' }
  const outcome = await runAnalysis(issueId, (path) =>
    actionFetch(path, { method: 'POST', body: {} }),
  )
  if (outcome.kind === 'saved') revalidatePath(`${basePath}/${issueId}`)
  redirect(outcomeUrl(target, outcome))
}
