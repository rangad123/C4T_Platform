import { beforeEach, afterAll, describe, expect, it } from 'vitest'
import {
  AssignmentStatus,
  BugSeverity,
  BugStatus,
  ProjectStatus,
  Role,
  TesterStatus,
  UserStatus,
} from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * Places that count or gate on a tester's status, or an assignment's, and
 * must agree with each other and with the states that are really reachable.
 */

let world: World
let admin: Client

beforeEach(async () => {
  await resetDatabase()
  world = await seedWorld()
  admin = await Client.signIn(world.admin.email)
})

afterAll(async () => {
  await resetDatabase()
  await prisma.$disconnect()
})

const profileOf = (userId: string) =>
  prisma.testerProfile.findUniqueOrThrow({ where: { userId }, select: { id: true } })

describe('staffing a project', () => {
  it('takes testers onto a draft or submitted project, and refuses a paused one', async () => {
    for (const status of [ProjectStatus.DRAFT, ProjectStatus.SUBMITTED]) {
      await prisma.project.update({ where: { id: world.projectA.id }, data: { status } })
      await prisma.projectAssignment.deleteMany({ where: { testerId: world.testerUnassigned.id } })
      const res = await admin.post(`/v1/projects/${world.projectA.id}/assignments`, {
        testerIds: [world.testerUnassigned.id],
      })
      expect(res.status, status).toBeLessThan(300)
    }

    await prisma.project.update({
      where: { id: world.projectA.id },
      data: { status: ProjectStatus.PAUSED },
    })
    const paused = await admin.post(`/v1/projects/${world.projectA.id}/assignments`, {
      testerIds: [world.testerOther.id],
    })
    expect(paused.status).toBe(409)
  })
})

describe('tester headcount', () => {
  it('leaves out declined and removed testers, on the list and the project', async () => {
    // Seeded: testerActive (ACTIVE) and testerInvited (INVITED) on project A.
    await prisma.projectAssignment.createMany({
      data: [
        {
          projectId: world.projectA.id,
          buildId: world.projectA.buildId,
          testerId: world.testerOther.id,
          status: AssignmentStatus.DECLINED,
        },
        {
          projectId: world.projectA.id,
          buildId: world.projectA.buildId,
          testerId: world.testerUnassigned.id,
          status: AssignmentStatus.REMOVED,
        },
      ],
    })

    const list = await admin.get('/v1/projects?limit=50')
    expect(list.status).toBe(200)
    const row = list.body.data.find((p: { id: string }) => p.id === world.projectA.id)
    expect(row.distinctTesterCount).toBe(2)

    const one = await admin.get(`/v1/projects/${world.projectA.id}`)
    expect(one.status).toBe(200)
    expect(one.body.data.distinctTesterCount).toBe(2)
  })
})

describe('dashboard figures', () => {
  it("counts every open bug on the customer's organisations, a critical one being fixed included", async () => {
    // Seeded: bugA on project A (NEW, org A). Project B belongs to org B.
    const many = Array.from({ length: 120 }, (_, i) => ({
      reference: `BUG-DASH-${i}`,
      projectId: world.projectA.id,
      buildId: world.projectA.buildId,
      reportedById: world.testerActive.id,
      title: `Report ${i}`,
      description: 'd',
      stepsToReproduce: 's',
      severity: i < 3 ? BugSeverity.CRITICAL : BugSeverity.LOW,
      status: i < 3 ? BugStatus.IN_PROGRESS : i < 110 ? BugStatus.NEW : BugStatus.VERIFIED,
    }))
    await prisma.bug.createMany({ data: many })
    await prisma.bug.create({
      data: {
        ...many[0]!,
        reference: 'BUG-DASH-B',
        projectId: world.projectB.id,
        buildId: world.projectB.buildId,
        reportedById: world.testerOther.id,
      },
    })

    const customer = await Client.signIn(world.customerA.email)
    const res = await customer.get('/v1/stats/customer')
    expect(res.status).toBe(200)
    // 110 open of the 120, plus the seeded bugA; org B's bug is not counted.
    expect(res.body.data.openBugs).toBe(111)
    expect(res.body.data.openCriticalBugs).toBe(3)
  })

  it('counts a tester who accepted as active on the customer dashboard', async () => {
    // Accepting is the only way onto a build; nothing moves a row to ACTIVE.
    await prisma.projectAssignment.updateMany({
      where: { projectId: world.projectA.id, testerId: world.testerActive.id },
      data: { status: AssignmentStatus.ACCEPTED },
    })
    const customer = await Client.signIn(world.customerA.email)
    const res = await customer.get('/v1/stats/customer')
    expect(res.status).toBe(200)
    expect(res.body.data.activeTestersOnMyProjects).toBe(1)
  })

  it("leaves a deleted project's invitations out of the tester's own figures", async () => {
    await prisma.project.update({
      where: { id: world.projectA.id },
      data: { deletedAt: new Date() },
    })
    const tester = await Client.signIn(world.testerInvited.email)
    const res = await tester.get('/v1/stats/tester')
    expect(res.status).toBe(200)
    expect(res.body.data.assignments.INVITED ?? 0).toBe(0)
  })
})

describe('a tester whose role was changed away from TESTER', () => {
  it('is no longer in the pool, the crowd directory, the picker or the counts', async () => {
    const before = await admin.get('/v1/stats/admin')
    const activeBefore = before.body.data.testers.byStatus.ACTIVE as number

    // The profile stays behind after a role change (changing back reuses it).
    await prisma.user.update({
      where: { id: world.testerUnassigned.id },
      data: { role: Role.CUSTOMER },
    })
    const { id: profileId } = await profileOf(world.testerUnassigned.id)

    const pool = await admin.get('/v1/testers?limit=100')
    expect(pool.status).toBe(200)
    expect(pool.body.data.map((t: { id: string }) => t.id)).not.toContain(profileId)

    const picker = await admin.get(
      `/v1/testers/assignment-candidates?buildId=${world.projectA.buildId}&limit=100`,
    )
    expect(picker.status).toBe(200)
    expect(picker.body.data.map((t: { id: string }) => t.id)).not.toContain(profileId)

    const customer = await Client.signIn(world.customerA.email)
    const crowd = await customer.get('/v1/testers/discover?limit=100')
    expect(crowd.status).toBe(200)
    expect(crowd.body.data.map((t: { id: string }) => t.id)).not.toContain(profileId)
    expect((await customer.get(`/v1/testers/discover/${profileId}`)).status).toBe(404)

    const after = await admin.get('/v1/stats/admin')
    expect(after.body.data.testers.byStatus.ACTIVE).toBe(activeBefore - 1)
  })
})

describe('the admin tester record', () => {
  it("lists a suspended tester's past work so it can still be rated", async () => {
    const { id: profileId } = await profileOf(world.testerActive.id)
    await prisma.testerProfile.update({
      where: { id: profileId },
      data: { status: TesterStatus.SUSPENDED },
    })
    await prisma.user.update({
      where: { id: world.testerActive.id },
      data: { status: UserStatus.SUSPENDED },
    })

    const res = await admin.get(`/v1/testers/discover/${profileId}/engagements`)
    expect(res.status).toBe(200)
    expect(res.body.data.map((e: { project: { id: string } }) => e.project.id)).toContain(
      world.projectA.id,
    )

    // A customer still only reaches testers the crowd directory shows.
    const customer = await Client.signIn(world.customerA.email)
    expect((await customer.get(`/v1/testers/discover/${profileId}/engagements`)).status).toBe(404)
  })

  it('does not set ARCHIVED directly, nor bring back an archived profile alone', async () => {
    const { id: profileId } = await profileOf(world.testerUnassigned.id)

    const archive = await admin.patch(`/v1/testers/${profileId}/status`, { status: 'ARCHIVED' })
    expect(archive.status).toBe(422)
    expect(
      (await prisma.testerProfile.findUniqueOrThrow({ where: { id: profileId } })).status,
    ).toBe(TesterStatus.ACTIVE)

    // Archiving the account archives the profile with it.
    expect(
      (await admin.post(`/v1/users/${world.testerUnassigned.id}/status`, { status: 'ARCHIVED' }))
        .status,
    ).toBe(200)
    const revive = await admin.patch(`/v1/testers/${profileId}/status`, { status: 'ACTIVE' })
    expect(revive.status).toBe(409)
    expect(
      (await prisma.testerProfile.findUniqueOrThrow({ where: { id: profileId } })).status,
    ).toBe(TesterStatus.ARCHIVED)
  })

  it('moves a profile archived on its own, whose account is still live', async () => {
    const { id: profileId } = await profileOf(world.testerUnassigned.id)
    await prisma.testerProfile.update({
      where: { id: profileId },
      data: { status: TesterStatus.ARCHIVED },
    })
    const revive = await admin.patch(`/v1/testers/${profileId}/status`, { status: 'ACTIVE' })
    expect(revive.status).toBe(200)
    expect(
      (await prisma.testerProfile.findUniqueOrThrow({ where: { id: profileId } })).status,
    ).toBe(TesterStatus.ACTIVE)
  })
})
