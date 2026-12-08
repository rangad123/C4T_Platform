'use server'

import { redirect, RedirectType } from 'next/navigation'
import { env } from '@/lib/env'
import { formString, formTrimmed } from '@/lib/form-data'
import { bridgeApiCookies } from '@/lib/auth/cookie-bridge'
import { currentAuthHeaders } from '@/lib/auth/request-context'

/** A project id from the invitation link; anything else lands on the customer home. */
const PROJECT_ID = /^[a-z0-9]{20,40}$/

/**
 * §42 — "Set your password and details", the one step an invited person
 * takes. The API sets the password on the account the invitation created,
 * adds them to the team and only then opens a session, which is bridged into
 * the browser here. Every refusal goes back to the invitation page with the
 * API's own message.
 */
export async function completeInvitationAction(formData: FormData): Promise<void> {
  const token = formTrimmed(formData, 'token')
  const project = formTrimmed(formData, 'project')
  const firstName = formTrimmed(formData, 'firstName')
  const lastName = formTrimmed(formData, 'lastName')
  const phone = formTrimmed(formData, 'phone')
  const password = formString(formData, 'password')
  const confirmPassword = formString(formData, 'confirmPassword')
  const acceptedTerms = formString(formData, 'acceptedTerms') === 'on'

  const landing = PROJECT_ID.test(project) ? `/app/customer/projects/${project}` : '/app/customer'
  // Annotated on the binding so TypeScript treats each call as ending the action.
  const back: (detail: string) => never = (detail) =>
    redirect(
      `/invitations/${encodeURIComponent(token)}?${new URLSearchParams({
        ...(PROJECT_ID.test(project) ? { project } : {}),
        detail,
      }).toString()}`,
      RedirectType.replace,
    )

  if (!firstName || !password) back('Enter your first name and a password.')
  if (!acceptedTerms) back('Accept the Terms of Use and Privacy Policy to continue.')
  if (password.length < 12) back('Use a password of at least 12 characters.')
  if (password !== confirmPassword) back('The two passwords do not match.')

  let response: Response
  try {
    response = await fetch(new URL('/v1/auth/invitation/complete', env.API_ORIGIN), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(await currentAuthHeaders()) },
      body: JSON.stringify({
        token,
        firstName,
        ...(lastName ? { lastName } : {}),
        ...(phone ? { phone } : {}),
        password,
        acceptedTerms: true,
      }),
      cache: 'no-store',
    })
  } catch {
    back('We could not reach the sign-in service. Try again in a moment.')
  }

  if (!response.ok) {
    let message = 'That did not work. Try again in a moment.'
    try {
      const body = (await response.json()) as {
        error?: { message?: string; details?: { message?: string }[] }
      }
      message = body?.error?.details?.[0]?.message ?? body?.error?.message ?? message
    } catch {
      // Not JSON — keep the generic message.
    }
    back(message)
  }

  await bridgeApiCookies(response)
  redirect(landing)
}
