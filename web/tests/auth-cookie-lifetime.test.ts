/**
 * Run with `npx tsx --test tests/auth-cookie-lifetime.test.ts`.
 *
 * The API writes the refresh cookie with `Expires` and no `Max-Age`. Sign-in,
 * Google sign-in and every silent renewal copy it onto this site through
 * `parseSetCookie` + `authCookieOptions`; the copy must keep that lifetime, or
 * it becomes a browser-session cookie and closing the browser signs the
 * person out.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { authCookieOptions, parseSetCookie } from '@/lib/auth/set-cookie'

/**
 * The header Express sends for the API's refresh cookie, as captured from
 * `res.cookie('c4t_refresh', …, { httpOnly, path: '/v1/auth', expires })`.
 */
function expressRefreshCookie(expires: Date): string {
  return `c4t_refresh=raw-token; Path=/v1/auth; Expires=${expires.toUTCString()}; HttpOnly; SameSite=Lax`
}

test('the refresh cookie keeps the lifetime the API gave it', () => {
  const expires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
  const parsed = parseSetCookie(expressRefreshCookie(expires))
  assert.ok(parsed)
  const options = authCookieOptions(parsed, false)
  assert.ok(options.expires instanceof Date, 'stored with no lifetime: a browser-session cookie')
  // Expires carries whole seconds.
  assert.equal(options.expires.getTime(), Math.floor(expires.getTime() / 1000) * 1000)
})

test('Max-Age still wins when both are sent', () => {
  const parsed = parseSetCookie(
    'c4t_access=t; Path=/; Max-Age=900; Expires=Thu, 01 Jan 2099 00:00:00 GMT; HttpOnly',
  )
  assert.ok(parsed)
  const options = authCookieOptions(parsed, false)
  assert.equal(options.maxAge, 900)
  assert.equal(options.expires, undefined)
})
