/**
 * Run with `npx tsx --test tests/auth-round10.test.ts`. Round 10, sign-in:
 * what every server-side API call says about the visitor, and the cookies a
 * password reset leaves behind.
 */
import './server-only-stub'
import Module from 'node:module'
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'

const req = Module.createRequire(__filename)
function stub(specifier: string, exports: Record<string, unknown>) {
  const filename = req.resolve(specifier)
  req.cache[filename] = { id: filename, filename, loaded: true, exports } as never
}

/** The request being served: behind nginx, signed in. */
let deleted: string[] = []
const store = {
  get: (name: string) => (name === 'c4t_refresh' ? { name, value: 'r' } : undefined),
  set() {},
  delete(cookie: string | { name: string }) {
    deleted.push(typeof cookie === 'string' ? cookie : cookie.name)
  },
  toString: () => 'c4t_access=a; c4t_refresh=r',
}
stub('next/headers', {
  cookies: async () => store,
  headers: async () =>
    new Headers({ 'x-forwarded-for': '10.9.9.9, 203.0.113.7', 'user-agent': 'Visitor UA' }),
})

let sent: { url: string; headers: Record<string, string> }[] = []
globalThis.fetch = (async (url: URL | string, init?: Parameters<typeof fetch>[1]) => {
  sent.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) } })
  return Response.json({ data: {} })
}) as typeof fetch

/** Where a Server Action redirected to (`redirect()` throws; the digest holds the target). */
async function redirectOf(action: () => Promise<unknown>): Promise<string> {
  try {
    await action()
  } catch (error) {
    const digest = (error as { digest?: unknown }).digest
    if (typeof digest === 'string' && digest.startsWith('NEXT_REDIRECT'))
      return digest.split(';')[2]!
    throw error
  }
  throw new Error('the action did not redirect')
}

beforeEach(() => {
  sent = []
  deleted = []
})

test('a server-side API call carries the visitor, not this server', async () => {
  const { serverFetch, serverFetchPage } = await import('@/lib/api/server')
  await serverFetch('auth/resend-verification', { method: 'POST', body: { email: 'a@b.c' } })
  await serverFetchPage('projects')
  assert.equal(sent.length, 2)
  for (const call of sent) {
    // nginx's own entry, the last one; the first came from the visitor and can say anything.
    assert.equal(call.headers['x-c4t-client-ip'], '203.0.113.7')
    assert.equal(call.headers['user-agent'], 'Visitor UA')
    assert.equal(call.headers.cookie, 'c4t_access=a; c4t_refresh=r')
  }
})

test('a password reset signs this browser out of the session it just ended', async () => {
  const { resetPasswordAction } = await import('@/lib/auth/actions')
  const form = new FormData()
  form.set('token', 'tok')
  form.set('password', 'Good Pass!2027x')
  form.set('confirmPassword', 'Good Pass!2027x')
  const target = await redirectOf(() => resetPasswordAction(form))
  assert.equal(target, '/login?notice=password_reset')
  assert.ok(deleted.includes('c4t_access'), 'the access cookie is deleted')
  assert.ok(deleted.includes('c4t_refresh'), 'the refresh cookie is deleted')
})
