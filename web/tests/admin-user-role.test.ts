/**
 * Run with `npx tsx --test tests/admin-user-role.test.ts`.
 *
 * Moving the last active administrator to another role is refused with the
 * same 409 as suspending them. The status form named it; the role form said
 * "That could not be changed in its current state", which gives no reason.
 */
import { api, redirectOf, renderPage, viewer } from './page-harness'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '@/lib/api/types'

test('a refused role change on the last administrator says why', async () => {
  const { changeUserRole } = await import('@/app/app/admin/users/[id]/actions')
  api.write = () => {
    throw new ApiError(409, {
      error: { code: 'CONFLICT', message: 'Cannot remove the last active administrator' },
    })
  }
  const form = new FormData()
  form.set('id', 'u2')
  form.set('role', 'CUSTOMER')
  const to = await redirectOf(() => changeUserRole(form))
  assert.match(to, /notice=last-admin/)
})

/*
 * Owner decision 47 (round 9): the only owner of a team with other members
 * cannot be moved off the customer side or archived through the status form
 * either. Both forms name that reason, not the last-administrator one.
 */
test('a refused role or status change on a team’s only owner says why', async () => {
  const { changeUserRole, changeUserStatus } = await import('@/app/app/admin/users/[id]/actions')
  api.write = () => {
    throw new ApiError(409, {
      error: {
        code: 'CONFLICT',
        message:
          'This person is the only owner of Team 1, which has other members. Make one of them an owner first.',
      },
    })
  }
  const role = new FormData()
  role.set('id', 'u2')
  role.set('role', 'TESTER')
  assert.match(await redirectOf(() => changeUserRole(role)), /notice=last-owner/)
  const status = new FormData()
  status.set('id', 'u2')
  status.set('status', 'ARCHIVED')
  assert.match(await redirectOf(() => changeUserStatus(status)), /notice=last-owner/)
})

test('the last-owner notice tells the admin what to do', async () => {
  const { default: Page } = await import('@/app/app/admin/users/[id]/page')
  viewer.role = 'ADMIN'
  viewer.permissions = ['user.read', 'user.write']
  api.reply('users/u2', {
    id: 'u2',
    email: 'o@example.com',
    firstName: 'Olu',
    lastName: 'Owner',
    role: 'CUSTOMER',
    status: 'ACTIVE',
    emailVerifiedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    lastLoginAt: null,
    phone: null,
    timezone: null,
    countryCode: 'IN',
    avatarFileId: null,
    permissions: [],
    orgMemberships: [],
    testerProfile: null,
    _count: { bugsReported: 0, assignments: 0, projectsCreated: 0 },
  })
  const html = await renderPage(
    Page({
      params: Promise.resolve({ id: 'u2' }),
      searchParams: Promise.resolve({ notice: 'last-owner' }),
    }),
  )
  assert.match(
    html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '),
    /This person is the only owner of a team that has other members\. Make one of them an owner first\./,
  )
})
