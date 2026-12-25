/**
 * Run with `npx tsx --test tests/round9-hrms.test.tsx`.
 *
 * Round 9, pages lane: HRMS forms and pages that crashed or misreported.
 */
import { api, redirectOf, renderPage, stub } from './page-harness'
import { ApiError } from '@/lib/api/types'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

// The reset form posts with the visitor's headers, read from the request.
stub('@/lib/auth/request-context', { currentAuthHeaders: async () => ({}) })

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const refuse = (status: number, message: string) => () => {
  throw new ApiError(status, { error: { code: 'X', message } } as never)
}

beforeEach(() => api.reset())

test('CRM lead: a refused save comes back to the lead, not to a broken address', async () => {
  const { updateLead, changeLeadStatus } = await import('@/app/hrms/crm/leads/[id]/actions')
  const form = new FormData()
  form.set('companyName', 'Acme')
  form.set('gstin', 'bad')
  api.write = refuse(422, 'Validation failed')
  assert.equal(await redirectOf(() => updateLead('lead1', form)), '/crm/leads/lead1?error=rejected')
  api.write = refuse(409, 'That lead is archived')
  assert.equal(
    await redirectOf(() => changeLeadStatus('lead1', form)),
    '/crm/leads/lead1?notice=refused&reason=That%20lead%20is%20archived',
  )
})

test('reset password: a password that breaks the rule is not "this link is invalid"', async () => {
  const { hrResetPasswordAction } = await import('@/lib/hrms/hr-password-actions')
  const real = globalThis.fetch
  const answer = (status: number, body: unknown) =>
    (async () => new Response(JSON.stringify(body), { status })) as typeof fetch
  const form = new FormData()
  form.set('token', 'a-token-from-the-email')
  form.set('password', 'correcthorsebattery')
  form.set('confirmPassword', 'correcthorsebattery')
  try {
    globalThis.fetch = answer(422, {
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Validation failed',
        details: [{ field: 'password', message: 'Include an uppercase letter', code: 'custom' }],
      },
    })
    assert.deepEqual(await hrResetPasswordAction({}, form), {
      error: 'weak',
      detail: 'Include an uppercase letter',
    })
    globalThis.fetch = answer(400, { error: { code: 'BAD_REQUEST', message: 'Invalid link' } })
    assert.deepEqual(await hrResetPasswordAction({}, form), { error: 'invalid' })
  } finally {
    globalThis.fetch = real
  }
})

test('salary tab: a failed read is not "no salary structure", and offers no zero-filled form', async () => {
  const { SalaryTab } = await import('@/app/hrms/admin/[id]/SalaryTab')
  const props = { employeeId: 'e1', detailPath: '/admin/e1', financialYear: '2026-2027' }
  api.reply('hrms/employees/e1/old-salaries', [])
  api.reply('hrms/employees/e1/monthly-incentives', [])

  const failed = text(await renderPage(SalaryTab({ ...props, editing: 'salary-structure' })))
  assert.match(failed, /The salary structure could not be loaded/)
  assert.doesNotMatch(failed, /No salary structure for this year/)
  assert.doesNotMatch(failed, /Set up/)

  api.reply('hrms/employees/e1/salary-structure', null)
  const none = text(await renderPage(SalaryTab({ ...props, editing: undefined })))
  assert.match(none, /No salary structure for this year/)
  assert.match(none, /Set up/)
})
