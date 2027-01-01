/**
 * Run with `npx tsx --test tests/round10-notify.test.ts`.
 *
 * Round 10, notifications lane.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

test('following the List-Unsubscribe address with GET changes nothing and asks first', async () => {
  const calls: string[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = ((input: Parameters<typeof fetch>[0]) => {
    calls.push(String(input))
    return Promise.resolve(new Response('{}', { status: 200 }))
  }) as typeof fetch
  try {
    const { GET } = await import('@/app/api/email/unsubscribe/route')
    const response = await GET(
      new Request('http://localhost:3000/api/email/unsubscribe?token=abc.def'),
    )
    // A link scanner fetching the header URL must not turn anyone's email off.
    assert.deepEqual(calls, [])
    assert.equal(response.status, 303)
    const location = new URL(response.headers.get('location') ?? '')
    assert.equal(location.pathname, '/email-preferences')
    assert.equal(location.searchParams.get('token'), 'abc.def')
    // No state: the page shows the "Turn emails off" button rather than saying it is done.
    assert.equal(location.searchParams.get('state'), null)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the one-click POST still turns email off', async () => {
  const calls: { url: string; method?: string }[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = ((...[input, init]: Parameters<typeof fetch>) => {
    calls.push({ url: String(input), method: init?.method })
    return Promise.resolve(new Response('{}', { status: 200 }))
  }) as typeof fetch
  try {
    const { POST } = await import('@/app/api/email/unsubscribe/route')
    const response = await POST(
      new Request('http://localhost:3000/api/email/unsubscribe?token=abc.def', { method: 'POST' }),
    )
    assert.equal(response.status, 200)
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.method, 'POST')
    assert.match(calls[0]?.url ?? '', /\/v1\/notifications\/unsubscribe\?token=abc\.def$/)
  } finally {
    globalThis.fetch = realFetch
  }
})
