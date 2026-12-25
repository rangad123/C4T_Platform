'use server'

import { cookies } from 'next/headers'
import { clearSessionCookies } from '@/lib/auth/cookie-bridge'
import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { actionFetch } from '@/lib/api/action-fetch'
import { ApiError, type ActiveSession } from '@/lib/api/types'
import { formString, formTrimmed } from '@/lib/form-data'
import { combinePhoneFromForm } from '@/lib/phone/combine'

/**
 * Server Actions for the customer's own account — `/app/customer/profile`.
 * Direct copy of `admin/profile/actions.ts`: every call here is scoped to
 * "me" and does not branch on role, so this is a redirect-target change only.
 */

const PROFILE_PATH = '/app/customer/profile'

function back(slug: string, kind: 'ok' | 'error', section?: 'password' | 'sessions'): never {
  const sectionParam = section ? `section=${section}&` : ''
  redirect(`${PROFILE_PATH}?${sectionParam}${kind}=${slug}`)
}

async function clearBridgedCookies(): Promise<void> {
  const cookieStore = await cookies()
  clearSessionCookies(cookieStore)
}

export async function saveProfile(formData: FormData): Promise<void> {
  const firstName = formTrimmed(formData, 'firstName')
  const lastName = formTrimmed(formData, 'lastName')
  const phone = combinePhoneFromForm(formData)
  const countryCode = formTrimmed(formData, 'countryCode').toUpperCase()
  const timezone = formTrimmed(formData, 'timezone')

  if (!firstName) back('name_required', 'error')
  // The form marks this required, but a form is not a security boundary — and
  // `users/me` accepts an absent phone, so without this a hand-built post
  // would still blank it.
  if (!phone) back('phone_required', 'error')
  if (countryCode && countryCode.length !== 2) back('country_code', 'error')

  const body: Record<string, string> = { firstName, lastName, phone, timezone }
  if (countryCode) body.countryCode = countryCode

  let failure: string | null = null
  try {
    await actionFetch('users/me', { method: 'PATCH', body })
  } catch (error) {
    if (error instanceof ApiError && error.status === 422) failure = 'profile_invalid'
    else if (error instanceof ApiError && error.status === 403) failure = 'profile_forbidden'
    else failure = 'profile_failed'
  }

  if (failure) back(failure, 'error')

  revalidatePath(PROFILE_PATH)
  back('profile', 'ok')
}

export async function changePassword(formData: FormData): Promise<void> {
  const currentPassword = formString(formData, 'currentPassword')
  const newPassword = formString(formData, 'newPassword')
  const confirmPassword = formString(formData, 'confirmPassword')

  if (!currentPassword || !newPassword) back('password_missing', 'error', 'password')
  if (newPassword !== confirmPassword) back('password_mismatch', 'error', 'password')
  if (newPassword.length < 12) back('password_short', 'error', 'password')
  if (newPassword === currentPassword) back('password_reused', 'error', 'password')

  let failure: string | null = null
  try {
    await actionFetch('auth/change-password', {
      method: 'POST',
      body: { currentPassword, newPassword },
    })
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.status === 400) failure = 'password_google'
      else if (error.status === 401) failure = 'password_wrong'
      else if (error.status === 422) failure = 'password_weak'
      else if (error.status === 429) failure = 'password_limited'
      else failure = 'password_failed'
    } else {
      failure = 'password_failed'
    }
  }

  if (failure) back(failure, 'error', 'password')

  revalidatePath(PROFILE_PATH)
  back('password', 'ok', 'password')
}

/**
 * Posts to the same public `auth/resend-verification` the sign-up and
 * sign-in screens use — it is a silent no-op for an already-verified address,
 * so there is nothing to distinguish here; the page always reports success.
 */
export async function resendVerificationEmail(formData: FormData): Promise<void> {
  const email = formTrimmed(formData, 'email')
  if (!email) back('verification_failed', 'error')

  try {
    await actionFetch('auth/resend-verification', { method: 'POST', body: { email } })
  } catch {
    back('verification_failed', 'error')
  }

  back('verification_sent', 'ok')
}

export async function revokeSession(formData: FormData): Promise<void> {
  const sessionId = formTrimmed(formData, 'sessionId')
  if (!sessionId) back('session_missing', 'error', 'sessions')

  let wasCurrent = false
  try {
    const sessions = await actionFetch<ActiveSession[]>('auth/sessions')
    wasCurrent = sessions.some((session) => session.id === sessionId && session.isCurrent)
  } catch {
    // Unreadable list — fall through and let the delete below be the real check.
  }

  let failure: string | null = null
  try {
    await actionFetch(`auth/sessions/${sessionId}`, { method: 'DELETE' })
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) failure = 'session_missing'
    else if (error instanceof ApiError && error.status === 403) failure = 'session_forbidden'
    else failure = 'session_failed'
  }

  if (failure) back(failure, 'error', 'sessions')

  if (wasCurrent) {
    await clearBridgedCookies()
    redirect('/login')
  }

  revalidatePath(PROFILE_PATH)
  back('session_revoked', 'ok', 'sessions')
}

export async function signOutEverywhere(): Promise<void> {
  try {
    await actionFetch('auth/logout-all', { method: 'POST' })
  } catch {
    // Even an unreachable API must not strand the customer on a page they
    // believe they have just signed out of. Clear locally and go to sign-in.
  }

  await clearBridgedCookies()
  redirect('/login')
}
