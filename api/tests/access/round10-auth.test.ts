import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

/**
 * Round 10, sign-in: the organisation `/auth/me` reports (which AI Studio
 * keeps a customer inside), and the session a Google sign-in replaces.
 */

vi.hoisted(() => {
  process.env.GOOGLE_CLIENT_ID = 'test-client'
  process.env.GOOGLE_CLIENT_SECRET = 'test-secret'
  process.env.GOOGLE_REDIRECT_URI = 'http://localhost:4000/v1/auth/google/callback'
})

const identity = vi.hoisted(() => ({
  current: { subject: 'r10-google-x', email: 'r10-x@example.com', emailVerified: true },
}))

vi.mock('../../src/lib/oauth/google.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  exchangeCodeForIdentity: vi.fn(() => Promise.resolve(identity.current)),
}))

const { Role, UserStatus, OrganisationStatus, OrgMemberRole } = await import('@prisma/client')
const { prisma } = await import('../../src/lib/prisma.js')
const { hashPassword } = await import('../../src/lib/password.js')
const { createState } = await import('../../src/lib/oauth/google.js')
const { searchPeople } = await import('../../src/modules/ai-studio/ai-studio.service.js')
const { resetDatabase, PASSWORD } = await import('../helpers/fixtures.js')
const { Client, anon } = await import('../helpers/client.js')

beforeAll(async () => {
  await resetDatabase()
}, 60_000)

afterAll(async () => {
  await prisma.$disconnect()
})

async function account(email: string, role: (typeof Role)[keyof typeof Role]) {
  return prisma.user.create({
    data: {
      email,
      passwordHash: await hashPassword(PASSWORD),
      role,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName: 'Round',
    },
    select: { id: true },
  })
}

let orgCount = 0
async function team(name: string, closed = false) {
  orgCount += 1
  return prisma.organisation.create({
    data: {
      name,
      slug: `r10-team-${orgCount}`,
      status: closed ? OrganisationStatus.ARCHIVED : OrganisationStatus.ACTIVE,
      deletedAt: closed ? new Date() : null,
    },
    select: { id: true },
  })
}

async function meOrganisation(email: string): Promise<string | null> {
  const client = await Client.signIn(email)
  const response = await client.get('/v1/auth/me')
  expect(response.status).toBe(200)
  return response.body.data.user.organisationId as string | null
}

describe('the organisation /auth/me reports', () => {
  it('is the earliest team, whatever order the rows come back in', async () => {
    const email = 'two-teams@example.com'
    const user = await account(email, Role.CUSTOMER)
    const own = await team('Own team')
    const joined = await team('Joined later')
    // The later membership is written first, so an unordered read meets it first.
    await prisma.organisationMember.create({
      data: {
        organisationId: joined.id,
        userId: user.id,
        orgRole: OrgMemberRole.MEMBER,
        createdAt: new Date('2026-12-20T00:00:00Z'),
      },
    })
    await prisma.organisationMember.create({
      data: {
        organisationId: own.id,
        userId: user.id,
        orgRole: OrgMemberRole.OWNER,
        createdAt: new Date('2026-12-01T00:00:00Z'),
      },
    })

    expect(await meOrganisation(email)).toBe(own.id)
    // And AI Studio's people search says the same.
    const [person] = await searchPeople({ q: email })
    expect(person?.organisationId).toBe(own.id)
  })

  it('skips a team that was closed', async () => {
    const email = 'closed-team@example.com'
    const user = await account(email, Role.CUSTOMER)
    const closed = await team('Closed team', true)
    const open = await team('Open team')
    await prisma.organisationMember.create({
      data: {
        organisationId: closed.id,
        userId: user.id,
        orgRole: OrgMemberRole.OWNER,
        createdAt: new Date('2026-11-01T00:00:00Z'),
      },
    })
    await prisma.organisationMember.create({
      data: {
        organisationId: open.id,
        userId: user.id,
        orgRole: OrgMemberRole.MEMBER,
        createdAt: new Date('2026-12-01T00:00:00Z'),
      },
    })

    expect(await meOrganisation(email)).toBe(open.id)
  })

  it('is none for a tester whose old team row was left by a role change', async () => {
    const email = 'ex-customer-tester@example.com'
    const user = await account(email, Role.TESTER)
    const old = await team('Old customer team')
    await prisma.organisationMember.create({
      data: { organisationId: old.id, userId: user.id, orgRole: OrgMemberRole.OWNER },
    })

    expect(await meOrganisation(email)).toBeNull()
    const [person] = await searchPeople({ q: email })
    expect(person?.organisationId).toBeNull()
  })
})

describe('a Google sign-in in a browser that was signed in', () => {
  async function googleCallback(accessToken: string) {
    const { state, nonce } = createState('/app', 'register')
    return anon()
      .get('/v1/auth/google/callback')
      .query({ code: 'google-code', state })
      .set('cookie', `c4t_oauth_nonce=${nonce}; c4t_access=${accessToken}`)
  }

  it("ends only that browser's session of the other account, not its other devices", async () => {
    const email = 'two-devices@example.com'
    const other = await account(email, Role.CUSTOMER)
    const laptop = await Client.signIn(email)
    await Client.signIn(email) // the phone

    identity.current = {
      subject: 'r10-google-swap',
      email: 'google-swap@example.com',
      emailVerified: true,
    }
    const response = await googleCallback(laptop.token)
    expect(response.status).toBe(302)
    expect(String(response.headers.location)).toContain('/auth/google/complete')

    const live = await prisma.session.count({ where: { userId: other.id, revokedAt: null } })
    expect(live).toBe(1)
    expect((await laptop.get('/v1/auth/me')).status).toBe(401)
  })

  it('ends the session it replaces when the account is the same one', async () => {
    const email = 'same-google@example.com'
    const user = await account(email, Role.CUSTOMER)
    const browser = await Client.signIn(email)

    identity.current = { subject: 'r10-google-same', email, emailVerified: true }
    const response = await googleCallback(browser.token)
    expect(response.status).toBe(302)
    expect(String(response.headers.location)).toContain('/auth/google/complete')

    expect((await browser.get('/v1/auth/me')).status).toBe(401)
    // Only the new Google session is left.
    expect(await prisma.session.count({ where: { userId: user.id, revokedAt: null } })).toBe(1)
  })
})
