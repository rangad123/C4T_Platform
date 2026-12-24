import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

/**
 * Account creation and email verification: every path that creates an
 * unverified account must leave a way to verify it, and every path that
 * proves the mailbox must verify it.
 */

vi.hoisted(() => {
  process.env.GOOGLE_CLIENT_ID = 'test-client'
  process.env.GOOGLE_CLIENT_SECRET = 'test-secret'
  process.env.GOOGLE_REDIRECT_URI = 'http://localhost:4000/v1/auth/google/callback'
})

const identity = vi.hoisted(() => ({
  current: { subject: 'google-sub-x', email: 'x@example.com', emailVerified: true },
}))

vi.mock('../../src/lib/oauth/google.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  exchangeCodeForIdentity: vi.fn(() => Promise.resolve(identity.current)),
}))

const { Role, UserStatus, OrganisationStatus, OrgMemberRole } = await import('@prisma/client')
const { prisma } = await import('../../src/lib/prisma.js')
const { hashPassword } = await import('../../src/lib/password.js')
const { generateOpaqueToken } = await import('../../src/lib/tokens.js')
const { createState } = await import('../../src/lib/oauth/google.js')
const { signInWithGoogle } = await import('../../src/modules/auth/auth.service.js')
const { resetDatabase, seedWorld, PASSWORD } = await import('../helpers/fixtures.js')
const { Client, anon } = await import('../helpers/client.js')

let admin: Awaited<ReturnType<typeof Client.signIn>>

beforeAll(async () => {
  await resetDatabase()
  const world = await seedWorld()
  admin = await Client.signIn(world.admin.email)
}, 60_000)

afterAll(async () => {
  await prisma.$disconnect()
})

const tokenCount = (email: string) =>
  prisma.emailVerificationToken.count({ where: { user: { email } } })

describe('Google sign-up with an address Google has not verified', () => {
  it('creates no account, which could never be verified, and says why', async () => {
    const email = 'google-unverified-new@example.com'
    identity.current = { subject: 'google-sub-unverified', email, emailVerified: false }

    const { state, nonce } = createState('/app', 'register')
    const response = await anon()
      .get('/v1/auth/google/callback')
      .query({ code: 'google-code', state })
      .set('cookie', `c4t_oauth_nonce=${nonce}`)

    expect(response.status).toBe(302)
    expect(new URL(String(response.headers.location)).searchParams.get('error')).toBe(
      'google_unverified',
    )
    expect(await prisma.user.count({ where: { email } })).toBe(0)
  })

  it('still signs in an identity that is already linked', async () => {
    const email = 'google-linked@example.com'
    await signInWithGoogle(
      { subject: 'google-sub-linked', email, emailVerified: true },
      Role.TESTER,
      {},
    )
    const again = await signInWithGoogle(
      { subject: 'google-sub-linked', email, emailVerified: false },
      Role.TESTER,
      {},
    )
    expect(again.user.email).toBe(email)
  })
})

describe('Google sign-in that verifies a customer who registered with a password', () => {
  it('activates the organisation they registered, as the emailed link would', async () => {
    const email = 'customer-unverified@example.com'
    const user = await prisma.user.create({
      data: {
        email,
        passwordHash: await hashPassword(PASSWORD),
        role: Role.CUSTOMER,
        status: UserStatus.PENDING,
        firstName: 'Pending',
      },
    })
    const org = await prisma.organisation.create({
      data: {
        name: 'Pending Org',
        slug: 'pending-org-google',
        status: OrganisationStatus.PENDING,
        members: { create: { userId: user.id, orgRole: OrgMemberRole.OWNER } },
      },
    })

    await signInWithGoogle(
      { subject: 'google-sub-customer', email, emailVerified: true },
      Role.CUSTOMER,
      {},
    )

    const after = await prisma.organisation.findUniqueOrThrow({ where: { id: org.id } })
    expect(after.status).toBe(OrganisationStatus.ACTIVE)
  })
})

describe('sign-in refusals carry their own codes', () => {
  it('names Google for a Google-only account, the lock for a locked one, and a suspension', async () => {
    const googleOnly = 'google-only@example.com'
    await signInWithGoogle(
      { subject: 'google-sub-only', email: googleOnly, emailVerified: true },
      Role.TESTER,
      {},
    )

    const locked = 'locked@example.com'
    const suspended = 'suspended@example.com'
    for (const [email, extra] of [
      [locked, { lockedUntil: new Date(Date.now() + 60_000) }],
      [suspended, { status: UserStatus.SUSPENDED }],
    ] as const) {
      await prisma.user.create({
        data: {
          email,
          passwordHash: await hashPassword(PASSWORD),
          role: Role.TESTER,
          status: UserStatus.ACTIVE,
          emailVerifiedAt: new Date(),
          ...extra,
        },
      })
    }

    const codeFor = async (email: string) => {
      const response = await anon().post('/v1/auth/login').send({ email, password: PASSWORD })
      return [response.status, response.body.error?.code]
    }
    expect(await codeFor(googleOnly)).toEqual([401, 'GOOGLE_LOGIN_PASSWORD_REQUIRED'])
    expect(await codeFor(locked)).toEqual([403, 'ACCOUNT_LOCKED'])
    expect(await codeFor(suspended)).toEqual([403, 'ACCOUNT_UNAVAILABLE'])
  })
})

describe('an account an admin creates without activating it', () => {
  it('is sent the verification email the form promises', async () => {
    for (const [email, activateImmediately, expected] of [
      ['admin-pending@example.com', false, 1],
      ['admin-active@example.com', true, 0],
    ] as const) {
      const res = await admin.post('/v1/users', {
        email,
        password: 'Str0ng-enough-password!',
        role: 'CUSTOMER',
        firstName: 'Made',
        activateImmediately,
      })
      expect(res.status).toBe(201)
      expect(await tokenCount(email)).toBe(expected)
    }
  })
})

describe('a password reset by an account still waiting on verification', () => {
  it('verifies the address and activates the account and its tester profile', async () => {
    const email = 'reset-unverified@example.com'
    const user = await prisma.user.create({
      data: {
        email,
        passwordHash: await hashPassword(PASSWORD),
        role: Role.TESTER,
        status: UserStatus.PENDING,
        testerProfile: { create: { status: 'PENDING' } },
      },
    })
    const { raw, hash } = generateOpaqueToken()
    await prisma.passwordResetToken.create({
      data: { userId: user.id, tokenHash: hash, expiresAt: new Date(Date.now() + 60_000) },
    })

    const res = await anon()
      .post('/v1/auth/reset-password')
      .send({ token: raw, password: 'Str0ng-enough-password!' })
    expect(res.status).toBe(200)

    const after = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { status: true, emailVerifiedAt: true, testerProfile: { select: { status: true } } },
    })
    expect(after.emailVerifiedAt).not.toBeNull()
    expect(after.status).toBe(UserStatus.ACTIVE)
    expect(after.testerProfile?.status).toBe('ACTIVE')
  })

  it('leaves a suspended account suspended', async () => {
    const user = await prisma.user.create({
      data: {
        email: 'reset-suspended@example.com',
        passwordHash: await hashPassword(PASSWORD),
        role: Role.TESTER,
        status: UserStatus.SUSPENDED,
      },
    })
    const { raw, hash } = generateOpaqueToken()
    await prisma.passwordResetToken.create({
      data: { userId: user.id, tokenHash: hash, expiresAt: new Date(Date.now() + 60_000) },
    })
    await anon()
      .post('/v1/auth/reset-password')
      .send({ token: raw, password: 'Str0ng-enough-password!' })
    const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } })
    expect(after.status).toBe(UserStatus.SUSPENDED)
  })
})

describe('a password reset by an account whose email was already verified', () => {
  const resetFor = async (userId: string) => {
    const { raw, hash } = generateOpaqueToken()
    await prisma.passwordResetToken.create({
      data: { userId, tokenHash: hash, expiresAt: new Date(Date.now() + 60_000) },
    })
    const res = await anon()
      .post('/v1/auth/reset-password')
      .send({ token: raw, password: 'Str0ng-enough-password!' })
    expect(res.status).toBe(200)
  }

  it('leaves an organisation an admin created as pending, pending', async () => {
    const user = await prisma.user.create({
      data: {
        email: 'reset-org-owner@example.com',
        passwordHash: await hashPassword(PASSWORD),
        role: Role.CUSTOMER,
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
      },
    })
    const org = await prisma.organisation.create({
      data: {
        name: 'Admin Pending Org',
        slug: 'admin-pending-org-reset',
        status: OrganisationStatus.PENDING,
        members: { create: { userId: user.id, orgRole: OrgMemberRole.OWNER } },
      },
    })
    await resetFor(user.id)
    const after = await prisma.organisation.findUniqueOrThrow({ where: { id: org.id } })
    expect(after.status).toBe(OrganisationStatus.PENDING)
  })

  it('leaves a tester an admin moved back to pending, pending', async () => {
    const user = await prisma.user.create({
      data: {
        email: 'reset-tester-admin-pending@example.com',
        passwordHash: await hashPassword(PASSWORD),
        role: Role.TESTER,
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
        testerProfile: { create: { status: 'PENDING' } },
      },
    })
    await resetFor(user.id)
    const after = await prisma.testerProfile.findUniqueOrThrow({ where: { userId: user.id } })
    expect(after.status).toBe('PENDING')
  })
})

describe('Google sign-in on an account whose email was already verified', () => {
  it('leaves a tester an admin moved back to pending, pending', async () => {
    const email = 'google-tester-admin-pending@example.com'
    const user = await prisma.user.create({
      data: {
        email,
        passwordHash: await hashPassword(PASSWORD),
        role: Role.TESTER,
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
        testerProfile: { create: { status: 'PENDING' } },
      },
    })
    await signInWithGoogle(
      { subject: 'google-sub-admin-pending', email, emailVerified: true },
      Role.TESTER,
      {},
    )
    const after = await prisma.testerProfile.findUniqueOrThrow({ where: { userId: user.id } })
    expect(after.status).toBe('PENDING')
  })
})

describe('the audit trail of a relayed request', () => {
  it('records the visitor address the web server forwards, not the web server', async () => {
    await anon()
      .post('/v1/auth/forgot-password')
      .set('x-c4t-client-ip', '203.0.113.9')
      .send({ email: 'nobody-audit@example.com' })
    const row = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'auth.forgot_password' },
      orderBy: { createdAt: 'desc' },
    })
    expect(row.ipAddress).toBe('203.0.113.9')
  })
})
