'use server'

import { redirect } from 'next/navigation'
import { revalidatePath, updateTag } from 'next/cache'
import { actionFetch } from '@/lib/api/action-fetch'
import { ApiError } from '@/lib/api/types'
import { formTrimmed } from '@/lib/form-data'

const BASE = '/app/admin/blog/categories'

interface CategoryResponse {
  id: string
}

export async function createCategoryAction(formData: FormData): Promise<void> {
  const body = {
    name: formTrimmed(formData, 'name'),
    description: formTrimmed(formData, 'description') || undefined,
  }

  try {
    await actionFetch<CategoryResponse>('blog/categories', { method: 'POST', body })
  } catch (err) {
    const code = err instanceof ApiError && err.status === 409 ? 'duplicate' : 'failed'
    redirect(`${BASE}?new=1&error=${code}&name=${encodeURIComponent(body.name)}`, 'replace')
  }

  revalidatePath(BASE)
  updateTag('blog-categories')
  redirect(`${BASE}?notice=created`, 'replace')
}

export async function updateCategoryAction(formData: FormData): Promise<void> {
  const id = formTrimmed(formData, 'id')
  const body = {
    name: formTrimmed(formData, 'name') || undefined,
    // Sent even when blank: a cleared box clears the description. With
    // `|| undefined` it was dropped and the old text stayed (as the post
    // excerpt and SEO fields once did).
    description: formTrimmed(formData, 'description'),
  }

  try {
    await actionFetch<CategoryResponse>(`blog/categories/${id}`, { method: 'PATCH', body })
  } catch (err) {
    const code = err instanceof ApiError && err.status === 409 ? 'duplicate' : 'failed'
    redirect(`${BASE}?edit=${id}&error=${code}`, 'replace')
  }

  revalidatePath(BASE)
  updateTag('blog-categories')
  redirect(`${BASE}?notice=updated`, 'replace')
}

export async function toggleCategoryActiveAction(formData: FormData): Promise<void> {
  const id = formTrimmed(formData, 'id')
  const isActive = formTrimmed(formData, 'isActive') === 'true'

  try {
    await actionFetch<CategoryResponse>(`blog/categories/${id}`, {
      method: 'PATCH',
      body: { isActive },
    })
  } catch {
    redirect(`${BASE}?error=failed`, 'replace')
  }

  revalidatePath(BASE)
  updateTag('blog-categories')
  redirect(`${BASE}?notice=${isActive ? 'reactivated' : 'retired'}`, 'replace')
}
