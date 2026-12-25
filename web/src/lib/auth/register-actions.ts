'use server'

import { redirect, RedirectType } from 'next/navigation'
import { env } from '@/lib/env'
import { ROLE_HOME, type Role } from '@/lib/api/types'
import { formString, formTrimmed } from '@/lib/form-data'
import { safeNext } from '@/lib/safe-redirect'
import { bridgeApiCookies } from './cookie-bridge'
import { currentAuthHeaders } from './request-context'

/**
 * Server Action for self-registration.
 *
 * ONLY CUSTOMER AND TESTER. Those are the two things a stranger can be to this
 * platform: someone who wants testing done, and someone who wants to do it.
 * The API enforces the same restriction — this is the friendly half of a rule
 * that is real on the server (`auth.schema.ts`), not the rule itself.
 *
 * ADMIN and SUB_ADMIN accounts are created by an Admin and can never be
 * self-registered.
 */

const ALLOWED_ROLES = new Set(['CUSTOMER', 'TESTER'])

/** The API's resume limit (`RESUME_MAX_BYTES`), checked here first to say so plainly. */
const RESUME_MAX_BYTES = 5 * 1024 * 1024

/** Field-level errors from the API, flattened for the query string. */
interface ApiValidationDetail {
  field?: string
  message?: string
}

function backToForm(params: Record<string, string | undefined>): never {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value) search.set(key, value)
  }
  /* `replace` — the register dialog and every screen it bounces to are one
     modal to the reader. See `authRedirect` in `actions.ts` for the whole
     argument; a pushed error redirect here means closing the dialog reopens
     it on the failed attempt. */
  redirect(`/register?${search.toString()}`, RedirectType.replace)
}

export async function registerAction(formData: FormData): Promise<void> {
  const role = formString(formData, 'role').toUpperCase()
  const email = formTrimmed(formData, 'email')
  const firstName = formTrimmed(formData, 'firstName')
  const lastName = formTrimmed(formData, 'lastName')
  const password = formString(formData, 'password')
  const confirmPassword = formString(formData, 'confirmPassword')
  const organisationName = formTrimmed(formData, 'organisationName')
  const acceptedTerms = formString(formData, 'acceptedTerms') === 'on'
  const next = formTrimmed(formData, 'next')
  const honeypot = formTrimmed(formData, 'honeypot')
  // A tester's application carries both; the API refuses one without them.
  const linkedinUrl = formTrimmed(formData, 'linkedinUrl')
  const resumeEntry = formData.get('resume')
  const resume = resumeEntry instanceof File && resumeEntry.size > 0 ? resumeEntry : null

  // Someone completing a team invitation joins the inviting organisation once
  // they accept it — they must not also be forced to create a new one of
  // their own just to get through this form. See the matching check in
  // form.tsx, which hides the Company field under the same condition.
  const joiningViaInvitation = next.startsWith('/invitations/')

  // A hidden field no human fills in — see its input in form.tsx. Bots that
  // complete every field trip it, and get the same redirect a real sign-up
  // would, without ever reaching the API or creating anything: telling them
  // apart from a genuine failure would only teach the bot to leave it blank.
  // Same target as a real sign-up below (not `/`), so the two cannot be told apart.
  if (honeypot) {
    redirect(safeNext(next) ?? (ALLOWED_ROLES.has(role) ? ROLE_HOME[role as Role] : '/app'))
  }

  // Re-echoed on every failure path so a rejected form comes back filled in —
  // `next` included, so someone signing up from an invitation link who typos
  // their password does not lose the invitation on the retry.
  const echo = {
    role: role.toLowerCase(),
    email,
    firstName,
    lastName,
    organisationName,
    linkedinUrl,
    next,
  }

  if (!ALLOWED_ROLES.has(role)) {
    backToForm({ ...echo, error: 'role_required' })
  }
  if (!email || !firstName || !password) {
    backToForm({ ...echo, error: 'missing' })
  }
  if (!acceptedTerms) {
    backToForm({ ...echo, error: 'terms' })
  }
  // Mirrors the API's rule so the user is told before a round trip.
  if (password.length < 12) {
    backToForm({ ...echo, error: 'password_short' })
  }
  // There is no second field on the API side to check this against — it
  // exists only to catch a typo before it becomes an account nobody can sign
  // into, so the comparison happens here and neither value crosses to the API.
  if (password !== confirmPassword) {
    backToForm({ ...echo, error: 'password_mismatch' })
  }
  if (role === 'CUSTOMER' && !organisationName && !joiningViaInvitation) {
    backToForm({ ...echo, error: 'organisation_required' })
  }
  if (role === 'TESTER' && (!linkedinUrl || !resume)) {
    backToForm({ ...echo, error: 'tester_details_required' })
  }
  if (role === 'TESTER' && resume && resume.size > RESUME_MAX_BYTES) {
    backToForm({ ...echo, error: 'resume_too_large' })
  }

  let response: Response
  try {
    response = await fetch(new URL('/v1/auth/register', env.API_ORIGIN), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(await currentAuthHeaders()) },
      body: JSON.stringify({
        email,
        password,
        firstName,
        ...(lastName ? { lastName } : {}),
        intendedRole: role,
        ...(role === 'CUSTOMER' && organisationName ? { organisationName } : {}),
        ...(joiningViaInvitation ? { joiningViaInvitation: true } : {}),
        ...(role === 'TESTER' && resume
          ? {
              linkedinUrl,
              resume: {
                name: resume.name,
                data: Buffer.from(await resume.arrayBuffer()).toString('base64'),
              },
            }
          : {}),
        acceptedTerms: true,
      }),
      cache: 'no-store',
    })
  } catch {
    backToForm({ ...echo, error: 'network' })
  }

  if (!response.ok) {
    let code = 'failed'
    let detail: string | undefined
    try {
      const body = (await response.json()) as {
        error?: { code?: string; message?: string; details?: ApiValidationDetail[] }
      }
      if (response.status === 409) code = 'email_taken'
      else if (body?.error?.code) code = body.error.code.toLowerCase()
      // A 422 carries per-field detail; surface the first one rather than a
      // generic "validation failed", which tells the user nothing actionable.
      const first = body?.error?.details?.[0]
      if (response.status === 422 && first?.message) detail = first.message
    } catch {
      // Not JSON — keep the generic code.
    }
    // Outside the try: `redirect` works by throwing, and the catch above
    // used to swallow it, so the field detail never reached the form.
    if (detail) backToForm({ ...echo, error: 'field', detail })
    backToForm({ ...echo, error: code })
  }

  await bridgeApiCookies(response)

  const body = (await response.json()) as { data?: { user?: { role?: Role } } }
  const created = body?.data?.user?.role
  const home = created ? ROLE_HOME[created] : '/app'
  /**
   * `next` wins over the role home when it is safe.
   *
   * The invitation page's "Create an account" link is the reason this exists:
   * without it, someone with no account yet who follows an invitation link
   * signs up and lands on their fresh, empty dashboard — never back at the
   * invitation they were trying to accept. `safeNext` rejects anything
   * off-origin or pointed at another auth screen; on rejection this falls
   * back to the same role home a plain sign-up already gets.
   */
  redirect(safeNext(next) ?? home)
}
