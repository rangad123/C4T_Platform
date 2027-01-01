/**
 * Run with `npx tsx --test tests/auth-forms.test.ts`.
 *
 * The password-reset and sign-up Server Actions, with the API replaced by a
 * stubbed `fetch`.
 */
import { redirectOf } from './page-harness'
import Module from 'node:module'
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'

const req = Module.createRequire(__filename)
function stub(specifier: string, exports: Record<string, unknown>) {
  const filename = req.resolve(specifier)
  req.cache[filename] = { id: filename, filename, loaded: true, exports } as never
}
stub('@/lib/auth/request-context', { currentAuthHeaders: async () => ({}) })
stub('@/lib/auth/cookie-bridge', { bridgeApiCookies: async () => {}, clearSessionCookies() {} })
// A successful reset deletes this browser's session cookies (the store the stub above receives).
stub('next/headers', { cookies: async () => ({}) })

let sent: { url: string; body: Record<string, unknown> }[] = []
let reply: () => Response = () => Response.json({ data: {} })
globalThis.fetch = (async (url: URL | string, init?: Parameters<typeof fetch>[1]) => {
  sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) })
  return reply()
}) as typeof fetch

beforeEach(() => {
  sent = []
  reply = () => Response.json({ data: {} })
})

function form(fields: Record<string, string>): FormData {
  const data = new FormData()
  for (const [key, value] of Object.entries(fields)) data.set(key, value)
  return data
}

test('a reset sets the password exactly as typed, spaces included', async () => {
  const { resetPasswordAction } = await import('@/lib/auth/actions')
  const typed = ' Spaced Pass!2027 '
  const target = await redirectOf(() =>
    resetPasswordAction(form({ token: 'tok', password: typed, confirmPassword: typed })),
  )
  assert.equal(target, '/login?notice=password_reset')
  assert.equal(sent[0]?.body.password, typed)
})

test('a password the API refuses says so, instead of asking for a new link', async () => {
  const { resetPasswordAction } = await import('@/lib/auth/actions')
  reply = () =>
    Response.json(
      { error: { code: 'VALIDATION_ERROR', message: 'Invalid', details: [] } },
      { status: 422 },
    )
  const target = await redirectOf(() =>
    resetPasswordAction(
      form({ token: 'tok', password: 'nosymbolsHere1', confirmPassword: 'nosymbolsHere1' }),
    ),
  )
  assert.equal(target, '/reset-password?token=tok&error=weak')
})

test('a tripped honeypot lands where a real sign-up would, and creates nothing', async () => {
  const { registerAction } = await import('@/lib/auth/register-actions')
  const fields = {
    role: 'customer',
    email: 'bot@example.com',
    firstName: 'Bot',
    password: 'Signup Pass!2027',
    confirmPassword: 'Signup Pass!2027',
    organisationName: 'Bot Org',
    acceptedTerms: 'on',
  }
  reply = () => Response.json({ data: { user: { role: 'CUSTOMER' } } }, { status: 201 })
  const real = await redirectOf(() => registerAction(form(fields)))
  assert.equal(sent.length, 1)

  sent = []
  const bot = await redirectOf(() => registerAction(form({ ...fields, honeypot: 'filled' })))
  assert.equal(sent.length, 0)
  assert.equal(bot, real)
})

const tooMany = () =>
  Response.json(
    { error: { code: 'TOO_MANY_REQUESTS', message: 'Too many requests.' } },
    { status: 429 },
  )

test('a refused reset-link request does not say the link is on its way', async () => {
  const { forgotPasswordAction } = await import('@/lib/auth/actions')
  reply = tooMany
  const target = await redirectOf(() => forgotPasswordAction(form({ email: 'a@example.com' })))
  assert.equal(target, '/forgot-password?error=too_many&email=a%40example.com')
})

test('a reset refused by the attempt limit does not send for a new link', async () => {
  const { resetPasswordAction } = await import('@/lib/auth/actions')
  reply = tooMany
  const password = 'Good Pass!2027x'
  const target = await redirectOf(() =>
    resetPasswordAction(form({ token: 'tok', password, confirmPassword: password })),
  )
  assert.equal(target, '/reset-password?token=tok&error=too_many')
})

test('the sign-in pages name the attempt limit', async () => {
  const { renderPage } = await import('./page-harness')
  const { default: RegisterForm } = await import('@/app/(marketing)/register/form')
  const { default: ForgotForm } = await import('@/app/(marketing)/forgot-password/form')
  const { default: ResetForm } = await import('@/app/(marketing)/reset-password/form')
  const register = await renderPage(
    RegisterForm({ searchParams: Promise.resolve({ role: 'tester', error: 'too_many_requests' }) }),
  )
  assert.match(register, /Too many sign-ups from this network/)
  const forgot = await renderPage(
    ForgotForm({ searchParams: Promise.resolve({ email: 'a@example.com', error: 'too_many' }) }),
  )
  assert.match(forgot, /No link was sent/)
  assert.doesNotMatch(forgot, /Check your inbox/)
  const reset = await renderPage(
    ResetForm({ searchParams: Promise.resolve({ token: 'tok', error: 'too_many' }) }),
  )
  assert.match(reset, /Your link still works/)
})
