/**
 * Run with `npx tsx --test tests/round12-hrweb.test.tsx`.
 *
 * Round 12: a sole HR administrator's own leave, and claims the public site
 * must not make.
 */
import { api, renderPage, stub } from './page-harness'
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'

// next.config's image hosts are not loaded under node; a plain <img> will do.
stub('next/image', {
  __esModule: true,
  default: ({ src, alt }: { src: string; alt: string }) => <img src={src} alt={alt} />,
})

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const NOTE =
  /You can approve or cancel your own leave because there is no other active HR administrator/

beforeEach(() => api.reset())

const leave = (employeeId: string) => ({
  id: `r-${employeeId}`,
  startDate: '2027-03-01T00:00:00.000Z',
  endDate: '2027-03-02T00:00:00.000Z',
  days: 2,
  reason: null,
  status: 'PENDING',
  decidedAt: null,
  createdAt: '2027-01-02T00:00:00.000Z',
  leaveType: { id: 't1', name: 'Casual' },
  decidedBy: null,
  employee: { id: employeeId, firstName: 'Hana', lastName: 'Ress', employeeCode: 'E1' },
})

// The harness signs in HR administrator `hr1`.
async function leavesList(rows: unknown[]) {
  api.page('hrms/leaves/all', rows, rows.length)
  const { default: Page } = await import('@/app/hrms/admin/leaves/page')
  return renderPage(Page({ searchParams: Promise.resolve({}) }))
}

test('the Leaves list: a sole administrator can approve, not reject, their own request', async () => {
  api.reply('hrms/leaves/own-approval', { allowed: true })
  const html = await leavesList([leave('hr1')])
  assert.match(text(html), NOTE)
  assert.match(html, /name="status" value="APPROVED"/)
  assert.doesNotMatch(html, /name="status" value="REJECTED"/)
})

test('the Leaves list: with a second administrator, or no answer, nothing is offered', async () => {
  for (const allowed of [false, undefined]) {
    api.reset()
    if (allowed !== undefined) api.reply('hrms/leaves/own-approval', { allowed })
    const html = await leavesList([leave('hr1')])
    assert.doesNotMatch(text(html), NOTE)
    assert.doesNotMatch(html, /name="status"/)
  }
})

test('the Leaves list: somebody else’s request keeps both buttons and no note', async () => {
  api.reply('hrms/leaves/own-approval', { allowed: true })
  const html = await leavesList([leave('e2')])
  assert.doesNotMatch(text(html), NOTE)
  assert.match(html, /value="APPROVED"/)
  assert.match(html, /value="REJECTED"/)
})

test('the administrator’s own record offers the same', async () => {
  const { LeavesTab } = await import('@/app/hrms/admin/[id]/LeavesTab')
  const tab = async (allowed: boolean) => {
    api.reply('hrms/employees/hr1/leaves/balances', [])
    api.reply('hrms/employees/hr1/leaves/requests', [leave('hr1')])
    api.reply('hrms/leaves/own-approval', { allowed })
    return renderPage(
      LeavesTab({
        employeeId: 'hr1',
        detailPath: '/admin/hr1',
        financialYear: '2026-2027',
        canDecide: false,
      }),
    )
  }
  const sole = await tab(true)
  assert.match(text(sole), NOTE)
  assert.match(sole, /value="APPROVED"/)
  assert.doesNotMatch(sole, /value="REJECTED"/)

  const second = await tab(false)
  assert.doesNotMatch(text(second), NOTE)
  assert.doesNotMatch(second, /name="status"/)
})

test('the public site offers no SSO, SAML or document that does not exist', async () => {
  const pages = [
    await import('@/app/(marketing)/pricing/page'),
    await import('@/app/(marketing)/platform/page'),
    await import('@/app/(marketing)/company/trust/page'),
  ]
  const { ROUTES } = await import('@/lib/seo/routes')
  const html = (await Promise.all(pages.map((page) => renderPage(<page.default />)))).join('\n')
  const shown = `${html}\n${JSON.stringify(ROUTES)}`
  for (const claim of [
    /\bSSO\b/,
    /\bSAML\b/,
    /on request/i,
    /security documentation|compliance documentation/i,
    /whitepaper|penetration test summary|sub-processor list|business continuity|insurance cert/i,
  ])
    assert.doesNotMatch(shown, claim)
  assert.match(html, /Role-based access control/, 'the lists themselves still render')
})

test('no link to the accessibility statement, whose page says only that it is pending', async () => {
  const { MarketingShell } = await import('@/components/sections/MarketingShell')
  const shell = await renderPage(<MarketingShell>page</MarketingShell>)
  assert.ok(shell.includes('href="/legal/privacy"'), 'the footer still renders')
  assert.ok(!shell.includes('/legal/accessibility-statement'))

  const { default: LegalPage } = await import('@/app/(marketing)/legal/[slug]/page')
  for (const slug of ['cookies', 'accessibility-statement']) {
    const html = text(await renderPage(LegalPage({ params: Promise.resolve({ slug }) })))
    assert.match(html, /design pending/)
    assert.doesNotMatch(html, /how to control them|conformance level|written and waiting/)
  }
})
