import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Role, TesterStatus, UserStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { generateOpaqueToken } from '../../src/lib/tokens.js'
import { signInWithGoogle } from '../../src/modules/auth/auth.service.js'
import { changeStatus } from '../../src/modules/users/users.service.js'
import { changeTesterStatus } from '../../src/modules/testers/testers.service.js'
import { resetDatabase, PASSWORD } from '../helpers/fixtures.js'
import { anon } from '../helpers/client.js'

/** The service calls below act as an administrator; the id is not looked up. */
const AN_ADMIN = { id: 'r9-auth-admin', role: Role.ADMIN, permissions: [] }

/**
 * Round 9, getting in and staying in: the failed-sign-in count under a burst,
 * a second verification link, and deactivated accounts.
 */

beforeAll(async () => {
  await resetDatabase()
}, 60_000)

afterAll(async () => {
  await prisma.$disconnect()
})

async function account(email: string, extra: { emailVerifiedAt?: Date | null } = {}) {
  return prisma.user.create({
    data: {
      email,
      passwordHash: await hashPassword(PASSWORD),
      role: Role.TESTER,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName: 'Round',
      ...extra,
    },
    select: { id: true },
  })
}

describe('failed sign-ins', () => {
  it('counts every wrong password in a burst and locks the account', async () => {
    const email = 'burst@example.com'
    const user = await account(email)

    const attempts = await Promise.all(
      Array.from({ length: 10 }, () =>
        anon().post('/v1/auth/login').send({ email, password: 'Wrong-Password!1' }),
      ),
    )
    expect(attempts.every((response) => response.status === 401)).toBe(true)

    const row = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { failedLoginCount: true, lockedUntil: true },
    })
    expect(row.failedLoginCount).toBe(10)
    expect(row.lockedUntil?.getTime()).toBeGreaterThan(Date.now())

    const right = await anon().post('/v1/auth/login').send({ email, password: PASSWORD })
    expect(right.status).toBe(403)
    expect(right.body.error.code).toBe('ACCOUNT_LOCKED')
  })
})

describe('a second verification link', () => {
  it('leaves an account the admin moved back to pending where the admin put it', async () => {
    const user = await account('two-links@example.com', { emailVerifiedAt: null })
    await prisma.user.update({ where: { id: user.id }, data: { status: UserStatus.PENDING } })
    await prisma.testerProfile.create({ data: { userId: user.id, status: TesterStatus.PENDING } })
    const first = generateOpaqueToken()
    const second = generateOpaqueToken()
    const expiresAt = new Date(Date.now() + 60_000)
    await prisma.emailVerificationToken.createMany({
      data: [
        { userId: user.id, tokenHash: first.hash, expiresAt },
        { userId: user.id, tokenHash: second.hash, expiresAt },
      ],
    })

    expect((await anon().post('/v1/auth/verify-email').send({ token: first.raw })).status).toBe(200)
    const verified = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { status: true, testerProfile: { select: { status: true } } },
    })
    expect(verified.status).toBe(UserStatus.ACTIVE)
    expect(verified.testerProfile?.status).toBe(TesterStatus.ACTIVE)

    // An admin moves both back to pending; the second link is still in the inbox.
    await prisma.user.update({ where: { id: user.id }, data: { status: UserStatus.PENDING } })
    await prisma.testerProfile.update({
      where: { userId: user.id },
      data: { status: TesterStatus.PENDING },
    })

    expect((await anon().post('/v1/auth/verify-email').send({ token: second.raw })).status).toBe(
      200,
    )
    const after = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { status: true, testerProfile: { select: { status: true } } },
    })
    expect(after.status).toBe(UserStatus.PENDING)
    expect(after.testerProfile?.status).toBe(TesterStatus.PENDING)
  })
})

describe('a deactivated account', () => {
  it('is told it is deactivated when the password is right, and a miss when it is wrong', async () => {
    const email = 'archived-password@example.com'
    const user = await account(email)
    await changeStatus(AN_ADMIN, user.id, UserStatus.ARCHIVED)

    const right = await anon().post('/v1/auth/login').send({ email, password: PASSWORD })
    expect(right.status).toBe(403)
    expect(right.body.error.code).toBe('ACCOUNT_UNAVAILABLE')

    const wrong = await anon().post('/v1/auth/login').send({ email, password: 'Wrong-Password!1' })
    expect(wrong.status).toBe(401)
    expect(wrong.body.error.message).toBe('Incorrect email or password')
  })

  it('is told it is deactivated through Google, linked or not', async () => {
    const linked = await account('archived-linked@example.com')
    await signInWithGoogle(
      { subject: 'google-sub-archived', email: 'archived-linked@example.com', emailVerified: true },
      Role.TESTER,
      {},
    )
    await changeStatus(AN_ADMIN, linked.id, UserStatus.ARCHIVED)
    await expect(
      signInWithGoogle(
        {
          subject: 'google-sub-archived',
          email: 'archived-linked@example.com',
          emailVerified: true,
        },
        Role.TESTER,
        {},
      ),
    ).rejects.toMatchObject({ statusCode: 403 })

    const unlinked = await account('archived-unlinked@example.com')
    await changeStatus(AN_ADMIN, unlinked.id, UserStatus.ARCHIVED)
    await expect(
      signInWithGoogle(
        {
          subject: 'google-sub-unlinked',
          email: 'archived-unlinked@example.com',
          emailVerified: true,
        },
        Role.TESTER,
        {},
      ),
    ).rejects.toMatchObject({ statusCode: 403 })
  })
})

describe('where you are signed in', () => {
  it('leaves out a device that has passed the idle window', async () => {
    const email = 'idle-device@example.com'
    await account(email)
    const idle = await anon().post('/v1/auth/login').send({ email, password: PASSWORD })
    const current = await anon().post('/v1/auth/login').send({ email, password: PASSWORD })
    const idleId = (
      await prisma.session.findFirstOrThrow({
        where: { user: { email } },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      })
    ).id
    expect(idle.status).toBe(200)
    await prisma.session.update({
      where: { id: idleId },
      data: { idleExpiresAt: new Date(Date.now() - 60_000) },
    })

    const list = await anon()
      .get('/v1/auth/sessions')
      .set('authorization', `Bearer ${current.body.data.accessToken}`)
    expect(list.status).toBe(200)
    const ids = (list.body.data as { id: string }[]).map((session) => session.id)
    expect(ids).toHaveLength(1)
    expect(ids).not.toContain(idleId)
  })
})

describe('Google sign-in on an account an admin moved back to pending', () => {
  it('leaves it pending and keeps the date it was first verified', async () => {
    const email = 'google-pending@example.com'
    const firstVerified = new Date('2026-01-02T03:04:05Z')
    const user = await account(email, { emailVerifiedAt: firstVerified })
    await prisma.user.update({ where: { id: user.id }, data: { status: UserStatus.PENDING } })

    await signInWithGoogle(
      { subject: 'google-sub-pending', email, emailVerified: true },
      Role.TESTER,
      {},
    )

    const row = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { status: true, emailVerifiedAt: true },
    })
    expect(row.status).toBe(UserStatus.PENDING)
    expect(row.emailVerifiedAt?.toISOString()).toBe(firstVerified.toISOString())
  })
})

describe('suspending a tester from the Testers page', () => {
  it('ends their sessions, so reinstating them does not bring the old ones back', async () => {
    const email = 'suspended-tester@example.com'
    const user = await account(email)
    const profile = await prisma.testerProfile.create({
      data: { userId: user.id, status: TesterStatus.ACTIVE },
      select: { id: true },
    })
    const signedIn = await anon().post('/v1/auth/login').send({ email, password: PASSWORD })
    const token = signedIn.body.data.accessToken as string
    const adminRow = await prisma.user.create({
      data: { email: 'r9-admin@example.com', role: Role.ADMIN, status: UserStatus.ACTIVE },
      select: { id: true },
    })
    const admin = { id: adminRow.id, role: Role.ADMIN, permissions: [] }

    await changeTesterStatus(admin, profile.id, TesterStatus.SUSPENDED)
    const live = await prisma.session.count({ where: { userId: user.id, revokedAt: null } })
    expect(live).toBe(0)

    await changeTesterStatus(admin, profile.id, TesterStatus.ACTIVE)
    const me = await anon().get('/v1/auth/me').set('authorization', `Bearer ${token}`)
    expect(me.status).toBe(401)
  })
})

describe('signing out', () => {
  it('ends the session when only the access token is presented', async () => {
    const email = 'signout-access@example.com'
    await account(email)
    const signedIn = await anon().post('/v1/auth/login').send({ email, password: PASSWORD })
    const bearer = { authorization: `Bearer ${signedIn.body.data.accessToken as string}` }

    expect((await anon().post('/v1/auth/logout').set(bearer).send({})).status).toBe(200)
    expect((await anon().get('/v1/auth/me').set(bearer)).status).toBe(401)
    const live = await prisma.session.count({ where: { user: { email }, revokedAt: null } })
    expect(live).toBe(0)
  })
})
