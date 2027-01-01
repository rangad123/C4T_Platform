import { beforeEach, afterAll, describe, expect, it } from 'vitest'
import { AssignmentStatus, DeviceType, Role, TesterStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * Round 9, testers lane: what a tester sees of their own roster, editing a
 * device, answering an invitation, bringing a tester back, and the scope of
 * admin-side ratings and badges.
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

/** subAdminLimited, holding exactly these codes. Grants are read per request. */
async function subAdminWith(codes: string[]): Promise<Client> {
  await prisma.userPermission.deleteMany({ where: { userId: world.subAdminLimited.id } })
  const permissions = await prisma.permission.findMany({
    where: { code: { in: codes } },
    select: { id: true },
  })
  await prisma.userPermission.createMany({
    data: permissions.map((p) => ({ userId: world.subAdminLimited.id, permissionId: p.id })),
  })
  return Client.signIn(world.subAdminLimited.email)
}

/** A second build on project A, with testerActive invited to it, then archived. */
async function archivedBuildWithInvitation(): Promise<string> {
  const build = await prisma.build.create({
    data: { projectId: world.projectA.id, name: 'Second build' },
    select: { id: true },
  })
  await prisma.projectAssignment.create({
    data: {
      projectId: world.projectA.id,
      buildId: build.id,
      testerId: world.testerActive.id,
      status: AssignmentStatus.INVITED,
    },
  })
  await prisma.build.update({ where: { id: build.id }, data: { deletedAt: new Date() } })
  return build.id
}

describe('a tester never sees rows on an archived build', () => {
  it('my-assignments leaves out the archived build', async () => {
    await archivedBuildWithInvitation()
    const tester = await Client.signIn(world.testerActive.email)
    const res = await tester.get('/v1/projects/my-assignments')
    expect(res.status).toBe(200)
    const builds = (res.body.data as { build: { id: string } }[]).map((r) => r.build.id)
    expect(builds).toEqual([world.projectA.buildId])
  })

  it('the project page does not land on it or list it', async () => {
    const archived = await archivedBuildWithInvitation()
    const tester = await Client.signIn(world.testerActive.email)
    const res = await tester.get(`/v1/projects/${world.projectA.id}?buildId=${archived}`)
    expect(res.status).toBe(200)
    expect(res.body.data.activeBuildId).toBe(world.projectA.buildId)
    expect(res.body.data.capabilities.myAssignmentStatus).toBe(AssignmentStatus.ACTIVE)
    const mine = (res.body.data.myAssignments as { buildId: string }[]).map((a) => a.buildId)
    expect(mine).toEqual([world.projectA.buildId])
  })
})

describe('my-assignments takes several statuses', () => {
  it('asks for the live rows only', async () => {
    // testerActive: ACTIVE on project A, plus a declined row on project B.
    await prisma.projectAssignment.create({
      data: {
        projectId: world.projectB.id,
        buildId: world.projectB.buildId,
        testerId: world.testerActive.id,
        status: AssignmentStatus.DECLINED,
      },
    })
    const tester = await Client.signIn(world.testerActive.email)
    const res = await tester.get('/v1/projects/my-assignments?status=ACCEPTED,ACTIVE&limit=100')
    expect(res.status).toBe(200)
    const rows = res.body.data as { status: string; project: { id: string } }[]
    expect(rows.map((r) => r.status)).toEqual([AssignmentStatus.ACTIVE])
    expect(rows[0]!.project.id).toBe(world.projectA.id)
  })
})

describe('editing a device', () => {
  it('clears a field the tester emptied', async () => {
    const tester = await Client.signIn(world.testerUnassigned.email)
    const added = await tester.post('/v1/testers/me/devices', {
      type: DeviceType.MOBILE,
      manufacturer: 'Google',
      model: 'Pixel 7a',
      ramGb: '8 GB',
      osVersion: '14',
    })
    expect(added.status).toBe(201)

    // The edit form leaves out a box that was emptied.
    const saved = await tester.patch(`/v1/testers/me/devices/${added.body.data.id}`, {
      type: DeviceType.MOBILE,
      manufacturer: 'Google',
      model: 'Pixel 7a',
    })
    expect(saved.status).toBe(200)
    expect(saved.body.data.ramGb).toBeNull()
    expect(saved.body.data.osVersion).toBeNull()
    expect(saved.body.data.manufacturer).toBe('Google')
  })
})

describe('answering an invitation', () => {
  const inviteRow = () =>
    prisma.projectAssignment.findFirstOrThrow({
      where: { projectId: world.projectA.id, testerId: world.testerInvited.id },
      select: { status: true, notes: true },
    })

  it("sends the tester's note to the delivery side and keeps the inviter's note", async () => {
    await prisma.projectAssignment.updateMany({
      where: { projectId: world.projectA.id, testerId: world.testerInvited.id },
      data: { notes: 'Please cover checkout on Android' },
    })
    const tester = await Client.signIn(world.testerInvited.email)
    const res = await tester.post(`/v1/projects/${world.projectA.id}/respond`, {
      buildId: world.projectA.buildId,
      response: AssignmentStatus.ACCEPTED,
      notes: 'I can start on Monday',
    })
    expect(res.status).toBe(200)
    expect((await inviteRow()).notes).toBe('Please cover checkout on Android')

    const notice = await prisma.notification.findFirst({
      where: { userId: world.admin.id, title: { contains: 'accepted' } },
      select: { body: true },
    })
    expect(notice?.body).toBe('I can start on Monday')
  })

  it('cannot be accepted by a tester sent back to pending; declining still works', async () => {
    await prisma.testerProfile.update({
      where: { userId: world.testerInvited.id },
      data: { status: TesterStatus.PENDING },
    })
    const tester = await Client.signIn(world.testerInvited.email)
    const accept = await tester.post(`/v1/projects/${world.projectA.id}/respond`, {
      buildId: world.projectA.buildId,
      response: AssignmentStatus.ACCEPTED,
    })
    expect(accept.status).toBe(403)
    expect(accept.body.error.message).toMatch(/not verified/)
    expect((await inviteRow()).status).toBe(AssignmentStatus.INVITED)

    const decline = await tester.post(`/v1/projects/${world.projectA.id}/respond`, {
      buildId: world.projectA.buildId,
      response: AssignmentStatus.DECLINED,
    })
    expect(decline.status).toBe(200)
  })

  it('cannot be accepted before the NDA', async () => {
    await prisma.testerProfile.update({
      where: { userId: world.testerInvited.id },
      data: { ndaAcceptedAt: null },
    })
    const tester = await Client.signIn(world.testerInvited.email)
    const accept = await tester.post(`/v1/projects/${world.projectA.id}/respond`, {
      buildId: world.projectA.buildId,
      response: AssignmentStatus.ACCEPTED,
    })
    expect(accept.status).toBe(403)
    expect(accept.body.error.message).toMatch(/NDA/)
  })
})

describe('bringing a tester back from the roster panel', () => {
  it('is a fresh invitation the tester hears about', async () => {
    const declinedAt = new Date('2026-01-05T00:00:00Z')
    await prisma.projectAssignment.updateMany({
      where: { projectId: world.projectA.id, testerId: world.testerInvited.id },
      data: { status: AssignmentStatus.DECLINED, respondedAt: declinedAt, invitedAt: declinedAt },
    })
    const before = Date.now()
    const res = await admin.patch(
      `/v1/projects/${world.projectA.id}/assignments/${world.testerInvited.id}`,
      { buildId: world.projectA.buildId, status: AssignmentStatus.INVITED },
    )
    expect(res.status).toBe(200)
    const row = await prisma.projectAssignment.findFirstOrThrow({
      where: { projectId: world.projectA.id, testerId: world.testerInvited.id },
      select: { status: true, respondedAt: true, invitedAt: true },
    })
    expect(row.status).toBe(AssignmentStatus.INVITED)
    expect(row.respondedAt).toBeNull()
    expect(row.invitedAt.getTime()).toBeGreaterThanOrEqual(before - 1000)

    const told = await prisma.notification.count({
      where: { userId: world.testerInvited.id, type: 'PROJECT_ASSIGNED' },
    })
    expect(told).toBe(1)
  })
})

describe('admin-side ratings and badges stay inside the author’s projects', () => {
  const scoped = ['project.read', 'project.assign', 'project.scope_to_assigned', 'tester.read']

  it('a scoped sub-admin cannot rate or badge on a project they do not manage', async () => {
    const sub = await subAdminWith(scoped)
    const rating = await sub.post('/v1/ratings', {
      subjectType: 'TESTER',
      subjectUserId: world.testerActive.id,
      projectId: world.projectA.id,
      score: 1,
    })
    // One rule with the access lane: the same answer as a missing project.
    expect(rating.status).toBe(400)
    expect(rating.body.error.message).toBe('Project does not exist')

    const badge = await prisma.badge.create({
      data: { slug: 'r9-hunter', name: 'Bug hunter' },
      select: { id: true },
    })
    const award = await sub.post('/v1/badges/awards', {
      badgeId: badge.id,
      testerUserId: world.testerActive.id,
      projectId: world.projectA.id,
    })
    expect(award.status).toBe(400)
    expect(await prisma.rating.count()).toBe(0)
    expect(await prisma.testerBadge.count()).toBe(0)
  })

  it('still rates on a project they manage', async () => {
    await prisma.managerAssignment.create({
      data: { managerId: world.subAdminLimited.id, projectId: world.projectA.id },
    })
    const sub = await subAdminWith(scoped)
    const rating = await sub.post('/v1/ratings', {
      subjectType: 'TESTER',
      subjectUserId: world.testerActive.id,
      projectId: world.projectA.id,
      score: 4,
    })
    expect(rating.status).toBe(201)
  })
})

describe('global devices and browsers list testers only', () => {
  it('leaves out a profile whose account is no longer a tester', async () => {
    const profile = await prisma.testerProfile.findUniqueOrThrow({
      where: { userId: world.testerUnassigned.id },
      select: { id: true },
    })
    await prisma.testerDevice.create({
      data: { testerProfileId: profile.id, type: DeviceType.MOBILE, model: 'Moved on phone' },
    })
    await prisma.user.update({
      where: { id: world.testerUnassigned.id },
      data: { role: Role.CUSTOMER },
    })
    const res = await admin.get('/v1/testers/devices')
    expect(res.status).toBe(200)
    const models = (res.body.data as { model: string }[]).map((d) => d.model)
    expect(models).not.toContain('Moved on phone')
  })
})
