'use server'

import { revalidatePath } from 'next/cache'
import { headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { actionFetch } from '@/lib/api/action-fetch'
import { serverFetchOrNull } from '@/lib/api/server'
import { authHeaders } from '@/lib/auth/request-context'
import { requireRole } from '@/lib/auth/session'
import { formTrimmed } from '@/lib/form-data'
import { failureMessage } from './decisions'
import { progressSignature, safeBack } from './run'
import type { TriageStateView } from './types'

/**
 * "Triage all" (or "Fresh triage", which takes every report again): starts it on the caller's chosen AI key (set in the project's Settings) and returns
 * to the page, where the progress shows. A refusal comes back as `?triageError=`.
 */
export async function runTriage(formData: FormData): Promise<void> {
  await requireRole(['ADMIN', 'SUB_ADMIN'])
  const back = safeBack(formTrimmed(formData, 'back'))
  const projectId = formTrimmed(formData, 'projectId')
  const fresh = formTrimmed(formData, 'fresh') === '1'

  let failed: string | null = null
  try {
    await actionFetch('triage/start', {
      method: 'POST',
      body: { projectId, ...(fresh ? { fresh: true } : {}) },
    })
  } catch (error) {
    failed = failureMessage(error)
  }
  const url = new URL(back, 'http://local')
  url.searchParams.delete('triageError')
  if (failed) url.searchParams.set('triageError', failed)
  else revalidatePath(url.pathname)
  redirect(`${url.pathname}${url.search}`)
}

/** The project's Settings page picks the AI key triage runs on; lands back on Settings with a notice. */
export async function chooseTriageKey(formData: FormData): Promise<void> {
  await requireRole(['ADMIN', 'SUB_ADMIN'])
  const projectId = formTrimmed(formData, 'projectId')
  const keyId = formTrimmed(formData, 'keyId')
  let notice = 'triage-key-saved'
  try {
    await actionFetch('triage/ai-key', { method: 'POST', body: { projectId, keyId } })
  } catch {
    notice = 'triage-key-failed'
  }
  revalidatePath(`/app/admin/projects/${projectId}`)
  redirect(`/app/admin/projects/${projectId}?section=settings&notice=${notice}`)
}

/**
 * What the progress watcher compares. The API decides who may read; the
 * visitor's address goes along so the polling counts against them alone.
 */
export async function readTriageProgress(
  projectId: string,
  bugIds: string,
): Promise<string | null> {
  const view = await serverFetchOrNull<TriageStateView>('triage/state', {
    query: { projectId },
    headers: authHeaders(await headers()),
  })
  return view && progressSignature(view.bugs, bugIds)
}
