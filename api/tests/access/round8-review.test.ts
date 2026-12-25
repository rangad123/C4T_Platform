import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import { AssignmentStatus, ProjectStatus, Role, TransactionType, UserStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { PERMISSIONS } from '../../src/config/permissions.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/** Review findings on round 8: the seat cap under parallel requests, and a scoped sub-admin's ledger rows. */

let w: World
let admin: Client

async function makeTester(email: string) {
  const user = await prisma.user.create({
    data: {
      email,
      passwordHash: await hashPassword(PASSWORD),
      role: Role.TESTER,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName: 'Seat',
      lastName: 'Tester',
    },
    select: { id: true },
  })
  await prisma.testerProfile.create({
    data: { userId: user.id, status: 'ACTIVE', verifiedAt: new Date(), ndaAcceptedAt: new Date() },
  })
  return user.id
}

async function cappedProject(reference: string, maxTesters: number) {
  const project = await prisma.project.create({
    data: {
      reference,
      organisationId: w.orgA.id,
      createdById: w.customerA.id,
      title: `Capped ${reference}`,
      instructions: 'Test it',
      status: ProjectStatus.IN_PROGRESS,
      maxTesters,
      builds: { create: { name: 'Only build', isDefault: true } },
    },
    select: { id: true, builds: { select: { id: true } } },
  })
  return { projectId: project.id, buildId: project.builds[0]!.id }
}

async function seated(projectId: string): Promise<number> {
  const rows = await prisma.projectAssignment.findMany({
    where: {
      projectId,
      status: { notIn: [AssignmentStatus.REMOVED, AssignmentStatus.DECLINED] },
    },
    distinct: ['testerId'],
    select: { testerId: true },
  })
  return rows.length
}

beforeAll(async () => {
  await resetDatabase()
  w = await seedWorld()
  admin = await Client.signIn(w.admin.email)
}, 60_000)

afterAll(async () => {
  await prisma.$disconnect()
})

describe('the tester cap holds under parallel requests', () => {
  it('four removed testers set ACTIVE at once on a project capped at 5 with 4 seated end at 5', async () => {
    const { projectId, buildId } = await cappedProject('C4T-SEAT-0001', 5)
    const testers: string[] = []
    for (let i = 0; i < 8; i++) testers.push(await makeTester(`seat-a-${i}@test.local`))
    await prisma.projectAssignment.createMany({
      data: testers.map((testerId, i) => ({
        projectId,
        buildId,
        testerId,
        status: i < 4 ? AssignmentStatus.ACTIVE : AssignmentStatus.REMOVED,
      })),
    })

    // What the admin bulk action does: four PATCHes in flight together.
    const results = await Promise.all(
      testers.slice(4).map((testerId) =>
        admin.patch(`/v1/projects/${projectId}/assignments/${testerId}`, {
          buildId,
          status: 'ACTIVE',
        }),
      ),
    )
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409])
    expect(await seated(projectId)).toBe(5)
  })

  it('two invitations at once onto the last seat seat one tester', async () => {
    const { projectId, buildId } = await cappedProject('C4T-SEAT-0002', 1)
    const first = await makeTester('seat-b-1@test.local')
    const second = await makeTester('seat-b-2@test.local')
    const results = await Promise.all(
      [first, second].map((testerId) =>
        admin.post(`/v1/projects/${projectId}/assignments`, { testerIds: [testerId], buildId }),
      ),
    )
    expect(results.map((r) => r.status).sort()).toEqual([201, 409])
    expect(await seated(projectId)).toBe(1)
  })
})

describe('a scoped sub-admin records money only on their own customer', () => {
  let scoped: Client

  beforeAll(async () => {
    const user = await prisma.user.create({
      data: {
        email: 'sub-scoped-money@test.local',
        passwordHash: await hashPassword(PASSWORD),
        role: Role.SUB_ADMIN,
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
        firstName: 'Sub',
        lastName: 'Money',
      },
      select: { id: true },
    })
    const permissions = await prisma.permission.findMany({
      where: {
        code: {
          in: [
            PERMISSIONS.TRANSACTION_READ,
            PERMISSIONS.TRANSACTION_WRITE,
            PERMISSIONS.PROJECT_SCOPE_TO_ASSIGNED,
          ],
        },
      },
      select: { id: true },
    })
    await prisma.userPermission.createMany({
      data: permissions.map((p) => ({ userId: user.id, permissionId: p.id })),
    })
    await prisma.managerAssignment.create({
      data: { managerId: user.id, projectId: w.projectA.id },
    })
    scoped = await Client.signIn('sub-scoped-money@test.local')
  })

  const entry = (extra: object) => ({
    type: TransactionType.ADJUSTMENT,
    amountMinor: 1_000,
    currency: 'INR',
    description: 'Scoped entry',
    ...extra,
  })

  it("refuses their project paired with another customer's organisation", async () => {
    const res = await scoped.post(
      '/v1/transactions',
      entry({ projectId: w.projectA.id, organisationId: w.orgB.id }),
    )
    expect(res.status).toBe(403)
    expect(await prisma.transaction.count({ where: { organisationId: w.orgB.id } })).toBe(0)
  })

  it("refuses another customer's organisation on its own", async () => {
    const res = await scoped.post('/v1/transactions', entry({ organisationId: w.orgB.id }))
    expect(res.status).toBe(403)
  })

  it('still records on their project with its own organisation, or that organisation alone', async () => {
    const paired = await scoped.post(
      '/v1/transactions',
      entry({ projectId: w.projectA.id, organisationId: w.orgA.id }),
    )
    expect(paired.status, JSON.stringify(paired.body)).toBe(201)
    const orgOnly = await scoped.post('/v1/transactions', entry({ organisationId: w.orgA.id }))
    expect(orgOnly.status, JSON.stringify(orgOnly.body)).toBe(201)
  })
})
