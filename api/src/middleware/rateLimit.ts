import type { Request } from 'express'
import rateLimit from 'express-rate-limit'
import { env } from '../config/env.js'
import { clientAddress } from '../lib/http.js'

const shared = {
  standardHeaders: 'draft-7' as const,
  legacyHeaders: false,
  message: {
    error: { code: 'TOO_MANY_REQUESTS', message: 'Too many requests. Please try again shortly.' },
  },
}

/**
 * Broad limit applied to the whole API, per caller.
 *
 * `clientAddress`, not the default `req.ip`, for the same reason the auth
 * limiters below use it — and this one was missed when they were fixed.
 * Almost every request here arrives through the web tier's server-to-server
 * relay, so `req.ip` was that server's own loopback address for every visitor
 * alike: a single shared budget for the entire platform rather than one per
 * person.
 *
 * It showed up as the platform breaking under ordinary use. One admin project
 * page makes twelve API calls, so roughly twenty-five page views — across
 * everybody, not each — exhausted the window, and the 429 surfaced in the
 * browser as "Something broke on our side."
 */
export const globalLimiter = rateLimit({
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  max: env.RATE_LIMIT_MAX,
  keyGenerator: (req) => clientAddress(req),
  ...shared,
})

/**
 * Per-IP ceiling on credential attempts, applied FIRST on the auth routes.
 *
 * Without this, an attacker holding a single valid (email, password) pair from
 * a breach could fire `${RATE_LIMIT_MAX}` successful logins per window from one
 * IP with no consequence — the per-account limit further down is the right
 * control for "wrong password against one account" but is irrelevant when the
 * attempts succeed.
 *
 * Capping at the same value as the per-account limit keeps a single host within
 * the same budget whether the attacker is targeting one account or many.
 *
 * `clientAddress`, not raw `req.ip`: every one of these routes is reached
 * through the web app's own server-to-server relay (see `clientAddress`'s
 * doc comment), so `req.ip` was this web server's own loopback address for
 * every visitor alike — one shared budget for the entire platform's logins,
 * not one per person. Verified directly: 20 different people, each
 * attempting to sign in exactly once with no repeats, exhausted it together,
 * and the 21st — regardless of who they were or whether their credentials
 * were even correct — got a flat 429.
 */
export const authIpLimiter = rateLimit({
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  max: env.AUTH_RATE_LIMIT_MAX,
  keyGenerator: (req) => clientAddress(req),
  ...shared,
})

/**
 * Tight limit for credential endpoints, keyed on IP + email. Applied AFTER
 * the per-IP limit so a single host cannot blanket the same address from
 * many emails and burn the victim's account.
 *
 * Failures and successes both count. The previous `skipSuccessfulRequests:
 * true` left a brute-force surface against stolen credentials — a successful
 * login was free as long as the email-and-IP pair was within budget.
 *
 * `clientAddress`, not raw `req.ip` — see `authIpLimiter` just above for why.
 */
export const authLimiter = rateLimit({
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  max: env.AUTH_RATE_LIMIT_MAX,
  keyGenerator: (req) => {
    // req.body is `any`; narrow it explicitly rather than trusting the shape.
    const body: unknown = req.body
    const email =
      typeof body === 'object' && body !== null && 'email' in body && typeof body.email === 'string'
        ? body.email.toLowerCase()
        : ''
    return `${clientAddress(req)}:${email}`
  },
  ...shared,
})

/**
 * Team invitations send email and create accounts: 60 an hour per inviter,
 * enough to bring a whole team on board, not enough to spray addresses.
 * Keyed on the signed-in user, like `uploadLimiter` below.
 */
export const inviteLimiter = rateLimit({
  windowMs: 60 * 60_000,
  max: 60,
  keyGenerator: (req) => (req.user ? `user:${req.user.id}` : clientAddress(req)),
  ...shared,
})

/**
 * Uploads are expensive; presign requests get their own budget.
 *
 * Keyed on the signed-in user (the route runs `authenticate` first), not the
 * address: uploads are relayed by the web server, so an address key made one
 * bucket for every uploader on the platform.
 */
export const uploadLimiter = rateLimit({
  windowMs: 60_000,
  max: 30,
  keyGenerator: (req) => (req.user ? `user:${req.user.id}` : clientAddress(req)),
  ...shared,
})

/**
 * HRMS's own auth limiters — separate instances (separate token buckets)
 * from authIpLimiter/authLimiter above, deliberately. HRMS is a fully
 * separate identity domain; sharing a bucket would mean a flood against
 * platform login could lock out a legitimate HR login from the same office
 * network, and vice versa.
 */
export const hrAuthIpLimiter = rateLimit({
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  max: env.AUTH_RATE_LIMIT_MAX,
  keyGenerator: (req) => clientAddress(req),
  ...shared,
})

export const hrAuthLimiter = rateLimit({
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  max: env.AUTH_RATE_LIMIT_MAX,
  keyGenerator: (req) => {
    const body: unknown = req.body
    const email =
      typeof body === 'object' && body !== null && 'email' in body && typeof body.email === 'string'
        ? body.email.toLowerCase()
        : ''
    return `${clientAddress(req)}:${email}`
  },
  ...shared,
})

/**
 * The bank-details reveal endpoint requires the caller's own password, so it
 * is exactly the kind of thing a stolen session token would try to brute-
 * force. Keyed on the caller's user id (the route sits behind `authenticate`,
 * so `req.user` is always set) rather than IP — the threat here is one
 * compromised admin session guessing its own owner's password, which an IP
 * key would not usefully constrain any tighter than this already does.
 */
export const paymentRevealLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => req.user?.id ?? req.ip ?? 'unknown',
  ...shared,
})

/**
 * Wrong current passwords on change-password: 10 per 15 minutes per user, the
 * same budget as the bank-details reveal (owner decision, round 9 question 16).
 * A live session, borrowed or stolen, could otherwise guess at the global rate,
 * and these misses do not count toward the sign-in lock (nor should they: a
 * guesser must not be able to lock the owner out). Only a wrong password (401)
 * spends the budget; a change that goes through or a too-weak new password
 * does not. The HRMS change-password has the same budget, per employee (owner
 * decision, round 9 question 44), and the two other HRMS password step-ups (an
 * admin's PAN and bank reveal, an employee's own bank and PAN change) spend the
 * same one: a live session guessing the password is the same threat there.
 */
const wrongPasswordLimiter = (key: (req: Request) => string) =>
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    keyGenerator: key,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (_req, res) => res.statusCode !== 401,
    ...shared,
    message: {
      error: {
        code: 'TOO_MANY_REQUESTS',
        message: 'Too many wrong passwords. Try again in 15 minutes.',
      },
    },
  })

export const changePasswordLimiter = wrongPasswordLimiter((req) => `user:${req.user!.id}`)
export const hrChangePasswordLimiter = wrongPasswordLimiter((req) => `hr:${req.hrEmployee!.id}`)

/**
 * The public lead form.
 *
 * ⚠ THIS IS THE ONLY UNAUTHENTICATED WRITE ON THE API, so it is the only one an
 * anonymous attacker can use to create rows. `globalLimiter` allows 300 requests
 * per window across the whole API, which is far too generous for a form a human
 * submits once.
 *
 * Five per hour per IP is roughly "a genuine visitor who mistyped their email a
 * few times" and nowhere near enough to be worth scripting. `skipFailedRequests`
 * is deliberately NOT set: a validation failure still costs a database round trip
 * and is exactly what a probing script generates.
 */
/**
 * New accounts: 5 an hour per visitor address. Only sign-ups that succeed
 * count, so someone fixing a typo or a taken address is not locked out;
 * `authIpLimiter` already caps attempts of every kind.
 */
export const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  skipFailedRequests: true,
  keyGenerator: (req) => clientAddress(req),
  ...shared,
})

export const leadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  /**
   * Key on the VISITOR, not on whoever delivered the request.
   *
   * The marketing form submits through a Next.js server action, so every
   * enquiry reaches this service from the web server's own address. The
   * default key is `req.ip`, which made all of them one bucket: five people
   * filling in the form in the same hour was enough to start refusing the
   * sixth, whoever they were. Measured, not assumed — five distinct
   * submissions counted `remaining` down to zero and the sixth got a 429.
   *
   * The web action forwards the visitor's address in `x-c4t-client-ip`. It is
   * read only as a rate-limit key and for abuse triage, never for
   * authorisation, and it falls back to `req.ip` so a direct caller — which
   * is what this limiter was written to stop — is still keyed on itself.
   */
  keyGenerator: (req) => clientAddress(req),
  ...shared,
})
