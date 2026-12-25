'use server'

import { revalidatePath, updateTag } from 'next/cache'
import { redirect } from 'next/navigation'
import { actionFetch } from '@/lib/api/action-fetch'
import { ApiError } from '@/lib/api/types'
import { requireRole } from '@/lib/auth/session'
import { formTrimmed } from '@/lib/form-data'
import { DEVICE_TYPES, isOneOf } from '@/lib/domain/enums'

const PATH = '/app/admin/catalog'

/**
 * Server Actions for the device/browser catalog.
 *
 * Every one re-authorises: a Server Action is a public POST endpoint, so the
 * page's own `requireRole` is a UX gate, not the security boundary. The API
 * re-checks as well — these are three independent layers, and only the API's
 * check actually protects the data.
 *
 * A duplicate is the one failure a user will realistically hit (adding a
 * browser version that already exists), so it gets its own reason code; the
 * page renders fixed copy for it. Nothing from the API's message is echoed
 * into the URL.
 */
function reasonFor(error: unknown): string {
  if (error instanceof ApiError && error.status === 409) return 'duplicate'
  if (error instanceof ApiError && error.status === 403) return 'forbidden'
  return 'failed'
}

/**
 * Back to the tab the form was on (`section`), with the outcome. It went to
 * the bare page, which opens on Devices: adding a network or a skill jumped
 * away from it, and a refusal was shown on a tab the reader had not used.
 */
async function submit(path: string, body: Record<string, unknown>, section: string): Promise<void> {
  let reason: string | null = null
  try {
    await actionFetch(path, { method: 'POST', body })
  } catch (error) {
    reason = reasonFor(error)
  }
  revalidatePath(PATH)
  redirect(`${PATH}?section=${section}${reason ? `&error=${reason}` : ''}`)
}

export async function addBrandAction(formData: FormData): Promise<void> {
  await requireRole(['ADMIN', 'SUB_ADMIN'])
  const name = formTrimmed(formData, 'name')
  if (!name) return
  await submit('catalog/brands', { name }, 'brands')
}

export async function addModelAction(formData: FormData): Promise<void> {
  await requireRole(['ADMIN', 'SUB_ADMIN'])
  const brandId = formTrimmed(formData, 'brandId')
  const name = formTrimmed(formData, 'name')
  const typeInput = formTrimmed(formData, 'type')
  const defaultOsId = formTrimmed(formData, 'defaultOsId')
  const ramGb = formTrimmed(formData, 'ramGb')
  if (!brandId || !name) return

  await submit(
    'catalog/models',
    {
      brandId,
      name,
      type: isOneOf(DEVICE_TYPES, typeInput) ? typeInput : 'MOBILE',
      ...(defaultOsId ? { defaultOsId } : {}),
      ...(ramGb ? { ramGb } : {}),
    },
    'devices',
  )
}

export async function addBrowserAction(formData: FormData): Promise<void> {
  await requireRole(['ADMIN', 'SUB_ADMIN'])
  const name = formTrimmed(formData, 'name')
  if (!name) return
  await submit('catalog/browsers', { name }, 'browsers')
}

export async function addBrowserVersionAction(formData: FormData): Promise<void> {
  await requireRole(['ADMIN', 'SUB_ADMIN'])
  const browserId = formTrimmed(formData, 'browserId')
  const version = formTrimmed(formData, 'version')
  if (!browserId || !version) return
  await submit(`catalog/browsers/${browserId}/versions`, { version }, 'browsers')
}

export async function addOsVersionAction(formData: FormData): Promise<void> {
  await requireRole(['ADMIN', 'SUB_ADMIN'])
  const osId = formTrimmed(formData, 'osId')
  const version = formTrimmed(formData, 'version')
  if (!osId || !version) return
  await submit(`catalog/operating-systems/${osId}/versions`, { version }, 'os')
}

export async function addNetworkAction(formData: FormData): Promise<void> {
  await requireRole(['ADMIN', 'SUB_ADMIN'])
  const name = formTrimmed(formData, 'name')
  const countryCode = formTrimmed(formData, 'countryCode')
  if (!name) return
  await submit(
    'catalog/networks',
    {
      name,
      ...(countryCode ? { countryCode: countryCode.toUpperCase() } : {}),
    },
    'networks',
  )
}

export async function addSkillCategoryAction(formData: FormData): Promise<void> {
  await requireRole(['ADMIN', 'SUB_ADMIN'])
  const name = formTrimmed(formData, 'name')
  if (!name) return
  await submit('catalog/skill-categories', { name }, 'skill-categories')
}

export async function addSkillAction(formData: FormData): Promise<void> {
  await requireRole(['ADMIN', 'SUB_ADMIN'])
  const name = formTrimmed(formData, 'name')
  const categoryId = formTrimmed(formData, 'categoryId')
  if (!name || !categoryId) return
  await submit('catalog/skills', { name, categoryId }, 'skills')
}

/**
 * Professions and industries — two flat name lists.
 *
 * `TesterProfile.profession` and `Organisation.industry` store the NAME, not
 * an id, so adding an entry here changes what the pickers OFFER without
 * touching a single existing record. That is also why retiring one is safe.
 */
export async function addProfessionAction(formData: FormData): Promise<void> {
  await requireRole(['ADMIN', 'SUB_ADMIN'])
  const name = formTrimmed(formData, 'name')
  if (!name) return
  await submit('catalog/professions', { name }, 'professions')
}

export async function addIndustryAction(formData: FormData): Promise<void> {
  await requireRole(['ADMIN', 'SUB_ADMIN'])
  const name = formTrimmed(formData, 'name')
  if (!name) return
  await submit('catalog/industries', { name }, 'industries')
}

/**
 * "Where did you hear about us?" answers. Both actions also refresh the
 * cached book-a-demo form, which reads this list.
 */
const HEARD_PATH = `${PATH}?section=heard-about`

export async function addHeardAboutAction(formData: FormData): Promise<void> {
  await requireRole(['ADMIN', 'SUB_ADMIN'])
  const name = formTrimmed(formData, 'name')
  if (!name) return
  let reason: string | null = null
  try {
    await actionFetch('catalog/heard-about', { method: 'POST', body: { name } })
  } catch (error) {
    reason = reasonFor(error)
  }
  updateTag('heard-about-options')
  revalidatePath(PATH)
  redirect(reason ? `${HEARD_PATH}&error=${reason}` : HEARD_PATH)
}

export async function setHeardAboutActiveAction(formData: FormData): Promise<void> {
  await requireRole(['ADMIN', 'SUB_ADMIN'])
  const id = formTrimmed(formData, 'id')
  if (!id) return
  let failed: string | null = null
  try {
    await actionFetch(`catalog/heard-about/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { isActive: formData.get('active') === 'true' },
    })
  } catch (error) {
    failed = reasonFor(error)
  }
  updateTag('heard-about-options')
  revalidatePath(PATH)
  // Retired rows only show with `all=true`, so stay on that view to allow Restore.
  redirect(`${HEARD_PATH}&all=true${failed ? `&error=${failed}` : ''}`)
}
