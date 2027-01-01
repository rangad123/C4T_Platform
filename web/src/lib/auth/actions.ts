'use server'

import { cookies } from 'next/headers'
import { redirect, RedirectType } from 'next/navigation'
import { env } from '@/lib/env'
import { ROLE_HOME, type Role } from '@/lib/api/types'
import { isSameOriginPath, safeNext } from '@/lib/safe-redirect'
import { formString, formTrimmed } from '@/lib/form-data'
import { bridgeApiCookies, clearSessionCookies } from '@/lib/auth/cookie-bridge'
import { currentAuthHeaders } from '@/lib/auth/request-context'
import { getUser } from '@/lib/auth/session'

/**
 * A redirect that lands on another AUTH screen.
 *
 * `redirect()` inside a Server Action defaults to PUSH (confirmed in
 * `node_modules/next/dist/docs/.../redirect.md`: "`push` (default in Server
 * Actions)"). Sign-in, register and the two password screens are all one
 * dialog to the reader — `@auth/(.)*` intercepts each of them — so a pushed
 * redirect between them leaves the previous screen sitting on the history
 * stack. Close the dialog and `router.back()` reopens it: three failed
 * sign-in attempts means three presses to get out, each showing a stale form.
 *
 * Replacing keeps the whole auth flow to a single history entry, so closing
 * returns to the page the dialog opened over.
 *
 * Deliberately NOT used for the two redirects that leave the flow — into the
 * app after signing in, and to `/` after signing out. Those are real
 * navigations, and where Back should go from them is a separate question from
 * this one.
 */
function authRedirect(href: string): never {
  redirect(href, RedirectType.replace)
}

/**
 * Cookie bridging for Server Actions that call the auth API.
 *
 * The browser fetches `/api/v1/*` via the Next.js rewrite proxy and receives
 * `Set-Cookie` headers through that proxy. A Server Action cannot use that
 * path â€” it runs on the Next.js server, not in the browser â€” so it must call
 * the API directly at `env.API_ORIGIN`. The response still carries
 * `Set-Cookie` headers, but the browser never sees them because it isn't the
 * recipient of this request.
 *
 * The fix is to copy each `Set-Cookie` from the API response onto the Next.js
 * response via `cookies().set()`. The browser then receives them as if the
 * form had posted directly to `/api/v1/auth/login`.
 *
 * Cookies are httpOnly + SameSite=Lax; options mirror what the API sends so
 * the browser's resulting cookie jar is identical regardless of which path set
 * them. Domain is omitted in dev (no `COOKIE_DOMAIN`), matching the API, so
 * the cookie binds to the host that served it.
 *
 * â”€â”€ Why parse by hand rather than reach for a package
 *
 * A spec-compliant `Set-Cookie` parser is ~30 lines of code. Pulling in
 * `set-cookie-parser` for that would be ceremony for one helper used in two
 * places (login and reset, eventually). If we ever need to parse cookies on
 * the request side too, swap this for the package.
 */

/**
 * Server Action: sign in with email + password.
 *
 * Posts to the API, bridges cookies onto the Next.js response, then redirects
 * to `?next=` (if it passes the same-origin check) or the role's home. On
 * failure, redirects back to /login with the email preserved and a short
 * error code that the page maps to a sentence.
 *
 * The page renders a Server Component form bound to this action â€” no client
 * state, no `useFormState`. The query-param echo is the entire feedback
 * channel, which keeps the form a Server Component (CLAUDE.md spirit, applied
 * to the admin surface too).
 */
export async function loginAction(formData: FormData): Promise<void> {
  const email = formTrimmed(formData, 'email')
  const password = formString(formData, 'password')
  const next = formString(formData, 'next')

  if (!email || !password) {
    authRedirect(
      `/login?error=missing${next ? `&next=${encodeURIComponent(next)}` : ''}&email=${encodeURIComponent(email)}`,
    )
  }

  let response: Response
  try {
    response = await fetch(new URL('/v1/auth/login', env.API_ORIGIN), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(await currentAuthHeaders()) },
      body: JSON.stringify({ email, password }),
      cache: 'no-store',
    })
  } catch {
    authRedirect(
      `/login?error=network${next ? `&next=${encodeURIComponent(next)}` : ''}&email=${encodeURIComponent(email)}`,
    )
  }

  if (!response.ok) {
    // Map the API's documented error codes to the page's known reason codes.
    // The API returns a single `UNAUTHORIZED` for every wrong-credential
    // scenario (unknown email, wrong password, suspended account, deleted
    // account) â€” by design, so the page cannot leak which one matched. Each
    // of those maps to a known code here so the form shows a meaningful
    // sentence rather than the generic fallback.
    let code = 'invalid'
    try {
      const body = (await response.json()) as { error?: { code?: string } }
      if (body?.error?.code) {
        const apiCode = body.error.code.toLowerCase()
        if (apiCode === 'unauthorized') {
          code = 'invalid_credentials'
        } else {
          code = apiCode
        }
      }
    } catch {
      // Body wasn't JSON â€” keep the generic code.
    }
    authRedirect(
      `/login?error=${encodeURIComponent(code)}${next ? `&next=${encodeURIComponent(next)}` : ''}&email=${encodeURIComponent(email)}`,
    )
  }

  await bridgeApiCookies(response)

  const body = (await response.json()) as {
    data?: { user?: { role?: Role } }
  }
  const role = body?.data?.user?.role
  const home = role ? ROLE_HOME[role] : '/app'
  const target = safeNext(next) ?? home
  redirect(target)
}

/**
 * Server Action: end the current session.
 *
 * Posts to the API (which clears its server-side session row AND expires its
 * cookies), then clears the bridged cookies on the Next.js response and
 * redirects to /login.
 */
export async function logoutAction(formData?: FormData): Promise<void> {
  /*
    Optional `next`, for the one case where home is the wrong place: somebody
    signed in as the wrong account on an invitation link. Sending them to `/`
    there loses the invitation and means digging the email out again, so the
    invitation page posts the link back and they land on sign-in with it
    waiting.

    Guarded as a SAME-ORIGIN PATH. A `next` that a form controls is an open
    redirect if it is trusted: `//evil.example` and `https://evil.example` are
    both valid values of `next` and both leave the site, and so does
    `/<TAB>/evil.example` once a browser strips the tab. `isSameOriginPath`
    refuses all three.
  */
  const requested = formData?.get('next')
  const next = typeof requested === 'string' && isSameOriginPath(requested) ? requested : null

  // Read the refresh cookie so the API can destroy the session row even if
  // the access cookie has already expired.
  const cookieStore = await cookies()
  const refreshCookie = cookieStore.get('c4t_refresh')
  const cookieHeader = cookieStore.toString()

  try {
    await fetch(new URL('/v1/auth/logout', env.API_ORIGIN), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cookieHeader ? { cookie: cookieHeader } : {}),
      },
      body: JSON.stringify(refreshCookie?.value ? { refreshToken: refreshCookie.value } : {}),
      cache: 'no-store',
    })
  } catch {
    // Even if the API is unreachable we still want to clear local cookies and
    // send the visitor away from the portal — being stuck on a logged-in page
    // is the worse failure mode.
  }

  clearSessionCookies(cookieStore)
  /**
   * Home, not `/login`.
   *
   * Signing out and being shown a sign-in form reads as a failed sign-out —
   * the same screen you would land on if the session had merely expired.
   * Home is the unambiguous "you are signed out" state, and the nav there
   * carries a Sign in button for anyone who meant to switch accounts.
   */
  redirect(next ?? '/')
}

/**
 * NOTHING ELSE MAY BE EXPORTED FROM THIS FILE.
 *
 * A `'use server'` module is an RPC boundary: every export becomes a callable
 * server action, so Next requires all of them to be async functions. This file
 * briefly re-exported the `ApiError` class as a convenience, which silently
 * invalidated the whole module â€” the two real actions stopped being
 * registered, and every form submission failed at runtime with
 * `UnrecognizedActionError: Server Action "â€¦" was not found on the server`.
 *
 * The error names an opaque action id and points at the calling form, not at
 * the offending export, so it reads like a stale-build problem and survives a
 * restart. Import `ApiError` from `@/lib/api/types` directly instead.
 */

/**
 * Server Action: request a password-reset email.
 *
 * Posts to `POST /v1/auth/forgot-password` and redirects back to the same page
 * with a notice flag. The API always returns the same 200 regardless of
 * whether the email matched an account â€” this endpoint must not be an
 * account-enumeration oracle.
 */
export async function forgotPasswordAction(formData: FormData): Promise<void> {
  const email = formTrimmed(formData, 'email')

  if (!email) {
    authRedirect('/forgot-password?error=missing')
  }

  let limited = false
  try {
    const response = await fetch(new URL('/v1/auth/forgot-password', env.API_ORIGIN), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(await currentAuthHeaders()) },
      body: JSON.stringify({ email }),
      cache: 'no-store',
    })
    // A refused request sent nothing, so "check your inbox" would be false.
    // The limit counts attempts from this address, not accounts, so saying so
    // reveals nothing about who has one.
    limited = response.status === 429
  } catch {
    // Network or server unreachable — the redirect below still runs.
  }
  if (limited) authRedirect(`/forgot-password?error=too_many&email=${encodeURIComponent(email)}`)

  // Same 200 either way, per the API. Redirect to the success state —
  // the generic message tells the user to check their inbox regardless.
  authRedirect(`/forgot-password?email=${encodeURIComponent(email)}`)
}

/**
 * Server Action: complete a password reset from the emailed token.
 *
 * Posts to `POST /v1/auth/reset-password` and either redirects back with an
 * error flag or to /login on success. The form's hidden input is the token;
 * the password is the new one the user typed.
 */
export async function resetPasswordAction(formData: FormData): Promise<void> {
  const token = formTrimmed(formData, 'token')
  // Not trimmed: sign-in and sign-up keep spaces, so trimming here would set a
  // password other than the one typed, and that one would then be refused.
  const password = formString(formData, 'password')
  const confirmPassword = formString(formData, 'confirmPassword')

  if (!token || !password) {
    authRedirect(`/reset-password?error=missing${token ? '' : '&token=missing'}`)
  }

  if (confirmPassword !== undefined && password !== confirmPassword) {
    authRedirect(`/reset-password?token=${encodeURIComponent(token)}&error=password_mismatch`)
  }

  let response: Response
  try {
    response = await fetch(new URL('/v1/auth/reset-password', env.API_ORIGIN), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(await currentAuthHeaders()) },
      body: JSON.stringify({ token, password }),
      cache: 'no-store',
    })
  } catch {
    authRedirect(`/reset-password?token=${encodeURIComponent(token)}&error=network`)
  }

  if (!response.ok) {
    // The API returns a stable code for expired/used/invalid tokens (see
    // resetPasswordSchema / resetPassword in the API's auth module).
    let code = 'failed'
    try {
      const body = (await response.json()) as { error?: { code?: string } }
      const apiCode = body?.error?.code?.toLowerCase()
      if (apiCode === 'bad_request') code = 'expired'
      // The password broke a rule; the link is still good.
      else if (response.status === 422) code = 'weak'
      // The attempt limit; the link is still good too.
      else if (response.status === 429) code = 'too_many'
    } catch {
      // Body wasn't JSON — keep the generic code.
    }
    authRedirect(`/reset-password?token=${encodeURIComponent(token)}&error=${code}`)
  }

  // The reset ended every session of the account (the API clears its own
  // cookies, but that response came here, not to the browser). A browser that
  // was still signed in kept the dead cookies, so Proxy bounced the sign-in
  // page below to /app, /app back to a plain /login, and "Your password has
  // been updated" never showed.
  clearSessionCookies(await cookies())
  authRedirect('/login?notice=password_reset')
}

/**
 * Server Action: confirm the emailed "verify my email" link.
 *
 * Deliberately NOT run automatically on the page's GET load: corporate mail
 * scanners and Outlook Safe Links fetch a message's links before a person
 * ever opens them, and this token is single-use — an automatic verify on
 * page load would let a scanner burn it, leaving the real reader stuck on
 * "invalid or already used" for a link they never clicked. The page shows a
 * button; this action only runs on that explicit POST. Same shape as
 * `resetPasswordAction` above.
 */
export async function verifyEmailAction(formData: FormData): Promise<void> {
  const token = formTrimmed(formData, 'token')

  if (!token) {
    authRedirect('/verify-email?error=missing')
  }

  let response: Response
  try {
    response = await fetch(new URL('/v1/auth/verify-email', env.API_ORIGIN), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(await currentAuthHeaders()) },
      body: JSON.stringify({ token }),
      cache: 'no-store',
    })
  } catch {
    authRedirect(`/verify-email?token=${encodeURIComponent(token)}&error=network`)
  }

  if (!response.ok) {
    // The API returns a stable code for an invalid/expired/already-used
    // token (see verifyEmailSchema / verifyEmail in the API's auth module).
    let code = 'failed'
    try {
      const body = (await response.json()) as { error?: { code?: string } }
      const apiCode = body?.error?.code?.toLowerCase()
      if (apiCode === 'bad_request') code = 'expired'
    } catch {
      // Body wasn't JSON — keep the generic code.
    }
    authRedirect(`/verify-email?token=${encodeURIComponent(token)}&error=${code}`)
  }

  // Proxy sends a signed-in visitor from the sign-in page straight to the app, so
  // the notice there never showed.
  authRedirect((await getUser()) ? '/verify-email?verified=1' : '/login?notice=email_verified')
}
