import type { Request, Response } from 'express'
import { param, clientAddress } from '../../lib/http.js'
import { env, isProduction, googleOAuthEnabled } from '../../config/env.js'
import {
  AppError,
  UnauthorizedError,
  ForbiddenError,
  ServiceUnavailableError,
} from '../../lib/errors.js'
import { recordAudit } from '../../lib/audit.js'
import { ACCESS_COOKIE, REFRESH_COOKIE } from '../../middleware/authenticate.js'
import { parseDuration, verifyAccessToken } from '../../lib/tokens.js'
import { Role } from '@prisma/client'
import { prisma } from '../../lib/prisma.js'
import {
  buildAuthorizationUrl,
  createState,
  exchangeCodeForIdentity,
  verifyState,
} from '../../lib/oauth/google.js'
import { createHandoff, consumeHandoff, HANDOFF_TTL_MS } from '../../lib/oauth/handoff.js'
import * as authService from './auth.service.js'
import type { SessionTokens } from './auth.service.js'

const ACCESS_TTL_MS = parseDuration(env.JWT_ACCESS_TTL)

/**
 * Cookies are httpOnly + SameSite=Lax. The access cookie is shared between the
 * Next.js app and this API via COOKIE_DOMAIN (e.g. ".crowd4test.com"); the
 * refresh cookie never is. It is a 30-day credential, and a Domain would hand
 * it to every subdomain (AI Studio among them), none of which spends it. The
 * access token is also returned in the JSON body so non-browser clients can
 * use Authorization headers.
 */
function setAuthCookies(res: Response, tokens: SessionTokens): void {
  const sameSite = env.COOKIE_SAME_SITE
  const base = {
    httpOnly: true,
    // `Secure` is required by browsers when `SameSite=None`. The env
    // validator refuses `none` without it, so this branch can rely on
    // `Secure` being set whenever `sameSite === 'none'`.
    secure: env.COOKIE_SECURE || isProduction || sameSite === 'none',
    sameSite,
    path: '/',
  }
  res.cookie(ACCESS_COOKIE, tokens.accessToken, {
    ...base,
    ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {}),
    maxAge: ACCESS_TTL_MS,
  })
  res.cookie(REFRESH_COOKIE, tokens.refreshToken, {
    ...base,
    // Scoped to the refresh endpoints only, so it is never sent on ordinary
    // calls. Configurable because the path the BROWSER sees differs when the
    // Next.js app proxies this API — see REFRESH_COOKIE_PATH in .env.example.
    path: env.REFRESH_COOKIE_PATH,
    expires: tokens.refreshExpiresAt,
  })
}

function clearAuthCookies(res: Response): void {
  const base = {
    httpOnly: true,
    secure: env.COOKIE_SECURE || isProduction,
    sameSite: 'lax' as const,
  }
  const domain = env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {}
  res.clearCookie(ACCESS_COOKIE, { ...base, ...domain, path: '/' })
  // The path must match exactly or the browser keeps the cookie.
  res.clearCookie(REFRESH_COOKIE, { ...base, path: env.REFRESH_COOKIE_PATH })
  // And the copy an earlier release wrote under the domain, until those expire.
  if (env.COOKIE_DOMAIN) {
    res.clearCookie(REFRESH_COOKIE, { ...base, ...domain, path: env.REFRESH_COOKIE_PATH })
  }
}

/**
 * What a session/audit record remembers about where a request came from.
 *
 * `ipAddress` goes through `clientAddress`, not raw `req.ip` — every route
 * that calls this is reached through the web app's own relayed call (see
 * `clientAddress`'s doc comment), so `req.ip` alone was this server's own
 * loopback address for every visitor alike. "Active sessions" showed every
 * session, on every account, as the same unrecognisable device for exactly
 * this reason. `userAgent` needs no equivalent fix: the web app now forwards
 * the visitor's real header as `user-agent` on its own outbound call (see
 * `web/src/lib/auth/request-context.ts`), so `req.header('user-agent')`
 * already reads the true value once that arrives.
 */
function requestContext(req: Request) {
  return { userAgent: req.header('user-agent') ?? undefined, ipAddress: clientAddress(req) }
}

export async function register(req: Request, res: Response): Promise<void> {
  const { user, tokens } = await authService.register(req.body, requestContext(req))
  setAuthCookies(res, tokens)
  await recordAudit({ req, action: 'auth.register', entityType: 'User', entityId: user.id })
  res.status(201).json({ data: { user, accessToken: tokens.accessToken } })
}

export async function previewInvitation(req: Request, res: Response): Promise<void> {
  res.json({ data: await authService.previewInvitation(req.body.token) })
}

export async function completeInvitation(req: Request, res: Response): Promise<void> {
  const { user, tokens, organisation, orgRole } = await authService.completeInvitation(
    req.body,
    requestContext(req),
  )
  setAuthCookies(res, tokens)
  await recordAudit({
    req,
    action: 'organisation.invitation_accepted',
    entityType: 'Organisation',
    entityId: organisation.id,
    after: { userId: user.id, orgRole },
  })
  res.status(201).json({ data: { user, organisation, accessToken: tokens.accessToken } })
}

export async function login(req: Request, res: Response): Promise<void> {
  const { user, tokens } = await authService.login(req.body, requestContext(req))
  setAuthCookies(res, tokens)
  res.json({ data: { user, accessToken: tokens.accessToken } })
}

export async function refresh(req: Request, res: Response): Promise<void> {
  // The httpOnly cookie is the canonical refresh token. We accept the
  // body as a fallback for non-browser clients (mobile apps, server-to-server
  // scripts), but the body never overrides the cookie — a browser with a
  // fresh cookie should not be rotated by a stale body token that some
  // intermediate replayed.
  const cookie = req.cookies?.[REFRESH_COOKIE] as string | undefined
  const body = req.body?.refreshToken as string | undefined
  const raw = cookie ?? body
  if (!raw) throw new UnauthorizedError('No refresh token supplied')

  const { user, tokens } = await authService.refresh(raw, requestContext(req))
  setAuthCookies(res, tokens)
  res.json({ data: { user, accessToken: tokens.accessToken } })
}

export async function logout(req: Request, res: Response): Promise<void> {
  const raw = (req.body?.refreshToken as string | undefined) ?? req.cookies?.[REFRESH_COOKIE]
  await authService.logout(raw)
  /*
    The session the access token names ends too. Without it, signing out from
    a browser that had lost its refresh cookie (or a client that only holds
    the access token) ended nothing: the session stayed live, and listed as
    signed in, until it timed out.
  */
  const header = req.header('authorization')
  const access = header?.startsWith('Bearer ')
    ? header.slice(7).trim()
    : (req.cookies?.[ACCESS_COOKIE] as string | undefined)
  if (access) {
    let claims: ReturnType<typeof verifyAccessToken> | null = null
    try {
      claims = verifyAccessToken(access)
    } catch {
      // Expired or not ours: there is nothing it can still sign in.
    }
    if (claims) await authService.endSession(claims.sub, claims.sid)
  }
  clearAuthCookies(res)
  res.json({ data: { success: true } })
}

/**
 * Ends every session. `?keepCurrent=true` spares the calling device, which is
 * the "sign out my other devices" case.
 */
export async function logoutAll(req: Request, res: Response): Promise<void> {
  const keepCurrent = req.query.keepCurrent === 'true'
  const count = await authService.logoutAll(req.user!.id, keepCurrent ? req.sessionId : undefined)
  if (!keepCurrent) clearAuthCookies(res)
  await recordAudit({
    req,
    action: 'auth.logout_all',
    entityType: 'User',
    entityId: req.user!.id,
    after: { sessionsRevoked: count, keptCurrent: keepCurrent },
  })
  res.json({ data: { success: true, sessionsRevoked: count } })
}

/** §2.3/§2.4 — "where you're signed in". */
export async function listSessions(req: Request, res: Response): Promise<void> {
  const sessions = await authService.listSessions(req.user!.id, req.sessionId)
  res.json({ data: sessions })
}

export async function revokeSession(req: Request, res: Response): Promise<void> {
  const sessionId = param(req, 'id')
  await authService.revokeSession(req.user!.id, sessionId)
  // Ending the session you are currently on is just a logout.
  if (sessionId === req.sessionId) clearAuthCookies(res)
  await recordAudit({
    req,
    action: 'auth.session_revoked',
    entityType: 'Session',
    entityId: sessionId,
  })
  res.status(204).send()
}

export async function me(req: Request, res: Response): Promise<void> {
  const user = await authService.loadPublicUser(req.user!.id)
  res.json({ data: { user } })
}

export async function forgotPassword(req: Request, res: Response): Promise<void> {
  const result = await authService.forgotPassword(req.body.email)
  // Record a forensic trail even though the response is constant. The
  // audit row is keyed by the user id when the address exists, otherwise
  // null — this lets an admin see "someone tried to reset foo@bar" without
  // the endpoint becoming an account-enumeration oracle to the caller.
  await recordAudit({
    req,
    action: 'auth.forgot_password',
    entityType: 'User',
    entityId: result.userId ?? undefined,
  })
  // Always 200 with the same body, whether or not the address exists — this
  // endpoint must not be an account-enumeration oracle.
  res.json({
    data: {
      message: 'If an account exists for that address, a reset link is on its way.',
    },
  })
}

export async function resetPassword(req: Request, res: Response): Promise<void> {
  const userId = await authService.resetPassword(req.body.token, req.body.password)
  clearAuthCookies(res)
  await recordAudit({
    req,
    action: 'auth.password_reset',
    entityType: 'User',
    entityId: userId,
  })
  res.json({ data: { message: 'Password updated. Please sign in with your new password.' } })
}

export async function verifyEmail(req: Request, res: Response): Promise<void> {
  const user = await authService.verifyEmail(req.body.token)
  res.json({ data: { user } })
}

export async function resendVerification(req: Request, res: Response): Promise<void> {
  await authService.resendVerification(req.body.email)
  res.json({
    data: { message: 'If that address needs verifying, a new link is on its way.' },
  })
}

export async function changePassword(req: Request, res: Response): Promise<void> {
  // Keep the caller signed in on this device; end every other session.
  await authService.changePassword(
    req.user!.id,
    req.body.currentPassword,
    req.body.newPassword,
    req.sessionId,
  )
  await recordAudit({
    req,
    action: 'auth.password_changed',
    entityType: 'User',
    entityId: req.user!.id,
  })
  res.json({
    data: { message: 'Password changed. All other sessions have been signed out.' },
  })
}

/* ─── Google OAuth ──────────────────────────────────────────────────────── */

/**
 * Short-lived cookies carrying state across the redirect to Google.
 *
 * Not the session cookies: they are ten minutes long and cleared the moment the
 * flow completes, either way.
 */
const OAUTH_NONCE_COOKIE = 'c4t_oauth_nonce'
const OAUTH_ROLE_COOKIE = 'c4t_oauth_role'
/**
 * Ties the one-time handoff code to this browser (lib/oauth/handoff.ts). The
 * web app's /auth/google/complete reads it, presents it with the code, and
 * deletes it. Mirrors web/src/app/auth/google/complete/route.ts.
 */
const OAUTH_HANDOFF_COOKIE = 'c4t_oauth_handoff'

function oauthCookieOptions() {
  return {
    httpOnly: true,
    secure: env.COOKIE_SECURE || isProduction,
    /**
     * `lax` is required, not incidental. Google's callback is a top-level
     * cross-site GET; `strict` would withhold these cookies on exactly that
     * request and break every sign-in with a state mismatch.
     */
    sameSite: 'lax' as const,
    path: '/',
    maxAge: 10 * 60 * 1000,
    ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {}),
  }
}

/** Where each role lands after a Google sign-in. Mirrors web/lib/api/types.ts. */
const ROLE_HOME: Record<string, string> = {
  ADMIN: '/app/admin',
  SUB_ADMIN: '/app/admin',
  CUSTOMER: '/app/customer',
  TESTER: '/app/tester',
  USER: '/app',
}

/**
 * GET /v1/auth/google — start the flow.
 *
 * `?role=customer|tester` says what to create if this turns out to be a new
 * account; `?next=` is the post-login destination. The role rides in a cookie
 * rather than in `state` because `state` is signed but readable, and it is not
 * worth publishing in a URL that lands in Google's request logs.
 *
 * `?intent=login|register` (default `register`) rides in `state` instead,
 * since the callback needs it AFTER the redirect through Google, where the
 * OAuth cookies below are still available but a caller-supplied query param
 * would not be — `state` is the one thing Google hands back unmodified.
 */
export function googleStart(req: Request, res: Response): void {
  if (!googleOAuthEnabled) {
    throw new ServiceUnavailableError('Google sign-in is not configured on this deployment')
  }

  const role = req.query.role === 'tester' ? Role.TESTER : Role.CUSTOMER
  const next = typeof req.query.next === 'string' ? req.query.next : undefined
  const intent = req.query.intent === 'login' ? 'login' : 'register'

  const { state, nonce } = createState(next, intent)
  res.cookie(OAUTH_NONCE_COOKIE, nonce, oauthCookieOptions())
  res.cookie(OAUTH_ROLE_COOKIE, role, oauthCookieOptions())
  res.redirect(buildAuthorizationUrl(state))
}

/**
 * GET /v1/auth/google/callback — Google sends the user back here.
 *
 * REDIRECTS, NEVER RETURNS JSON. This is a top-level browser navigation, so the
 * only useful outcomes are "signed in, here is your page" and "that failed, here
 * is the sign-in screen with a reason". Failures go to /login with a short
 * `?error=` code the web app maps to a sentence — the same channel the password
 * form already uses.
 */
export async function googleCallback(req: Request, res: Response): Promise<void> {
  const failTo = (reason: string) =>
    res.redirect(`${env.WEB_PUBLIC_URL}/login?error=${encodeURIComponent(reason)}`)

  if (!googleOAuthEnabled) return failTo('google_unavailable')

  const nonce = req.cookies?.[OAUTH_NONCE_COOKIE] as string | undefined
  const roleCookie = req.cookies?.[OAUTH_ROLE_COOKIE] as string | undefined

  // Whatever happens below, this flow is finished with them.
  res.clearCookie(OAUTH_NONCE_COOKIE, oauthCookieOptions())
  res.clearCookie(OAUTH_ROLE_COOKIE, oauthCookieOptions())

  // The user pressed Cancel on Google's consent screen. Not worth an error
  // message — return them to a clean sign-in page.
  if (typeof req.query.error === 'string') {
    return res.redirect(`${env.WEB_PUBLIC_URL}/login`)
  }

  const code = typeof req.query.code === 'string' ? req.query.code : undefined
  const state = typeof req.query.state === 'string' ? req.query.state : undefined
  if (!code || !state) return failTo('google_failed')

  let payload: { next?: string; intent?: 'login' | 'register' }
  try {
    payload = verifyState(state, nonce)
  } catch {
    return failTo('google_state')
  }

  try {
    const identity = await exchangeCodeForIdentity(code)

    /**
     * A visitor who clicked "Continue with Google" on /login is expecting to
     * reach an account that already exists — silently registering one for an
     * identity nobody recognises would create it without the "I accept the
     * Terms of Use" step /register requires, and without the visitor ever
     * having chosen customer vs tester. Send them to /register instead, with
     * their Google email pre-filled, so creating the account is a deliberate
     * next step rather than a side effect of picking an account on Google's
     * consent screen. /register's own Google button is unaffected — it
     * passes `intent=register` (the default), which skips this gate.
     */
    if (payload.intent === 'login' && !(await authService.googleIdentityExists(identity))) {
      return res.redirect(
        `${env.WEB_PUBLIC_URL}/register?error=google_no_account&email=${encodeURIComponent(identity.email)}`,
      )
    }

    const signUpRole = roleCookie === Role.TESTER ? Role.TESTER : Role.CUSTOMER

    const { user, tokens, created } = await authService.signInWithGoogle(
      identity,
      signUpRole,
      requestContext(req),
    )

    /**
     * If the caller was already signed in when they clicked "Continue with
     * Google", the new session replaces the one this browser held. Without
     * this step that row would stay valid in the database (and listed under
     * "where you're signed in"): the browser stops sending its cookie, but
     * anyone who captured it could keep using it. We can't tell who started
     * the flow from the OAuth state alone, so we look at the access cookie.
     *
     * That one session only, named by the signed `sid`, and the same account
     * included. This used to end every session of the previous account, on
     * every device, and none at all when the account was the same.
     */
    const existingAccess = req.cookies?.[ACCESS_COOKIE]
    if (existingAccess) {
      try {
        const claims = verifyAccessToken(existingAccess)
        if (claims.sid !== tokens.sessionId) {
          const result = await prisma.session.updateMany({
            where: { id: claims.sid, userId: claims.sub, revokedAt: null },
            data: { revokedAt: new Date(), revokedReason: 'session_swap' },
          })
          if (result.count > 0 && claims.sub !== user.id) {
            await recordAudit({
              req,
              action: 'auth.session_replaced_by_google',
              entityType: 'User',
              entityId: claims.sub,
              after: { replacedBy: user.id, sessionsRevoked: result.count },
            })
          }
        }
      } catch {
        // A stale or tampered cookie should not abort the new sign-in.
      }
    }

    await recordAudit({
      req,
      action: created ? 'auth.google_register' : 'auth.google_login',
      entityType: 'User',
      entityId: user.id,
    })

    /**
     * `next` was signed into the state, so it cannot have been altered in
     * transit — but it was still user-supplied when the flow began. Only an
     * absolute same-origin path passes; anything else is an open redirect
     * waiting to be used for phishing.
     */
    let target =
      payload.next && payload.next.startsWith('/') && !payload.next.startsWith('//')
        ? payload.next
        : (ROLE_HOME[user.role] ?? '/app')

    /**
     * Say so when the role they picked is not the role they got.
     *
     * `signInWithGoogle` only honours `signUpRole` for an account it CREATES.
     * An identity that already exists — or a local account on the same
     * verified address — signs into that account, whichever role it holds.
     * That is correct, and one email cannot be two accounts, but doing it
     * silently means choosing "sign up as a tester" and landing in a customer
     * portal with nothing to explain the difference.
     *
     * Only on a genuine mismatch, and never on a fresh registration, where
     * `created` is true and the role is exactly what was asked for.
     */
    if (!created && user.role !== signUpRole) {
      const sep = target.includes('?') ? '&' : '?'
      target = `${target}${sep}notice=google-existing-account&had=${encodeURIComponent(user.role)}`
    }

    /**
     * NOT `setAuthCookies(res, tokens)` + a straight redirect. This response
     * is served from THIS API's own origin — a cookie set on it can never be
     * visible to the web app's origin, which is where the browser is about
     * to be sent and where every subsequent page load actually checks for a
     * session. See lib/oauth/handoff.ts for the full reasoning. The web app
     * exchanges this code for the same tokens server-to-server and sets its
     * own cookies from that response, exactly like password login does.
     */
    const handoff = createHandoff(tokens)
    res.cookie(OAUTH_HANDOFF_COOKIE, handoff.binding, {
      ...oauthCookieOptions(),
      maxAge: HANDOFF_TTL_MS,
    })
    const completeUrl = new URL('/auth/google/complete', env.WEB_PUBLIC_URL)
    completeUrl.searchParams.set('code', handoff.code)
    completeUrl.searchParams.set('target', target)
    res.redirect(completeUrl.toString())
  } catch (error) {
    const reason =
      error instanceof AppError && error.code === 'GOOGLE_EMAIL_UNVERIFIED'
        ? 'google_unverified'
        : error instanceof ForbiddenError
          ? 'account_unavailable'
          : error instanceof UnauthorizedError
            ? 'google_rejected'
            : 'google_failed'
    return failTo(reason)
  }
}

/**
 * POST /v1/auth/google/exchange — the web app's server calls this, not the
 * browser. It redeems the one-time code `googleCallback` minted (see
 * lib/oauth/handoff.ts) for the same tokens a password login would have
 * produced, in the exact same response shape `login` uses below, so the web
 * app's existing cookie-bridging code needs no special case for "this one
 * came from Google."
 */
export function googleExchange(req: Request, res: Response): void {
  const code = req.body.code as string
  const binding = req.body.binding as string | undefined
  const tokens = consumeHandoff(code, binding)
  if (!tokens) throw new UnauthorizedError('This sign-in link has expired or was already used')

  setAuthCookies(res, tokens)
  res.json({ data: { accessToken: tokens.accessToken } })
}
