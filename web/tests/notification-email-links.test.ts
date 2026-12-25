/**
 * Run with `npx tsx --test tests/notification-email-links.test.ts`.
 *
 * Notification email buttons link straight to the API's portal-agnostic paths
 * (the bell maps them first, an email cannot). Each path needs a resolve page,
 * and the resolve page must keep the link's query, or the email lands
 * somewhere other than where the bell does.
 */
import Module from 'node:module'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const req = Module.createRequire(__filename)
req.cache[req.resolve('server-only')] = { exports: {} } as (typeof req.cache)[string]
const load = () => import('@/lib/notifications/resolve-link')
const types = () => import('@/lib/api/types')

const APP = join(__dirname, '..', 'src', 'app', 'app')

test('every portal-agnostic link the API writes has a page to land on', () => {
  // The prefixes in api/src (createNotification links that name no portal).
  for (const route of [
    'bugs/[id]',
    'projects/[id]',
    'messages/[id]',
    'leads/[id]',
    'triage',
    'triage/[id]',
    'communication',
  ]) {
    assert.ok(existsSync(join(APP, route, 'page.tsx')), `/app/${route} has no page`)
  }
})

test('a platform-wide announcement opens per role', async () => {
  const { resolveNotificationLink } = await load()
  const { ROLE_HOME } = await types()
  assert.equal(
    resolveNotificationLink('announcements', 'a1', 'ADMIN'),
    '/app/admin/communication/announcements/a1',
  )
  assert.equal(
    resolveNotificationLink('announcements', 'a1', 'CUSTOMER'),
    '/app/customer/communication?announcement=a1',
  )
  assert.equal(
    resolveNotificationLink('announcements', 'a1', 'TESTER'),
    '/app/tester/communication?announcement=a1',
  )
  assert.equal(resolveNotificationLink('announcements', 'a1', 'USER'), ROLE_HOME.USER)
})

test('a project link keeps its section and build, as the bell does', async () => {
  const { resolveNotificationLink, toQuery } = await load()
  const { resolveNotificationHref } = await import('@/lib/notifications/href')
  const { ROLE_HOME } = await types()
  const query = toQuery({ section: 'announcements', buildId: 'b1', junk: ['x', 'y'] })

  assert.equal(
    resolveNotificationLink('projects', 'p1', 'CUSTOMER', query),
    '/app/customer/projects/p1?section=announcements&buildId=b1',
  )
  // The email and the bell agree.
  assert.equal(
    resolveNotificationLink('projects', 'p1', 'TESTER', query),
    resolveNotificationHref('/app/projects/p1?section=announcements&buildId=b1', 'TESTER'),
  )
  // Sent home: no stray query on the home page.
  assert.equal(resolveNotificationLink('projects', 'p1', 'USER', query), ROLE_HOME.USER)
})
