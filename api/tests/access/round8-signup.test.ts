import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import supertest from 'supertest'
import { OrganisationStatus, OrgMemberRole, PasswordAlgo, Role, UserStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { generateOpaqueToken } from '../../src/lib/tokens.js'
import { signInWithGoogle } from '../../src/modules/auth/auth.service.js'
import { resetDatabase, PASSWORD } from '../helpers/fixtures.js'
import { anon, testApp } from '../helpers/client.js'

/**
 * Round 8, sign-up and sign-in: accounts carried over from the old platform,
 * accounts closed and opened again, the sign-up limit, and Google customers
 * who have no organisation.
 */

beforeAll(async () => {
  await resetDatabase()
}, 60_000)

afterAll(async () => {
  await prisma.$disconnect()
})

const NEW_PASSWORD = 'BrandNewPass!2027'
const md5 = (value: string) => createHash('md5').update(value, 'utf8').digest('hex')

/** An account as the migration left it: an MD5 digest, flagged LEGACY_MD5. */
async function legacyUser(email: string) {
  return prisma.user.create({
    data: {
      email,
      passwordHash: md5(PASSWORD),
      passwordAlgo: PasswordAlgo.LEGACY_MD5,
      role: Role.TESTER,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName: 'Legacy',
    },
    select: { id: true },
  })
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

describe('accounts carried over from the old platform', () => {
  it('can sign in with the password a reset set', async () => {
    const email = 'legacy-reset@example.com'
    const user = await legacyUser(email)
    const { raw, hash } = generateOpaqueToken()
    await prisma.passwordResetToken.create({
      data: { userId: user.id, tokenHash: hash, expiresAt: new Date(Date.now() + 60_000) },
    })

    const reset = await anon()
      .post('/v1/auth/reset-password')
      .send({ token: raw, password: NEW_PASSWORD })
    expect(reset.status).toBe(200)

    const login = await anon().post('/v1/auth/login').send({ email, password: NEW_PASSWORD })
    expect(login.status).toBe(200)
  })

  it('can change the password after signing in with Google', async () => {
    const email = 'legacy-google@example.com'
    await legacyUser(email)
    // The verified address links Google to the migrated account and keeps its digest.
    const { tokens } = await signInWithGoogle(
      { subject: 'google-sub-legacy', email, emailVerified: true },
      Role.TESTER,
      {},
    )

    const change = await anon()
      .post('/v1/auth/change-password')
      .set(bearer(tokens.accessToken))
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
    expect(change.status).toBe(200)

    const login = await anon().post('/v1/auth/login').send({ email, password: NEW_PASSWORD })
    expect(login.status).toBe(200)
  })
})

describe('an account closed by its owner', () => {
  it('can sign up again with the same Google identity', async () => {
    const identity = {
      subject: 'google-sub-closed',
      email: 'closed@example.com',
      emailVerified: true,
    }
    const first = await signInWithGoogle(identity, Role.TESTER, {})
    const closed = await anon().delete('/v1/users/me').set(bearer(first.tokens.accessToken))
    expect(closed.status).toBe(200)

    const again = await signInWithGoogle(identity, Role.TESTER, {})
    expect(again.created).toBe(true)
    expect(again.user.id).not.toBe(first.user.id)
    expect(again.user.email).toBe(identity.email)
  })
})

describe('the sign-up limit', () => {
  let n = 0
  const signUp = (address: string, email = `limit-${++n}@example.com`) =>
    supertest(testApp())
      .post('/v1/auth/register')
      .set('x-c4t-client-ip', address)
      .send({
        email,
        password: PASSWORD,
        firstName: 'Limit',
        intendedRole: Role.CUSTOMER,
        organisationName: `Limit Org ${n}`,
        acceptedTerms: true,
      })

  it('allows five new accounts an hour from one address, then refuses', async () => {
    for (let i = 0; i < 5; i++) expect((await signUp('203.0.113.7')).status).toBe(201)
    const sixth = await signUp('203.0.113.7')
    expect(sixth.status).toBe(429)
    expect(await prisma.user.count({ where: { email: `limit-${n}@example.com` } })).toBe(0)
    // Another visitor is unaffected.
    expect((await signUp('203.0.113.8')).status).toBe(201)
  })

  it('does not count refused attempts, such as an address already taken', async () => {
    for (let i = 0; i < 6; i++) {
      expect((await signUp('203.0.113.9', 'limit-1@example.com')).status).toBe(409)
    }
    expect((await signUp('203.0.113.9')).status).toBe(201)
  })
})

describe('a Google customer with no organisation', () => {
  it('names one and becomes its owner', async () => {
    const email = 'google-customer@example.com'
    const { user, tokens } = await signInWithGoogle(
      { subject: 'google-sub-customer', email, emailVerified: true },
      Role.CUSTOMER,
      {},
    )
    expect(user.organisationId).toBeNull()

    const created = await anon()
      .post('/v1/organisations/mine')
      .set(bearer(tokens.accessToken))
      .send({ name: 'Acme Testing' })
    expect(created.status).toBe(201)
    expect(created.body.data.name).toBe('Acme Testing')
    // Google proved the address, so it starts active, as register plus verification would.
    expect(created.body.data.status).toBe(OrganisationStatus.ACTIVE)

    const member = await prisma.organisationMember.findFirst({ where: { userId: user.id } })
    expect(member?.orgRole).toBe(OrgMemberRole.OWNER)
    const me = await anon().get('/v1/auth/me').set(bearer(tokens.accessToken))
    expect(me.body.data.user.organisationId).toBe(created.body.data.id)

    // A second one is refused: one organisation per customer this way.
    const twice = await anon()
      .post('/v1/organisations/mine')
      .set(bearer(tokens.accessToken))
      .send({ name: 'Acme Again' })
    expect(twice.status).toBe(409)
    expect(await prisma.organisationMember.count({ where: { userId: user.id } })).toBe(1)
  })

  it('is refused to a tester', async () => {
    const { tokens } = await signInWithGoogle(
      {
        subject: 'google-sub-tester-org',
        email: 'google-tester-org@example.com',
        emailVerified: true,
      },
      Role.TESTER,
      {},
    )
    const refused = await anon()
      .post('/v1/organisations/mine')
      .set(bearer(tokens.accessToken))
      .send({ name: 'Not Mine' })
    expect(refused.status).toBe(403)
  })
})

describe('pressing Verify twice', () => {
  it('spends the link once and activates the tester once', async () => {
    const user = await prisma.user.create({
      data: {
        email: 'double-verify@example.com',
        passwordHash: 'x',
        role: Role.TESTER,
        status: UserStatus.PENDING,
        firstName: 'Double',
        testerProfile: { create: { status: 'PENDING' } },
      },
      select: { id: true },
    })
    const { raw, hash } = generateOpaqueToken()
    await prisma.emailVerificationToken.create({
      data: { userId: user.id, tokenHash: hash, expiresAt: new Date(Date.now() + 60_000) },
    })

    const presses = await Promise.all(
      [1, 2, 3].map(() => anon().post('/v1/auth/verify-email').send({ token: raw })),
    )
    expect(presses.map((r) => r.status).sort()).toEqual([200, 400, 400])
    expect(
      await prisma.notification.count({
        where: { userId: user.id, title: 'Your tester status is now active' },
      }),
    ).toBe(1)
  })

  it('with two different links at once still notifies once', async () => {
    const user = await prisma.user.create({
      data: {
        email: 'double-link@example.com',
        passwordHash: 'x',
        role: Role.TESTER,
        status: UserStatus.PENDING,
        firstName: 'Double',
        testerProfile: { create: { status: 'PENDING' } },
      },
      select: { id: true },
    })
    const links = [generateOpaqueToken(), generateOpaqueToken(), generateOpaqueToken()]
    for (const { hash } of links) {
      await prisma.emailVerificationToken.create({
        data: { userId: user.id, tokenHash: hash, expiresAt: new Date(Date.now() + 60_000) },
      })
    }
    const presses = await Promise.all(
      links.map(({ raw }) => anon().post('/v1/auth/verify-email').send({ token: raw })),
    )
    expect(presses.every((r) => r.status === 200)).toBe(true)
    expect(
      await prisma.notification.count({
        where: { userId: user.id, title: 'Your tester status is now active' },
      }),
    ).toBe(1)
  })
})

describe('submitting one reset link twice', () => {
  it('sets one password and refuses the other', async () => {
    const email = 'double-reset@example.com'
    const user = await legacyUser(email)
    const { raw, hash } = generateOpaqueToken()
    await prisma.passwordResetToken.create({
      data: { userId: user.id, tokenHash: hash, expiresAt: new Date(Date.now() + 60_000) },
    })
    const presses = await Promise.all(
      ['FirstChoice!2027a', 'SecondChoice!2027b'].map((password) =>
        anon().post('/v1/auth/reset-password').send({ token: raw, password }),
      ),
    )
    expect(presses.map((r) => r.status).sort()).toEqual([200, 400])
  })
})
