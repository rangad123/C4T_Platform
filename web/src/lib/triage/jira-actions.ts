'use server'

import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { actionFetch } from '@/lib/api/action-fetch'
import { requireRole } from '@/lib/auth/session'
import { formTrimmed } from '@/lib/form-data'
import { basePathFor, outcomeUrl } from './decisions'
import { runJira } from './jira'

/**
 * The one Server Action behind the Jira panel (create, link, check), both
 * portals. Same pattern as `decide`: re-authorise, portal from the session
 * role, every API failure caught (a 4xx sentence goes back to the panel as
 * `?panel=jira&error=`), `redirect` outside the try. Only async exports.
 */
export async function jiraAction(formData: FormData): Promise<void> {
  const user = await requireRole(['ADMIN', 'SUB_ADMIN', 'CUSTOMER'])
  const basePath = basePathFor(user.role)
  const issueId = formTrimmed(formData, 'issueId')
  if (!basePath || !issueId) redirect(basePath ?? '/app')

  const target = {
    basePath,
    issueId,
    projectId: formTrimmed(formData, 'projectId'),
    panel: 'jira',
    edit: formTrimmed(formData, 'edit'),
  }
  const outcome = await runJira(formData, issueId, (path, body) =>
    actionFetch(path, { method: 'POST', ...(body ? { body } : {}) }),
  )
  if (outcome.kind === 'saved') revalidatePath(`${basePath}/${issueId}`)
  redirect(outcomeUrl(target, outcome))
}
