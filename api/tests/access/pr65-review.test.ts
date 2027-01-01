import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AssignmentStatus, Role, TesterStatus, UserStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { PERMISSIONS } from '../../src/config/permissions.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/** Review findings on PR #65 (platform half): each block is refused for the wrong case. */

let world: World
let admin: Client
let seq = 0
const newKey = () => `pr65-key-${Date.now()}-${++seq}`

async function makeUser(role: Role) {
  seq += 1
  return prisma.user.create({
    data: {
      email: `pr65-${role.toLowerCase()}-${seq}@test.local`,
      passwordHash: await hashPassword(PASSWORD),
      role,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName: 'PR65',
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

// ─── Must fix 1: the Users page and a tester suspension ─────────────────────

describe('changing the account status of a tester', () => {
  async function suspendedTester() {
    const user = await makeUser(Role.TESTER)
    await prisma.user.update({ where: { id: user.id }, data: { status: UserStatus.SUSPENDED } })
    await prisma.testerProfile.create({
      data: { userId: user.id, status: TesterStatus.SUSPENDED, countryCode: 'IN' },
    })
    return user
  }

  it('needs tester.suspend to lift or add a suspension', async () => {
    const userWrite = await makeSubAdmin([PERMISSIONS.USER_READ, PERMISSIONS.USER_WRITE])
    const tester = await suspendedTester()

    for (const status of ['ACTIVE', 'PENDING', 'ARCHIVED']) {
      const res = await userWrite.client.post(`/v1/users/${tester.id}/status`, { status })
      expect(res.status).toBe(403)
      expect(res.body.error.message).toMatch(/tester\.suspend/)
    }
    const profile = await prisma.testerProfile.findUniqueOrThrow({ where: { userId: tester.id } })
    expect(profile.status).toBe(TesterStatus.SUSPENDED)
    expect((await prisma.user.findUniqueOrThrow({ where: { id: tester.id } })).status).toBe(
      UserStatus.SUSPENDED,
    )

    // Suspending an active tester from the Users page needs it too.
    const res = await userWrite.client.post(`/v1/users/${world.testerUnassigned.id}/status`, {
      status: 'SUSPENDED',
    })
    expect(res.status).toBe(403)
    expect(
      (
        await prisma.testerProfile.findUniqueOrThrow({
          where: { userId: world.testerUnassigned.id },
        })
      ).status,
    ).toBe(TesterStatus.ACTIVE)
  })

  it('is allowed with tester.suspend, and user.write alone still moves other accounts', async () => {
    const both = await makeSubAdmin([
      PERMISSIONS.USER_READ,
      PERMISSIONS.USER_WRITE,
      PERMISSIONS.TESTER_SUSPEND,
    ])
    const tester = await suspendedTester()
    const res = await both.client.post(`/v1/users/${tester.id}/status`, { status: 'ACTIVE' })
    expect(res.status).toBe(200)
    expect(
      (await prisma.testerProfile.findUniqueOrThrow({ where: { userId: tester.id } })).status,
    ).toBe(TesterStatus.ACTIVE)

    const userWrite = await makeSubAdmin([PERMISSIONS.USER_READ, PERMISSIONS.USER_WRITE])
    const customer = await makeUser(Role.CUSTOMER)
    expect(
      (await userWrite.client.post(`/v1/users/${customer.id}/status`, { status: 'SUSPENDED' }))
        .status,
    ).toBe(200)
    // A tester move that does not touch SUSPENDED needs no tester.suspend.
    const active = await makeUser(Role.TESTER)
    await prisma.testerProfile.create({
      data: { userId: active.id, status: TesterStatus.ACTIVE, countryCode: 'IN' },
    })
    expect(
      (await userWrite.client.post(`/v1/users/${active.id}/status`, { status: 'PENDING' })).status,
    ).toBe(200)
  })
})

// ─── Must fix 2: a scoped sub-admin assigning a manager ─────────────────────

describe('a scoped sub-admin assigning a manager', () => {
  it('reaches only the projects they manage, for anyone they name', async () => {
    const scoped = await makeSubAdmin([
      PERMISSIONS.MANAGER_READ,
      PERMISSIONS.MANAGER_WRITE,
      PERMISSIONS.PROJECT_READ,
      PERMISSIONS.PROJECT_SCOPE_TO_ASSIGNED,
    ])
    await prisma.managerAssignment.create({
      data: { managerId: scoped.id, projectId: world.projectA.id },
    })
    const other = await makeSubAdmin([PERMISSIONS.PROJECT_READ])

    // Outside their projects: another account, or themselves.
    for (const managerId of [other.id, scoped.id]) {
      const res = await scoped.client.post('/v1/managers/assignments', {
        managerId,
        projectId: world.projectB.id,
      })
      expect(res.status).toBe(404)
    }
    expect(await prisma.managerAssignment.count({ where: { projectId: world.projectB.id } })).toBe(
      0,
    )

    // On their own project they can still assign someone.
    const res = await scoped.client.post('/v1/managers/assignments', {
      managerId: other.id,
      projectId: world.projectA.id,
    })
    expect(res.status).toBe(201)
    await prisma.managerAssignment.deleteMany({
      where: { managerId: { in: [scoped.id, other.id] } },
    })
  })
})

// ─── Should fix 3: accepting an invitation while it is being removed ────────

describe('accepting an invitation', () => {
  it('loses to a removal that lands at the same moment', async () => {
    const tester = await Client.signIn(world.testerInvited.email)
    const where = {
      projectId: world.projectA.id,
      buildId: world.projectA.buildId,
      testerId: world.testerInvited.id,
    }
    const row = await prisma.projectAssignment.findFirstOrThrow({ where })
    expect(row.status).toBe(AssignmentStatus.INVITED)

    let accept: Promise<{ status: number }> | null = null
    // An admin removal in progress, as updateAssignment does it: the seat lock,
    // then the row, then the write.
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`project-seats:${world.projectA.id}`}))`
        await tx.$queryRaw`SELECT id FROM project_assignments WHERE id = ${row.id} FOR UPDATE`
        accept = tester
          .post(`/v1/projects/${world.projectA.id}/respond`, {
            buildId: world.projectA.buildId,
            response: 'ACCEPTED',
          })
          .then((res) => res)
        // Long enough for the accept to read the row and reach its write.
        await new Promise((resolve) => setTimeout(resolve, 1_000))
        await tx.projectAssignment.update({
          where: { id: row.id },
          data: { status: AssignmentStatus.REMOVED, removedAt: new Date() },
        })
      },
      { timeout: 10_000 },
    )

    const res = await accept!
    expect(res.status).toBe(409)
    const after = await prisma.projectAssignment.findUniqueOrThrow({ where: { id: row.id } })
    expect(after.status).toBe(AssignmentStatus.REMOVED)
  })
})

// ─── Nice 5: releasing the funds of an archived build ───────────────────────

describe('a scoped sub-admin releasing the funds of an archived build', () => {
  it('can on a project they manage, and cannot on any other', async () => {
    const scoped = await makeSubAdmin([
      PERMISSIONS.TRANSACTION_READ,
      PERMISSIONS.TRANSACTION_WRITE,
      PERMISSIONS.PROJECT_READ,
      PERMISSIONS.PROJECT_SCOPE_TO_ASSIGNED,
    ])
    await prisma.managerAssignment.create({
      data: { managerId: scoped.id, projectId: world.projectB.id },
    })

    async function archivedBuildWithFunds(projectId: string, orgId: string) {
      const build = await prisma.build.create({
        data: { projectId, name: `Archived ${++seq}` },
        select: { id: true },
      })
      expect(
        (
          await admin.post(`/v1/org-finance/organisations/${orgId}/top-ups`, {
            amountMinor: 20_000,
            key: newKey(),
          })
        ).status,
      ).toBe(201)
      expect(
        (
          await admin.post(`/v1/org-finance/builds/${build.id}/lock`, {
            amountMinor: 10_000,
            key: newKey(),
          })
        ).status,
      ).toBe(201)
      await prisma.build.update({ where: { id: build.id }, data: { deletedAt: new Date() } })
      return build.id
    }

    const mine = await archivedBuildWithFunds(world.projectB.id, world.orgB.id)
    const release = await scoped.client.post(`/v1/org-finance/builds/${mine}/release`)
    expect(release.status).toBe(201)
    expect(release.body.data).toMatchObject({ amountMinor: '10000' })

    const notMine = await archivedBuildWithFunds(world.projectA.id, world.orgA.id)
    expect((await scoped.client.post(`/v1/org-finance/builds/${notMine}/release`)).status).toBe(404)
  })
})
