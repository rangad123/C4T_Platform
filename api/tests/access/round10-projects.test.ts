import { beforeAll, afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AssignmentStatus, OrgMemberRole, ProjectStatus, Role, UserStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { hashPassword } from '../../src/lib/password.js'
import { Client } from '../helpers/client.js'

/**
 * Round 10, projects lane: team owners who no longer stand for anyone, an admin answering an
 * invitation past the tester's own checks, rows on archived builds in notices and counts, and two
 * status moves at once.
 */

let w: World
let admin: Client
let custA: Client
let tActive: Client
let tInvited: Client

async function makeAccount(email: string, role: Role) {
  return prisma.user.create({
    data: {
      email,
      role,
      status: UserStatus.ACTIVE,
      firstName: email.split('@')[0],
      passwordHash: await hashPassword(PASSWORD),
      emailVerifiedAt: new Date(),
    },
    select: { id: true, email: true },
  })
}

async function setProjectStatus(id: string, status: ProjectStatus) {
  await prisma.project.update({ where: { id }, data: { status } })
}

async function noticesFor(userId: string, titlePart: string) {
  return prisma.notification.count({ where: { userId, title: { contains: titlePart } } })
}

beforeAll(async () => {
  await resetDatabase()
  w = await seedWorld()
  ;[admin, custA, tActive, tInvited] = await Promise.all([
    Client.signIn(w.admin.email),
    Client.signIn(w.customerA.email),
    Client.signIn(w.testerActive.email),
    Client.signIn(w.testerInvited.email),
  ])
}, 60_000)

afterAll(async () => {
  await prisma.$disconnect()
})

afterEach(async () => {
  await setProjectStatus(w.projectA.id, ProjectStatus.IN_PROGRESS)
})

describe('a team keeps an owner who can act', () => {
  let closedOwner: { id: string }
  let testerOwner: { id: string }

  beforeAll(async () => {
    // A second owner whose account was archived, and an owner row left on an account that
    // became a tester. Neither opens the team (assertOrgAccess), so neither is "another owner".
    closedOwner = await makeAccount('closed-owner@test.local', Role.CUSTOMER)
    testerOwner = await makeAccount('tester-owner@test.local', Role.TESTER)
    await prisma.organisationMember.createMany({
      data: [
        { organisationId: w.orgA.id, userId: closedOwner.id, orgRole: OrgMemberRole.OWNER },
        { organisationId: w.orgA.id, userId: testerOwner.id, orgRole: OrgMemberRole.OWNER },
      ],
    })
    await prisma.user.update({
      where: { id: closedOwner.id },
      data: { status: UserStatus.ARCHIVED, deletedAt: new Date() },
    })
  })

  it('refuses to demote or remove the only live owner', async () => {
    const demote = await custA.patch(`/v1/organisations/${w.orgA.id}/members/${w.customerA.id}`, {
      orgRole: OrgMemberRole.MEMBER,
    })
    expect(demote.status).toBe(409)
    const remove = await admin.delete(`/v1/organisations/${w.orgA.id}/members/${w.customerA.id}`)
    expect(remove.status).toBe(409)

    const row = await prisma.organisationMember.findUniqueOrThrow({
      where: { organisationId_userId: { organisationId: w.orgA.id, userId: w.customerA.id } },
    })
    expect(row.orgRole).toBe(OrgMemberRole.OWNER)
  })

  it('still lets the dead owner rows go, and a real second owner take over', async () => {
    const dropTester = await custA.delete(
      `/v1/organisations/${w.orgA.id}/members/${testerOwner.id}`,
    )
    expect(dropTester.status).toBe(204)

    const promote = await custA.patch(
      `/v1/organisations/${w.orgA.id}/members/${w.customerAMember.id}`,
      { orgRole: OrgMemberRole.OWNER },
    )
    expect(promote.status).toBe(200)
    const demote = await custA.patch(`/v1/organisations/${w.orgA.id}/members/${w.customerA.id}`, {
      orgRole: OrgMemberRole.MEMBER,
    })
    expect(demote.status).toBe(200)
  })

  // Put the seed back for the tests below, whatever happened above.
  afterAll(async () => {
    for (const [userId, orgRole] of [
      [w.customerA.id, OrgMemberRole.OWNER],
      [w.customerAMember.id, OrgMemberRole.MEMBER],
    ] as const) {
      await prisma.organisationMember.upsert({
        where: { organisationId_userId: { organisationId: w.orgA.id, userId } },
        create: { organisationId: w.orgA.id, userId, orgRole },
        update: { orgRole },
      })
    }
    await prisma.organisationMember.deleteMany({
      where: { userId: { in: [closedOwner.id, testerOwner.id] } },
    })
  })
})

describe('an owner row left on a tester is told nothing about the team', () => {
  let leftover: { id: string }

  beforeAll(async () => {
    // A customer owner whose account was moved to tester: the team row stays behind.
    leftover = await makeAccount('ex-customer@test.local', Role.TESTER)
    await prisma.organisationMember.create({
      data: { organisationId: w.orgA.id, userId: leftover.id, orgRole: OrgMemberRole.OWNER },
    })
  })

  it('a status change reaches the real owner only', async () => {
    await setProjectStatus(w.projectA.id, ProjectStatus.IN_PROGRESS)
    const res = await admin.post(`/v1/projects/${w.projectA.id}/status`, { status: 'PAUSED' })
    expect(res.status).toBe(200)
    expect(await noticesFor(w.customerA.id, 'is now paused')).toBe(1)
    expect(await noticesFor(leftover.id, 'is now paused')).toBe(0)
    await setProjectStatus(w.projectA.id, ProjectStatus.IN_PROGRESS)
  })

  it('a new bug and a comment on it reach the real owner only', async () => {
    const bug = await tActive.post('/v1/bugs', {
      projectId: w.projectA.id,
      title: 'Leftover owner check',
      description: 'A bug whose notice must not reach a tester',
      stepsToReproduce: '1. Open 2. Look',
      expectedResult: 'The expected screen appears',
      actualResult: 'Something else appears',
      severity: 'MEDIUM',
    })
    expect(bug.status).toBe(201)
    expect(await noticesFor(w.customerA.id, 'bug reported on "Project A"')).toBeGreaterThan(0)
    expect(await noticesFor(leftover.id, 'bug reported on "Project A"')).toBe(0)

    const comment = await tActive.post(`/v1/bugs/${bug.body.data.id}/comments`, {
      body: 'More detail on this one',
    })
    expect(comment.status).toBe(201)
    expect(await noticesFor(w.customerA.id, `comment on ${bug.body.data.reference}`)).toBe(1)
    expect(await noticesFor(leftover.id, `comment on ${bug.body.data.reference}`)).toBe(0)
  })

  it('the project contacts a tester sees leave it out', async () => {
    const res = await tActive.get(`/v1/projects/${w.projectA.id}`)
    expect(res.status).toBe(200)
    const ids = (res.body.data.contacts as { id: string }[]).map((c) => c.id)
    expect(ids).toContain(w.customerA.id)
    expect(ids).not.toContain(leftover.id)
  })
})

describe('an admin answering an invitation takes the checks the tester would', () => {
  beforeEach(async () => {
    await prisma.projectAssignment.update({
      where: {
        projectId_buildId_testerId: {
          projectId: w.projectA.id,
          buildId: w.projectA.buildId,
          testerId: w.testerInvited.id,
        },
      },
      data: { status: AssignmentStatus.INVITED, respondedAt: null },
    })
  })

  async function setActive() {
    return admin.patch(`/v1/projects/${w.projectA.id}/assignments/${w.testerInvited.id}`, {
      buildId: w.projectA.buildId,
      status: 'ACTIVE',
    })
  }

  async function invitedStatus() {
    const row = await prisma.projectAssignment.findFirstOrThrow({
      where: { buildId: w.projectA.buildId, testerId: w.testerInvited.id },
      select: { status: true },
    })
    return row.status
  }

  it('refuses to put an invited tester to work on a paused project', async () => {
    // The tester's own acceptance is refused here.
    await setProjectStatus(w.projectA.id, ProjectStatus.PAUSED)
    const own = await tInvited.post(`/v1/projects/${w.projectA.id}/respond`, {
      buildId: w.projectA.buildId,
      response: 'ACCEPTED',
    })
    expect(own.status).toBe(400)

    const res = await setActive()
    expect(res.status).toBe(409)
    expect(await invitedStatus()).toBe(AssignmentStatus.INVITED)
    await setProjectStatus(w.projectA.id, ProjectStatus.IN_PROGRESS)
  })

  it('refuses to put a suspended tester to work', async () => {
    await prisma.testerProfile.update({
      where: { userId: w.testerInvited.id },
      data: { status: 'SUSPENDED' },
    })
    const res = await setActive()
    expect(res.status).toBe(400)
    expect(await invitedStatus()).toBe(AssignmentStatus.INVITED)
    await prisma.testerProfile.update({
      where: { userId: w.testerInvited.id },
      data: { status: 'ACTIVE' },
    })
  })

  it('still activates an invited tester on a running project', async () => {
    const res = await setActive()
    expect(res.status).toBe(200)
    expect(await invitedStatus()).toBe(AssignmentStatus.ACTIVE)
    // Back to the seed's invitation for the tests below.
    await prisma.projectAssignment.updateMany({
      where: { buildId: w.projectA.buildId, testerId: w.testerInvited.id },
      data: { status: AssignmentStatus.INVITED, respondedAt: null },
    })
  })
})

describe('a row on an archived build', () => {
  let archivedTester: { id: string; email: string }
  let buildId: string

  beforeAll(async () => {
    archivedTester = await makeAccount('archived-build-tester@test.local', Role.TESTER)
    await prisma.testerProfile.create({
      data: {
        userId: archivedTester.id,
        status: 'ACTIVE',
        verifiedAt: new Date(),
        ndaAcceptedAt: new Date(),
      },
    })
    const build = await prisma.build.create({
      data: { projectId: w.projectA.id, name: 'Old cycle', deletedAt: new Date() },
      select: { id: true },
    })
    buildId = build.id
    await prisma.projectAssignment.create({
      data: {
        projectId: w.projectA.id,
        buildId,
        testerId: archivedTester.id,
        status: AssignmentStatus.ACTIVE,
      },
    })
  })

  it('gets no status-change notice, while a tester on a live build does', async () => {
    await setProjectStatus(w.projectA.id, ProjectStatus.IN_PROGRESS)
    const res = await admin.post(`/v1/projects/${w.projectA.id}/status`, { status: 'PAUSED' })
    expect(res.status).toBe(200)
    expect(await noticesFor(w.testerActive.id, 'is now paused')).toBeGreaterThan(0)
    expect(await noticesFor(archivedTester.id, 'is now paused')).toBe(0)
    await setProjectStatus(w.projectA.id, ProjectStatus.IN_PROGRESS)
  })

  it('is not counted on the tester or customer dashboard, as the lists leave it out', async () => {
    const tester = await Client.signIn(archivedTester.email)
    const list = await tester.get('/v1/projects/my-assignments')
    expect(list.body.data).toHaveLength(0)
    const stats = await tester.get('/v1/stats/tester')
    expect(stats.body.data.assignments).toEqual({})

    // testerActive is the one active tester on org A's live builds.
    const customer = await custA.get('/v1/stats/customer')
    expect(customer.body.data.activeTestersOnMyProjects).toBe(1)
  })
})

describe('two status moves at once', () => {
  // From SUBMITTED, APPROVED and DRAFT exclude each other: neither is a legal move from the other.
  it('lets exactly one through, and the project ends in that one', async () => {
    for (let round = 0; round < 6; round += 1) {
      await prisma.project.update({
        where: { id: w.projectB.id },
        data: { status: ProjectStatus.SUBMITTED },
      })
      const [approve, back] = await Promise.all([
        admin.post(`/v1/projects/${w.projectB.id}/status`, { status: 'APPROVED' }),
        admin.post(`/v1/projects/${w.projectB.id}/status`, { status: 'DRAFT' }),
      ])
      const won = [approve, back].filter((r) => r.status === 200)
      expect(won).toHaveLength(1)
      const lost = [approve, back].find((r) => r.status !== 200)!
      expect(lost.status).toBe(409)
      const stored = await prisma.project.findUniqueOrThrow({
        where: { id: w.projectB.id },
        select: { status: true },
      })
      expect(stored.status).toBe(won[0]!.body.data.status)
    }
  })
})
