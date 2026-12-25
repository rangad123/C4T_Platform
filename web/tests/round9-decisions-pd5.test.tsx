/**
 * Run with `npx tsx --test tests/round9-decisions-pd5.test.tsx`.
 *
 * Round 9 owner decisions (lane pd5): the announcement expiry read as India
 * time, and the HRMS change-password limit shown as a message.
 */
// The web server runs in UTC on the box; the old code read the expiry in that zone.
process.env.TZ = 'UTC'

import { api, redirectOf, renderPage, viewer } from './page-harness'
import { ApiError } from '@/lib/api/types'
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

beforeEach(() => {
  api.reset()
  viewer.role = 'ADMIN'
})

function captureWrite(): { body: () => Record<string, unknown> } {
  let sent: Record<string, unknown> = {}
  api.write = (_path, options) => {
    sent = options.body as Record<string, unknown>
    return { id: 'a1' }
  }
  return { body: () => sent }
}

test('a new announcement expiring at 18:00 expires at 18:00 India time', async () => {
  const { createAnnouncement } = await import('@/app/app/admin/communication/announcements/actions')
  const write = captureWrite()
  const form = new FormData()
  form.set('title', 'Planned downtime')
  form.set('body', 'The site is down for an hour.')
  form.set('audience', 'ALL')
  form.set('expiresAt', '2027-01-10T18:00')
  await redirectOf(() => createAnnouncement(form))
  assert.equal(write.body().expiresAt, '2027-01-10T12:30:00.000Z')
})

test('editing the expiry reads it as India time too, and blank still clears it', async () => {
  const { updateAnnouncement } = await import('@/app/app/admin/communication/announcements/actions')
  const write = captureWrite()
  const form = new FormData()
  form.set('id', 'a1')
  form.set('title', 'Planned downtime')
  form.set('body', 'The site is down for an hour.')
  form.set('expiresAt', '2027-01-10T18:00')
  await redirectOf(() => updateAnnouncement(form))
  assert.equal(write.body().expiresAt, '2027-01-10T12:30:00.000Z')

  form.set('expiresAt', '')
  await redirectOf(() => updateAnnouncement(form))
  assert.equal(write.body().expiresAt, null)
})

test('the announcement page shows the expiry in India time and fills the form with it', async () => {
  const { default: Page } = await import('@/app/app/admin/communication/announcements/[id]/page')
  api.reply('communication/announcements/a1', {
    id: 'a1',
    title: 'Planned downtime',
    body: 'The site is down for an hour.',
    audience: 'ALL',
    publishedAt: '2027-01-01T04:30:00.000Z',
    expiresAt: '2027-01-10T12:30:00.000Z',
    author: { id: 'u1', firstName: 'Ada', lastName: 'Min' },
  })
  const html = await renderPage(
    Page({ params: Promise.resolve({ id: 'a1' }), searchParams: Promise.resolve({ edit: '1' }) }),
  )
  assert.match(text(html), /10 Jan 2027, 18:00 India time/)
  assert.match(html, /value="2027-01-10T18:00"/)
  assert.match(text(html), /India time \(IST\)/)
})

test('the HRMS change-password shows the limit as a message', async () => {
  const { changeHrPassword } = await import('@/lib/hrms/hr-profile-actions')
  api.write = () => {
    throw new ApiError(429, {
      error: {
        code: 'TOO_MANY_REQUESTS',
        message: 'Too many wrong passwords. Try again in 15 minutes.',
      },
    } as never)
  }
  const form = new FormData()
  form.set('returnTo', '/hrms/employee/profile')
  form.set('currentPassword', 'Wrong-Password!1')
  form.set('newPassword', 'BrandNewPass!2027')
  form.set('confirmPassword', 'BrandNewPass!2027')
  assert.equal(
    await redirectOf(() => changeHrPassword(form)),
    '/hrms/employee/profile?error=limited',
  )

  const { HrProfileContent } = await import('@/components/hrms/HrProfileContent')
  const html = await renderPage(
    HrProfileContent({
      employee: {
        id: 'e1',
        employeeCode: 'E1',
        firstName: 'Limit',
        lastName: 'Test',
        email: 'e1@example.com',
        role: 'EMPLOYEE',
        status: 'ACTIVE',
        profilePictureFileId: null,
        timesheetRequired: false,
        crmEnabled: false,
        crmRole: null,
      },
      returnPath: '/hrms/employee/profile',
      error: 'limited',
    }),
  )
  assert.match(text(html), /Too many wrong passwords\. Try again in 15 minutes\./)
})
