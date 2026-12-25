import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import { OrgMemberRole, OrganisationStatus, Role, UserStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { PERMISSIONS } from '../../src/config/permissions.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * Round 9 owner decisions 46-48 (platform lane pd6), following pd3's access
 * decisions. Each block: refused for the wrong case, still allowed for the right one.
 */

let world: World
let admin: Client
let seq = 0

async function makeUser(role: Role) {
  seq += 1
  return prisma.user.create({
    data: {
      email: `pd6-${role.toLowerCase()}-${seq}@test.local`,
      passwordHash: await hashPassword(PASSWORD),
      role,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName: 'PD6',
      lastName: `User-${seq}`,
    },
    select: { id: true, email: true },
  })
}

async function makeSubAdmin(codes: string[]) {
  const user = await makeUser(Role.SUB_ADMIN)
  const permissions = await prisma.permission.findMany({
    where: { code: { in: codes } },
    select: { id: true },
  })
  await prisma.userPermission.createMany({
    data: permissions.map((p) => ({ userId: user.id, permissionId: p.id })),
  })
  return { id: user.id, client: await Client.signIn(user.email) }
}

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  admin = await Client.signIn(world.admin.email)
})

afterAll(async () => {
  await prisma.$disconnect()
})

// ─── 46: changing a sub-admin's status needs subadmin.manage ────────────────

describe('suspending or archiving a sub-admin', () => {
  const userWrite = [PERMISSIONS.USER_READ, PERMISSIONS.USER_WRITE]

  it('is refused with user.write alone, and the account is unchanged', async () => {
    const actor = await makeSubAdmin(userWrite)
    const target = await makeSubAdmin([PERMISSIONS.PROJECT_READ])

    for (const status of ['SUSPENDED', 'ARCHIVED']) {
      const res = await actor.client.post(`/v1/users/${target.id}/status`, { status })
      expect(res.status).toBe(403)
      expect(res.body.error.message).toMatch(/subadmin\.manage/)
    }
    const row = await prisma.user.findUniqueOrThrow({ where: { id: target.id } })
    expect(row.status).toBe(UserStatus.ACTIVE)
    expect(row.deletedAt).toBeNull()
    expect(
      await prisma.session.count({ where: { userId: target.id, revokedAt: null } }),
    ).toBeGreaterThan(0)

    // Nor can it bring back a sub-admin someone else archived.
    await prisma.user.update({
      where: { id: target.id },
      data: { status: UserStatus.ARCHIVED, deletedAt: new Date() },
    })
    const back = await actor.client.post(`/v1/users/${target.id}/status`, { status: 'ACTIVE' })
    expect(back.status).toBe(403)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: target.id } })).status).toBe(
      UserStatus.ARCHIVED,
    )
  })

  it('is allowed with subadmin.manage, and user.write alone still changes other accounts', async () => {
    const actor = await makeSubAdmin([...userWrite, PERMISSIONS.SUBADMIN_MANAGE])
    const target = await makeSubAdmin([PERMISSIONS.PROJECT_READ])
    expect(
      (await actor.client.post(`/v1/users/${target.id}/status`, { status: 'SUSPENDED' })).status,
    ).toBe(200)
    expect(
      (await actor.client.post(`/v1/users/${target.id}/status`, { status: 'ACTIVE' })).status,
    ).toBe(200)

    const plain = await makeSubAdmin(userWrite)
    const customer = await makeUser(Role.CUSTOMER)
    expect(
      (await plain.client.post(`/v1/users/${customer.id}/status`, { status: 'SUSPENDED' })).status,
    ).toBe(200)
    expect((await admin.post(`/v1/users/${target.id}/status`, { status: 'ARCHIVED' })).status).toBe(
      200,
    )
  })
})

// ─── 47: the last-owner check on a role change and a status change ──────────

describe('removing the only owner of a team by a role change or the status route', () => {
  async function team(options: { member?: boolean; secondOwner?: boolean } = {}) {
    const owner = await makeUser(Role.CUSTOMER)
    const members: { userId: string; orgRole: OrgMemberRole; joinedAt: Date }[] = [
      { userId: owner.id, orgRole: OrgMemberRole.OWNER, joinedAt: new Date() },
    ]
    if (options.member || options.secondOwner) {
      const other = await makeUser(Role.CUSTOMER)
      members.push({
        userId: other.id,
        orgRole: options.secondOwner ? OrgMemberRole.OWNER : OrgMemberRole.MEMBER,
        joinedAt: new Date(),
      })
    }
    seq += 1
    const org = await prisma.organisation.create({
      data: {
        name: `Team ${seq}`,
        slug: `pd6-team-${seq}`,
        status: OrganisationStatus.ACTIVE,
        members: { create: members },
      },
      select: { id: true },
    })
    return { ...owner, orgId: org.id }
  }

  it('refuses a role change away from customer with the same 409', async () => {
    const owner = await team({ member: true })
    for (const role of ['TESTER', 'SUB_ADMIN']) {
      const res = await admin.post(`/v1/users/${owner.id}/role`, { role })
      expect(res.status).toBe(409)
      expect(res.body.error.message).toBe(
        `This person is the only owner of Team ${seq}, which has other members. Make one of them an owner first.`,
      )
    }
    expect((await prisma.user.findUniqueOrThrow({ where: { id: owner.id } })).role).toBe(
      Role.CUSTOMER,
    )
    expect(await prisma.organisationMember.count({ where: { organisationId: owner.orgId } })).toBe(
      2,
    )
  })

  it('refuses archiving or suspending through the status route', async () => {
    const owner = await team({ member: true })
    for (const status of ['ARCHIVED', 'SUSPENDED']) {
      const res = await admin.post(`/v1/users/${owner.id}/status`, { status })
      expect(res.status).toBe(409)
      expect(res.body.error.message).toMatch(/only owner of .*Make one of them an owner first\./)
    }
    const row = await prisma.user.findUniqueOrThrow({ where: { id: owner.id } })
    expect(row.status).toBe(UserStatus.ACTIVE)
    expect(row.deletedAt).toBeNull()
  })

  it('still allows it alone on the team, with another owner, or to another customer-side role', async () => {
    const alone = await team()
    expect((await admin.post(`/v1/users/${alone.id}/role`, { role: 'TESTER' })).status).toBe(200)

    const shared = await team({ secondOwner: true })
    expect((await admin.post(`/v1/users/${shared.id}/status`, { status: 'ARCHIVED' })).status).toBe(
      200,
    )

    const owner = await team({ member: true })
    expect((await admin.post(`/v1/users/${owner.id}/role`, { role: 'USER' })).status).toBe(200)
    expect((await admin.post(`/v1/users/${owner.id}/status`, { status: 'PENDING' })).status).toBe(
      200,
    )
  })

  it('does not count a row left on a tester as an owner', async () => {
    const stale = await team({ member: true })
    await prisma.user.update({ where: { id: stale.id }, data: { role: Role.TESTER } })
    expect((await admin.post(`/v1/users/${stale.id}/status`, { status: 'SUSPENDED' })).status).toBe(
      200,
    )
  })
})

// ─── 48: a scoped sub-admin creates projects only for in-scope organisations ─

describe('creating a project as a sub-admin held to their assigned projects', () => {
  let scoped: { id: string; client: Client }

  beforeAll(async () => {
    scoped = await makeSubAdmin([
      PERMISSIONS.PROJECT_READ,
      PERMISSIONS.PROJECT_WRITE,
      PERMISSIONS.PROJECT_SCOPE_TO_ASSIGNED,
    ])
    await prisma.managerAssignment.create({
      data: { managerId: scoped.id, projectId: world.projectA.id },
    })
  })

  it('is refused for an organisation outside their scope, as if it did not exist', async () => {
    const before = await prisma.project.count()
    const res = await scoped.client.post('/v1/projects', {
      title: 'Out of scope',
      organisationId: world.orgB.id,
    })
    expect(res.status).toBe(404)
    const missing = await scoped.client.post('/v1/projects', {
      title: 'No such organisation',
      organisationId: 'cl0000000000000000000000',
    })
    expect(missing.status).toBe(404)
    expect(missing.body.error.message).toBe(res.body.error.message)
    expect(await prisma.project.count()).toBe(before)
  })

  it('is allowed for their own projects’ organisation; admins and unscoped sub-admins unchanged', async () => {
    const own = await scoped.client.post('/v1/projects', {
      title: 'In scope',
      organisationId: world.orgA.id,
    })
    expect(own.status).toBe(201)

    expect(
      (await admin.post('/v1/projects', { title: 'By admin', organisationId: world.orgB.id }))
        .status,
    ).toBe(201)
    const unscoped = await makeSubAdmin([PERMISSIONS.PROJECT_READ, PERMISSIONS.PROJECT_WRITE])
    expect(
      (
        await unscoped.client.post('/v1/projects', {
          title: 'By unscoped',
          organisationId: world.orgB.id,
        })
      ).status,
    ).toBe(201)
    const gone = await admin.post('/v1/projects', {
      title: 'No such organisation',
      organisationId: 'cl0000000000000000000000',
    })
    expect(gone.status).toBe(400)
  })
})
