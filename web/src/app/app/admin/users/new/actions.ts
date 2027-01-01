'use server'

import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { actionFetch } from '@/lib/api/action-fetch'
import { refusalSentence } from '@/lib/api/refusal'
import { ApiError } from '@/lib/api/types'
import { requirePermission } from '@/lib/auth/session'
import { ROLES } from '@/lib/domain/enums'
import { formString, formTrimmed } from '@/lib/form-data'
import { combinePhoneFromForm } from '@/lib/phone/combine'

/** Server Action for `/app/admin/users/new`. Every export is an async function (a `'use server'` rule). */

const BASE = '/app/admin/users'

function isRole(value: string): value is (typeof ROLES)[number] {
  return (ROLES as readonly string[]).includes(value)
}

/**
 * Why no account was created, in words the reader can act on.
 *
 * A duplicate email (409), a schema rejection (422, which names the field) and
 * a role, permission or scope the viewer may not hand out (403, 400) are
 * ordinary outcomes of a human filling in a form, so the API's own sentence is
 * shown: the scope rule, for one, is not something the page can guess.
 */
function createRefusal(error: unknown): string {
  if (error instanceof ApiError && error.status === 409)
    return 'An account with this email already exists.'
  if (error instanceof ApiError && error.status === 401)
    return 'Your session has ended. Sign in again in another tab, then create the account.'
  const sentence = refusalSentence(error)
  return sentence
    ? `No account was created. ${sentence}`
    : 'The users service did not answer, so no account was created. Try again in a moment.'
}

/**
 * Creates the account, or RETURNS why not: the form (`keepInputOnRefusal`)
 * shows the sentence and keeps everything typed. It used to redirect, which
 * emptied the form, gave every 403 the same three guesses, and let a 400 reach
 * the crash screen.
 */
export async function createAccount(formData: FormData): Promise<string | undefined> {
  await requirePermission('user.write')

  const role = formTrimmed(formData, 'role')
  if (!isRole(role)) return 'Choose a role.'

  const email = formTrimmed(formData, 'email')
  const password = formString(formData, 'password')
  const firstName = formTrimmed(formData, 'firstName')
  const lastName = formTrimmed(formData, 'lastName')
  const phone = combinePhoneFromForm(formData)
  const countryCode = formTrimmed(formData, 'countryCode').toUpperCase()

  const permissionCodes = [
    ...new Set(
      formData
        .getAll('permissionCodes')
        .filter((value): value is string => typeof value === 'string')
        .map((value) => value.trim())
        .filter((value) => value.length > 0),
    ),
  ]

  let id: string
  try {
    const created = await actionFetch<{ id: string }>('users', {
      method: 'POST',
      body: {
        email,
        password,
        role,
        firstName,
        ...(lastName ? { lastName } : {}),
        ...(phone ? { phone } : {}),
        ...(countryCode.length === 2 ? { countryCode } : {}),
        // Meaningful only for a sub-admin; sending them for any other role would be
        // noise in the audit entry.
        ...(role === 'SUB_ADMIN' && permissionCodes.length > 0 ? { permissionCodes } : {}),
        activateImmediately: formString(formData, 'activateImmediately') !== '',
      },
    })
    id = created.id
  } catch (error) {
    return createRefusal(error)
  }

  revalidatePath(BASE)
  redirect(`${BASE}/${id}`)
}
