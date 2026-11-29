/**
 * Run with `npx tsx --test tests/triage-notify-link.test.ts`.
 * TRIAGE notifications carry portal-agnostic links (`/app/triage/:id`,
 * `/app/triage?projectId=`); each role lands on its own portal's page, and a
 * role with no triage page (tester, USER) lands on its home.
 */
import Module from 'node:module'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const req = Module.createRequire(__filename)
req.cache[req.resolve('server-only')] = { exports: {} } as (typeof req.cache)[string]
const load = () => import('@/lib/notifications/resolve-link')
const types = () => import('@/lib/api/types')

test('a triage issue link resolves per role', async () => {
  const { resolveNotificationLink } = await load()
  const { ROLE_HOME } = await types()
  assert.equal(resolveNotificationLink('triage', 'iss1', 'ADMIN'), '/app/admin/triage/iss1')
  assert.equal(resolveNotificationLink('triage', 'iss1', 'SUB_ADMIN'), '/app/admin/triage/iss1')
  assert.equal(resolveNotificationLink('triage', 'iss1', 'CUSTOMER'), '/app/customer/triage/iss1')
  assert.equal(resolveNotificationLink('triage', 'iss1', 'TESTER'), ROLE_HOME.TESTER)
  assert.equal(resolveNotificationLink('triage', 'iss1', 'USER'), ROLE_HOME.USER)
})

test('a project triage link opens that project in the workspace, per role', async () => {
  const { resolveNotificationLink } = await load()
  const { ROLE_HOME } = await types()
  assert.equal(
    resolveNotificationLink('triageProject', 'p1', 'ADMIN'),
    '/app/admin/triage?projectId=p1',
  )
  assert.equal(
    resolveNotificationLink('triageProject', 'p1', 'SUB_ADMIN'),
    '/app/admin/triage?projectId=p1',
  )
  assert.equal(
    resolveNotificationLink('triageProject', 'p1', 'CUSTOMER'),
    '/app/customer/triage?projectId=p1',
  )
  assert.equal(resolveNotificationLink('triageProject', 'p1', 'TESTER'), ROLE_HOME.TESTER)
  // The id is a query value: it cannot add parameters.
  assert.equal(
    resolveNotificationLink('triageProject', 'p1&x=1', 'ADMIN'),
    '/app/admin/triage?projectId=p1%26x%3D1',
  )
})

test('labels: the bell and the preferences panel name TRIAGE', async () => {
  const { notificationTypeLabel } = await import('@/lib/notifications/labels')
  assert.equal(notificationTypeLabel('TRIAGE'), 'Bug triage')
})
