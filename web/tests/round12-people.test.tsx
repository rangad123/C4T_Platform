/**
 * Run with `npx tsx --test tests/round12-people.test.tsx`. Round 12, people
 * lane: who reaches the Catalog page, the payout form's IFSC field, and what a
 * signed-in visitor sees after confirming their email.
 */
import { api, redirectOf, renderPage, stub, viewer } from './page-harness'
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { redirect } from 'next/navigation'
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime'

let signedIn = true
const holds = (user: typeof viewer, code: string) =>
  user.role === 'ADMIN' || (user.role === 'SUB_ADMIN' && user.permissions.includes(code))
// The real gates, over the harness's viewer: its own stub lets everyone through.
stub('@/lib/auth/session', {
  getUser: async () => (signedIn ? viewer : null),
  requireUser: async () => viewer,
  requireRole: async () => viewer,
  requirePermission: async (code: string) =>
    holds(viewer, code) ? viewer : redirect('/app/admin'),
  hasPermission: holds,
})
stub('next/headers', {
  cookies: async () => ({ toString: () => '' }),
  headers: async () => new Headers(),
})
globalThis.fetch = (async () => Response.json({ data: {} })) as typeof fetch

beforeEach(() => {
  api.reset()
  signedIn = true
  viewer.role = 'SUB_ADMIN'
  viewer.permissions = []
})

const LISTS = [
  'brands',
  'deviceModels',
  'operatingSystems',
  'browsers',
  'networks',
  'skillCategories',
  'professions',
  'industries',
  'heardAboutSources',
]

test('catalog: whoever may edit the lists may open the page and finds it in the menu', async () => {
  const { default: Page } = await import('@/app/app/admin/catalog/page')
  const { default: Layout } = await import('@/app/app/admin/layout')
  api.reply('catalog', Object.fromEntries(LISTS.map((name) => [name, []])))
  const page = () => Page({ searchParams: Promise.resolve({}) })
  const menu = async () =>
    renderPage(
      <PathnameContext.Provider value="/app/admin">
        {await Layout({ children: null })}
      </PathnameContext.Provider>,
    )

  for (const code of ['catalog.write', 'tester.read']) {
    viewer.permissions = [code]
    assert.match(await renderPage(page()), /browser catalog/)
    assert.match(await menu(), /\/app\/admin\/catalog/)
  }
  viewer.permissions = ['project.read']
  assert.equal(await redirectOf(page), '/app/admin')
  assert.doesNotMatch(await menu(), /\/app\/admin\/catalog/)
})

test('payout details: the IFSC code is a required field of an Indian bank account only', async () => {
  const { PaymentMethodFields } = await import('@/components/tester/PaymentMethodFields')
  const form = (type: 'IND_BANK_ACCOUNT' | 'NON_IND_BANK_ACCOUNT') =>
    renderPage(
      <PaymentMethodFields defaultPaymentType={type} typeOptions={[]} countryField={null} />,
    )
  const input = /<input[^>]*name="ifscCode"[^>]*>/.exec(await form('IND_BANK_ACCOUNT'))?.[0]
  assert.match(input ?? '', /required/)
  assert.doesNotMatch(await form('NON_IND_BANK_ACCOUNT'), /ifscCode/)
})

test('confirming an email tells a signed-in visitor too', async () => {
  const { verifyEmailAction } = await import('@/lib/auth/actions')
  const { default: Page } = await import('@/app/(marketing)/verify-email/page')
  const form = new FormData()
  form.set('token', 'tok')

  const target = await redirectOf(() => verifyEmailAction(form))
  assert.equal(target, '/verify-email?verified=1')
  const searchParams = Promise.resolve(
    Object.fromEntries(new URL(target, 'http://web.test').searchParams),
  )
  const html = await renderPage(Page({ searchParams }))
  assert.match(html, /Your email is verified/)
  assert.match(html, /href="\/app"/)
  assert.doesNotMatch(html, /expects a verification link/)

  signedIn = false
  assert.equal(await redirectOf(() => verifyEmailAction(form)), '/login?notice=email_verified')
})
