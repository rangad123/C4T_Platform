import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest'

const sent = vi.hoisted(() => [] as { to: string; subject: string; text: string }[])
vi.mock('../../src/lib/mailer.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sendMail: vi.fn((message: { to: string; subject: string; text: string }) => {
    sent.push({ to: message.to, subject: message.subject, text: message.text })
    return Promise.resolve()
  }),
}))

import { OrgMemberRole } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { generateOpaqueToken } from '../../src/lib/tokens.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client, anon } from '../helpers/client.js'

/**
 * Inviting someone to a customer team (§42), from Organisation → Members or
 * from a project's page.
 *
 * Who may invite: an owner of that organisation, an Admin, and a Sub-Admin
 * holding organisation.write; never a plain member, another organisation's
 * owner, or a Sub-Admin without the grant.
 *
 * What an invitation does: a new address gets an account at once (customer,
 * the inviter's name for them, no password) and a one-time link; the link
 * leads to "set your password and details", and only completing that signs
 * them in. An account that can already sign in is added and told by email;
 * no link ever signs it in or touches its password.
 */

let world: World
let customerA: Client
let customerAMember: Client
let customerB: Client
let subAdminLimited: Client
let subAdminFull: Client

const DAY = 24 * 60 * 60 * 1000
const NEW_PASSWORD = 'Another-Strong-Pass-42!'

const invite = (client: Client, body: Record<string, unknown>) =>
  client.post(`/v1/organisations/${world.orgA.id}/invitations`, {
    orgRole: 'MEMBER',
    firstName: 'Nia',
    lastName: 'Invitee',
    ...body,
  })

/** The raw token from the last email sent to `to` (the API only ever emails it). */
function tokenMailedTo(to: string): string {
  const mail = sent.filter((m) => m.to === to).at(-1)
  const match = mail ? /\/invitations\/([A-Za-z0-9_-]+)/.exec(mail.text) : null
  if (!match?.[1]) throw new Error(`No invitation link was mailed to ${to}`)
  return match[1]
}

const preview = (token: string) => anon().post('/v1/auth/invitation/preview').send({ token })
const complete = (token: string, extra: Record<string, unknown> = {}) =>
  anon()
    .post('/v1/auth/invitation/complete')
    .send({
      token,
      firstName: 'Nia',
      lastName: 'Changed',
      phone: '+91 98765 43210',
      password: NEW_PASSWORD,
      acceptedTerms: true,
      ...extra,
    })

/** An invitation row created directly, for states the API cannot reach quickly. */
async function rawInvitation(email: string, overrides: { expiresAt?: Date; revokedAt?: Date }) {
  const { raw, hash } = generateOpaqueToken()
  await prisma.organisationInvitation.create({
    data: {
      organisationId: world.orgA.id,
      email,
      orgRole: OrgMemberRole.MEMBER,
      tokenHash: hash,
      invitedById: world.customerA.id,
      expiresAt: overrides.expiresAt ?? new Date(Date.now() + 14 * DAY),
      revokedAt: overrides.revokedAt ?? null,
    },
  })
  return raw
}

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  ;[customerA, customerAMember, customerB, subAdminLimited, subAdminFull] = await Promise.all([
    Client.signIn(world.customerA.email),
    Client.signIn(world.customerAMember.email),
    Client.signIn(world.customerB.email),
    Client.signIn(world.subAdminLimited.email),
    Client.signIn(world.subAdminFull.email),
  ])
}, 60_000)

afterAll(async () => {
  await prisma.$disconnect()
})

describe('POST /v1/organisations/:id/invitations — who may invite', () => {
  it('lets the organisation owner invite', async () => {
    expect((await invite(customerA, { email: 'by-owner@test.local' })).status).toBe(201)
  })

  it('refuses a plain member of the same organisation', async () => {
    expect((await invite(customerAMember, { email: 'by-member@test.local' })).status).toBe(403)
  })

  it("hides the organisation from another organisation's owner", async () => {
    expect((await invite(customerB, { email: 'by-other-org@test.local' })).status).toBe(404)
  })

  it('refuses a Sub-Admin without organisation.write', async () => {
    expect((await invite(subAdminLimited, { email: 'by-sub-limited@test.local' })).status).toBe(403)
  })

  it('lets a Sub-Admin holding organisation.write invite', async () => {
    // The fixture holds every code, project.scope_to_assigned included, so it
    // reaches only the organisations of projects it manages (round 9, r9-25).
    expect((await invite(subAdminFull, { email: 'by-sub-full@test.local' })).status).toBe(404)
    await prisma.managerAssignment.create({
      data: { managerId: world.subAdminFull.id, projectId: world.projectA.id },
    })
    expect((await invite(subAdminFull, { email: 'by-sub-full@test.local' })).status).toBe(201)
    await prisma.managerAssignment.deleteMany({ where: { managerId: world.subAdminFull.id } })
  })

  it('creates no account when the invite is refused', async () => {
    expect(
      await prisma.user.count({
        where: { email: { in: ['by-member@test.local', 'by-other-org@test.local'] } },
      }),
    ).toBe(0)
  })

  it('applies the same rule to removing a member', async () => {
    const response = await subAdminLimited.delete(
      `/v1/organisations/${world.orgA.id}/members/${world.customerAMember.id}`,
    )
    expect(response.status).toBe(403)
  })

  it("refuses a project from another organisation, even to this organisation's owner", async () => {
    const response = await invite(customerA, {
      email: 'wrong-project@test.local',
      projectId: world.projectB.id,
    })
    expect(response.status).toBe(404)
    expect(await prisma.user.count({ where: { email: 'wrong-project@test.local' } })).toBe(0)
  })

  it('offers the project-page invite to the owner only', async () => {
    const owner = await customerA.get(`/v1/projects/${world.projectA.id}`)
    const member = await customerAMember.get(`/v1/projects/${world.projectA.id}`)
    expect(owner.body.data.capabilities.canInviteTeam).toBe(true)
    expect(member.body.data.capabilities.canInviteTeam).toBe(false)
  })
})

describe('inviting a new address from a project', () => {
  const email = 'new-person@test.local'

  it('creates the account with the name typed, no password, and emails a link to the project', async () => {
    const response = await invite(customerA, {
      email: 'New-Person@Test.local',
      projectId: world.projectA.id,
      message: 'Welcome aboard',
    })
    expect(response.status).toBe(201)
    expect(response.body.data.kind).toBe('invited')

    const account = await prisma.user.findUnique({
      where: { email },
      select: {
        role: true,
        firstName: true,
        lastName: true,
        passwordHash: true,
        emailVerifiedAt: true,
      },
    })
    expect(account).toEqual({
      role: 'CUSTOMER',
      firstName: 'Nia',
      lastName: 'Invitee',
      passwordHash: null,
      emailVerifiedAt: null,
    })
    // Not on the team until they set a password.
    expect(
      await prisma.organisationMember.count({
        where: { user: { email }, organisationId: world.orgA.id },
      }),
    ).toBe(0)

    const mail = sent.filter((m) => m.to === email).at(-1)!
    expect(mail.text).toContain(`?project=${world.projectA.id}`)
    expect(mail.text).toContain('Welcome aboard')
    expect(tokenMailedTo(email)).toBeTruthy()
  })

  it('requires a first name when the invite creates the account', async () => {
    const response = await invite(customerA, { email: 'nameless@test.local', firstName: undefined })
    expect(response.status).toBe(422)
    expect(await prisma.user.count({ where: { email: 'nameless@test.local' } })).toBe(0)
  })

  it('cannot sign in before the link is used', async () => {
    const response = await anon().post('/v1/auth/login').send({ email, password: PASSWORD })
    expect(response.status).toBe(401)
  })

  it('previews the invitation without signing anyone in', async () => {
    const response = await preview(tokenMailedTo(email))
    expect(response.status).toBe(200)
    expect(response.body.data).toMatchObject({
      email,
      hasAccount: false,
      firstName: 'Nia',
      lastName: 'Invitee',
    })
    expect(response.headers['set-cookie']).toBeUndefined()
  })

  it('sets the password and details, joins the team and signs in, once', async () => {
    const token = tokenMailedTo(email)
    const response = await complete(token)
    expect(response.status).toBe(201)
    expect(response.headers['set-cookie']).toBeDefined()
    expect(response.body.data.user).toMatchObject({
      email,
      role: 'CUSTOMER',
      status: 'ACTIVE',
      emailVerified: true,
      firstName: 'Nia',
      lastName: 'Changed',
    })
    const membership = await prisma.organisationMember.findFirst({
      where: { user: { email } },
      select: { organisationId: true, orgRole: true, joinedAt: true },
    })
    expect(membership).toMatchObject({ organisationId: world.orgA.id, orgRole: 'MEMBER' })
    expect(membership?.joinedAt).toBeInstanceOf(Date)

    // The session it opened reaches the project.
    const project = await anon()
      .get(`/v1/projects/${world.projectA.id}`)
      .set('authorization', `Bearer ${response.body.data.accessToken}`)
    expect(project.status).toBe(200)

    // The password they chose now works the normal way.
    const login = await anon().post('/v1/auth/login').send({ email, password: NEW_PASSWORD })
    expect(login.status).toBe(200)

    // The link is spent.
    expect((await complete(token, { password: 'Hijack-Attempt-Pass-99!' })).status).toBe(409)
    expect((await preview(token)).status).toBe(409)
  })
})

describe('inviting an address that already has an account', () => {
  it('adds them at once, emails a sign-in notice and leaves the account untouched', async () => {
    const before = await prisma.user.findUniqueOrThrow({
      where: { id: world.customerB.id },
      select: { passwordHash: true, firstName: true, lastName: true },
    })
    const response = await invite(customerA, {
      email: world.customerB.email,
      firstName: 'Overwritten',
      lastName: 'Name',
      projectId: world.projectA.id,
    })
    expect(response.status).toBe(201)
    expect(response.body.data.kind).toBe('added')
    // Nothing about the account beyond what the inviter typed comes back.
    expect(response.body.data.member.user).not.toHaveProperty('firstName')

    const membership = await prisma.organisationMember.findFirst({
      where: { organisationId: world.orgA.id, userId: world.customerB.id },
      select: { joinedAt: true },
    })
    expect(membership?.joinedAt).toBeInstanceOf(Date)
    expect(
      await prisma.user.findUniqueOrThrow({
        where: { id: world.customerB.id },
        select: { passwordHash: true, firstName: true, lastName: true },
      }),
    ).toEqual(before)
    expect(
      await prisma.organisationInvitation.count({ where: { email: world.customerB.email } }),
    ).toBe(0)

    const mail = sent.filter((m) => m.to === world.customerB.email).at(-1)!
    expect(mail.text).toContain('/login?next=')
    expect(mail.text).not.toContain('/invitations/')
  })

  it('refuses a tester account', async () => {
    const response = await invite(customerA, { email: world.testerUnassigned.email })
    expect(response.status).toBe(400)
    expect(
      await prisma.organisationMember.count({ where: { userId: world.testerUnassigned.id } }),
    ).toBe(0)
  })

  it('never lets an invitation link set the password of an account that can sign in', async () => {
    const token = await rawInvitation(world.customerAMember.email, {})
    const before = await prisma.user.findUniqueOrThrow({
      where: { id: world.customerAMember.id },
      select: { passwordHash: true },
    })
    const response = await complete(token)
    expect(response.status).toBe(409)
    expect(response.body.error.message).toMatch(/sign in/i)
    expect(response.headers['set-cookie']).toBeUndefined()
    expect(
      await prisma.user.findUniqueOrThrow({
        where: { id: world.customerAMember.id },
        select: { passwordHash: true },
      }),
    ).toEqual(before)
    expect((await preview(token)).body.data).toMatchObject({ hasAccount: true, firstName: null })
  })

  it('withdrawing an invitation keeps an account that can sign in', async () => {
    const row = await prisma.organisationInvitation.findFirstOrThrow({
      where: { email: world.customerAMember.email },
      select: { id: true },
    })
    const response = await customerA.delete(
      `/v1/organisations/${world.orgA.id}/invitations/${row.id}`,
    )
    expect(response.status).toBe(200)
    expect(await prisma.user.count({ where: { id: world.customerAMember.id } })).toBe(1)
  })
})

describe('used, expired, withdrawn and resent links', () => {
  it('refuses a withdrawn or expired invitation, and an unknown link', async () => {
    const withdrawn = await rawInvitation('withdrawn@test.local', { revokedAt: new Date() })
    const expired = await rawInvitation('expired@test.local', {
      expiresAt: new Date(Date.now() - DAY),
    })
    expect((await complete(withdrawn)).status).toBe(409)
    expect((await complete(expired)).status).toBe(409)
    expect((await complete('x'.repeat(43))).status).toBe(404)
    expect((await preview(expired)).status).toBe(409)
    expect(
      await prisma.user.count({
        where: { email: { in: ['withdrawn@test.local', 'expired@test.local'] } },
      }),
    ).toBe(0)
  })

  it('requires the terms to be accepted', async () => {
    await invite(customerA, { email: 'no-terms@test.local' })
    const response = await complete(tokenMailedTo('no-terms@test.local'), { acceptedTerms: false })
    expect(response.status).toBe(422)
  })

  it('resending replaces the link: the old one stops working, the new one works', async () => {
    const email = 'resend@test.local'
    await invite(customerA, { email })
    const first = tokenMailedTo(email)
    // A resend carries no name: the account already has one.
    const again = await invite(customerA, { email, firstName: undefined, lastName: undefined })
    expect(again.status).toBe(201)
    const second = tokenMailedTo(email)
    expect(second).not.toBe(first)
    expect((await preview(first)).status).toBe(404)
    expect((await complete(second)).status).toBe(201)
  })

  it('withdrawing removes the account the invitation created, if it was never used', async () => {
    const email = 'withdraw-me@test.local'
    await invite(customerA, { email })
    const token = tokenMailedTo(email)
    const row = await prisma.organisationInvitation.findFirstOrThrow({
      where: { email },
      select: { id: true },
    })
    const response = await customerA.delete(
      `/v1/organisations/${world.orgA.id}/invitations/${row.id}`,
    )
    expect(response.status).toBe(200)
    expect(await prisma.user.count({ where: { email } })).toBe(0)
    expect((await complete(token)).status).toBe(409)
  })
})

describe('accounts an invitation must never revive or delete', () => {
  const withdraw = async (client: Client, organisationId: string, email: string) => {
    const row = await prisma.organisationInvitation.findFirstOrThrow({
      where: { organisationId, email },
      select: { id: true },
    })
    return client.delete(`/v1/organisations/${organisationId}/invitations/${row.id}`)
  }

  it('a migrated, password-less ARCHIVED account cannot complete and survives Withdraw', async () => {
    const email = 'legacy-archived@test.local'
    const legacy = await prisma.user.create({
      data: { email, role: 'CUSTOMER', status: 'ARCHIVED', legacyId: 'legacy-9001' },
      select: { id: true },
    })
    const token = await rawInvitation(email, {})
    expect((await preview(token)).status).toBe(409)
    const response = await complete(token)
    expect(response.status).toBe(409)
    expect(response.headers['set-cookie']).toBeUndefined()
    expect(
      await prisma.user.findUniqueOrThrow({
        where: { id: legacy.id },
        select: { status: true, passwordHash: true },
      }),
    ).toEqual({ status: 'ARCHIVED', passwordHash: null })

    expect((await withdraw(customerA, world.orgA.id, email)).status).toBe(200)
    expect(await prisma.user.count({ where: { id: legacy.id } })).toBe(1)
  })

  it('a pre-created account suspended before the link is used cannot complete', async () => {
    const email = 'suspended-invitee@test.local'
    await invite(customerA, { email })
    const token = tokenMailedTo(email)
    await prisma.user.update({ where: { email }, data: { status: 'SUSPENDED' } })
    const response = await complete(token)
    expect(response.status).toBe(409)
    expect(
      await prisma.user.findUniqueOrThrow({
        where: { email },
        select: { status: true, passwordHash: true },
      }),
    ).toEqual({ status: 'SUSPENDED', passwordHash: null })

    // A platform decision about the account: Withdraw leaves it alone.
    expect((await withdraw(customerA, world.orgA.id, email)).status).toBe(200)
    expect(await prisma.user.count({ where: { email } })).toBe(1)
  })

  it('a Google-only account is refused at complete and kept by Withdraw', async () => {
    const email = 'google-only@test.local'
    const google = await prisma.user.create({
      data: {
        email,
        role: 'CUSTOMER',
        status: 'ACTIVE',
        emailVerifiedAt: new Date(),
        oauthAccounts: { create: { provider: 'google', providerSubject: 'google-sub-1' } },
      },
      select: { id: true },
    })
    const token = await rawInvitation(email, {})
    const response = await complete(token)
    expect(response.status).toBe(409)
    expect(response.body.error.message).toMatch(/sign in/i)
    expect(
      await prisma.user.findUniqueOrThrow({
        where: { id: google.id },
        select: { passwordHash: true },
      }),
    ).toEqual({ passwordHash: null })

    expect((await withdraw(customerA, world.orgA.id, email)).status).toBe(200)
    expect(await prisma.user.count({ where: { id: google.id } })).toBe(1)
  })

  it('Withdraw keeps a migrated or Google-linked account even while it looks fresh', async () => {
    // Each differs from an invitation-made account in one field only.
    const migrated = await prisma.user.create({
      data: { email: 'legacy-pending@test.local', role: 'CUSTOMER', legacyId: 'legacy-9002' },
      select: { id: true, email: true },
    })
    const googleLinked = await prisma.user.create({
      data: {
        email: 'google-pending@test.local',
        role: 'CUSTOMER',
        oauthAccounts: { create: { provider: 'google', providerSubject: 'google-sub-2' } },
      },
      select: { id: true, email: true },
    })
    for (const account of [migrated, googleLinked]) {
      await rawInvitation(account.email, {})
      expect((await withdraw(customerA, world.orgA.id, account.email)).status).toBe(200)
      expect(await prisma.user.count({ where: { id: account.id } })).toBe(1)
    }
  })

  it("keeps the account while another organisation's invitation is still open", async () => {
    const email = 'two-orgs@test.local'
    await invite(customerA, { email })
    const fromB = await customerB.post(`/v1/organisations/${world.orgB.id}/invitations`, {
      email,
      orgRole: 'MEMBER',
    })
    expect(fromB.status).toBe(201)

    expect((await withdraw(customerA, world.orgA.id, email)).status).toBe(200)
    expect(await prisma.user.count({ where: { email } })).toBe(1)
    // Org B's link still works for the account org A's invitation created.
    expect((await preview(tokenMailedTo(email))).status).toBe(200)

    // Once the last open invitation goes, so does the unused account.
    expect((await withdraw(customerB, world.orgB.id, email)).status).toBe(200)
    expect(await prisma.user.count({ where: { email } })).toBe(0)
  })
})
