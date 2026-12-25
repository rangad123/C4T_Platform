import { beforeEach, afterAll, describe, expect, it } from 'vitest'
import {
  AssignmentStatus,
  ProjectStatus,
  RatingSubjectType,
  TesterStatus,
  UserStatus,
} from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * Round 8, testers lane: account and profile kept in step, the tester
 * permissions split, badge moderation, and roster moves that must pass the
 * same gates as an invitation.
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
  prisma.testerProfile.findUniqueOrThrow({
    where: { userId },
    select: { id: true, status: true },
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

describe('account status and tester profile stay in step (owner 5, 6)', () => {
  it('suspending on Users suspends the profile; reinstating makes it active again', async () => {
    const id = world.testerUnassigned.id
    const suspend = await admin.post(`/v1/users/${id}/status`, { status: UserStatus.SUSPENDED })
    expect(suspend.status).toBe(200)
    expect((await profileOf(id)).status).toBe(TesterStatus.SUSPENDED)

    const back = await admin.post(`/v1/users/${id}/status`, { status: UserStatus.ACTIVE })
    expect(back.status).toBe(200)
    expect((await profileOf(id)).status).toBe(TesterStatus.ACTIVE)
  })

  it('reinstating an unverified account gives a pending profile', async () => {
    const id = world.testerUnassigned.id
    await prisma.user.update({ where: { id }, data: { emailVerifiedAt: null } })
    await admin.post(`/v1/users/${id}/status`, { status: UserStatus.SUSPENDED })
    await admin.post(`/v1/users/${id}/status`, { status: UserStatus.ACTIVE })
    expect((await profileOf(id)).status).toBe(TesterStatus.PENDING)
  })

  it('reinstating an archived tester whose email is verified gives an active profile', async () => {
    const id = world.testerUnassigned.id
    await admin.post(`/v1/users/${id}/status`, { status: UserStatus.ARCHIVED })
    expect((await profileOf(id)).status).toBe(TesterStatus.ARCHIVED)
    const back = await admin.post(`/v1/users/${id}/status`, { status: UserStatus.ACTIVE })
    expect(back.status).toBe(200)
    expect((await profileOf(id)).status).toBe(TesterStatus.ACTIVE)
  })

  it('verifying on Testers brings back an account suspended on Users', async () => {
    const id = world.testerUnassigned.id
    // The state accounts suspended before the two were kept in step are in.
    await prisma.user.update({ where: { id }, data: { status: UserStatus.SUSPENDED } })
    const { id: profileId } = await profileOf(id)
    const res = await admin.patch(`/v1/testers/${profileId}/status`, {
      status: TesterStatus.ACTIVE,
    })
    expect(res.status).toBe(200)
    const user = await prisma.user.findUniqueOrThrow({ where: { id }, select: { status: true } })
    expect(user.status).toBe(UserStatus.ACTIVE)
  })
})

describe('tester.suspend and tester.verify (owner 18)', () => {
  it('suspending needs tester.suspend; verifying alone is not enough', async () => {
    const { id: profileId } = await profileOf(world.testerUnassigned.id)
    const verifier = await subAdminWith(['tester.read', 'tester.verify'])
    const refused = await verifier.patch(`/v1/testers/${profileId}/status`, {
      status: TesterStatus.SUSPENDED,
    })
    expect(refused.status).toBe(403)
    expect((await profileOf(world.testerUnassigned.id)).status).toBe(TesterStatus.ACTIVE)

    const suspender = await subAdminWith(['tester.read', 'tester.suspend'])
    const ok = await suspender.patch(`/v1/testers/${profileId}/status`, {
      status: TesterStatus.SUSPENDED,
    })
    expect(ok.status).toBe(200)

    // Reinstating is a move out of SUSPENDED: tester.suspend, not tester.verify.
    const verifierAgain = await subAdminWith(['tester.read', 'tester.verify'])
    const reinstate = await verifierAgain.patch(`/v1/testers/${profileId}/status`, {
      status: TesterStatus.ACTIVE,
    })
    expect(reinstate.status).toBe(403)
  })

  it('verifying needs tester.verify; tester.suspend alone is not enough', async () => {
    const { id: profileId } = await profileOf(world.testerUnassigned.id)
    await prisma.testerProfile.update({
      where: { id: profileId },
      data: { status: TesterStatus.PENDING },
    })
    const suspender = await subAdminWith(['tester.read', 'tester.suspend'])
    const refused = await suspender.patch(`/v1/testers/${profileId}/status`, {
      status: TesterStatus.ACTIVE,
    })
    expect(refused.status).toBe(403)

    const verifier = await subAdminWith(['tester.read', 'tester.verify'])
    const ok = await verifier.patch(`/v1/testers/${profileId}/status`, {
      status: TesterStatus.ACTIVE,
    })
    expect(ok.status).toBe(200)
  })

  it('no longer offers or grants tester.write, though its row may remain', async () => {
    // Production still has the row; the code no longer knows the code.
    await prisma.permission.upsert({
      where: { code: 'tester.write' },
      create: { code: 'tester.write', group: 'Testers', label: 'Edit testers', description: '' },
      update: {},
    })
    const catalogue = await admin.get('/v1/users/permissions/catalogue')
    expect(catalogue.status).toBe(200)
    const codes = (catalogue.body.data as { code: string }[]).map((p) => p.code)
    expect(codes).not.toContain('tester.write')
    expect(codes).toContain('tester.suspend')
    const grant = await admin.put(`/v1/users/${world.subAdminLimited.id}/permissions`, {
      permissionCodes: ['tester.write'],
    })
    expect(grant.status).toBe(400)
  })
})

describe('removing a badge (owner 25)', () => {
  async function awardByAdmin() {
    const badge = await prisma.badge.create({
      data: { slug: 'r8-badge', name: 'R8 badge' },
      select: { id: true },
    })
    return prisma.testerBadge.create({
      data: {
        badgeId: badge.id,
        testerId: world.testerActive.id,
        projectId: world.projectA.id,
        awardedById: world.admin.id,
      },
      select: { id: true },
    })
  }

  it("needs rating.moderate to remove someone else's badge", async () => {
    const award = await awardByAdmin()
    const reader = await subAdminWith(['tester.read', 'rating.read'])
    const refused = await reader.delete(`/v1/badges/awards/${award.id}`)
    expect(refused.status).toBe(403)
    expect(await prisma.testerBadge.count({ where: { id: award.id } })).toBe(1)

    const moderator = await subAdminWith(['rating.read', 'rating.moderate', 'project.read'])
    const ok = await moderator.delete(`/v1/badges/awards/${award.id}`)
    expect(ok.status).toBe(204)
  })
})

describe('bringing a declined or removed tester back on the roster', () => {
  it('holds to the project cap, as inviting does', async () => {
    // Project A: testerActive and testerInvited hold seats; cap them at 2.
    await prisma.project.update({ where: { id: world.projectA.id }, data: { maxTesters: 2 } })
    await prisma.projectAssignment.create({
      data: {
        projectId: world.projectA.id,
        buildId: world.projectA.buildId,
        testerId: world.testerUnassigned.id,
        status: AssignmentStatus.REMOVED,
      },
    })
    const res = await admin.patch(
      `/v1/projects/${world.projectA.id}/assignments/${world.testerUnassigned.id}`,
      { buildId: world.projectA.buildId, status: AssignmentStatus.ACTIVE },
    )
    expect(res.status).toBe(409)
    const row = await prisma.projectAssignment.findFirstOrThrow({
      where: { projectId: world.projectA.id, testerId: world.testerUnassigned.id },
      select: { status: true },
    })
    expect(row.status).toBe(AssignmentStatus.REMOVED)
  })

  it('refuses a tester who can no longer be assigned', async () => {
    await prisma.projectAssignment.create({
      data: {
        projectId: world.projectA.id,
        buildId: world.projectA.buildId,
        testerId: world.testerUnassigned.id,
        status: AssignmentStatus.DECLINED,
      },
    })
    await prisma.testerProfile.update({
      where: { userId: world.testerUnassigned.id },
      data: { ndaAcceptedAt: null },
    })
    const res = await admin.patch(
      `/v1/projects/${world.projectA.id}/assignments/${world.testerUnassigned.id}`,
      { buildId: world.projectA.buildId, status: AssignmentStatus.ACCEPTED },
    )
    expect(res.status).toBe(400)
    expect(res.body.error.message).toContain('TNone')
  })
})

describe("the build's own tester cap", () => {
  it('refuses an invitation past the build cap', async () => {
    // Build A already has testerActive and testerInvited.
    await prisma.build.update({ where: { id: world.projectA.buildId }, data: { maxTesters: 2 } })
    const res = await admin.post(`/v1/projects/${world.projectA.id}/assignments`, {
      testerIds: [world.testerUnassigned.id],
      buildId: world.projectA.buildId,
    })
    expect(res.status).toBe(409)
    expect(res.body.error.message).toContain('build')
  })
})

describe('naming the tester an invitation refuses', () => {
  it('says who has not accepted the NDA', async () => {
    await prisma.testerProfile.update({
      where: { userId: world.testerUnassigned.id },
      data: { ndaAcceptedAt: null },
    })
    const res = await admin.post(`/v1/projects/${world.projectA.id}/assignments`, {
      testerIds: [world.testerUnassigned.id],
    })
    expect(res.status).toBe(400)
    expect(res.body.error.message).toBe('TNone Test has not accepted the NDA yet')
  })

  it('tells the picker which testers lack the NDA', async () => {
    await prisma.testerProfile.update({
      where: { userId: world.testerUnassigned.id },
      data: { ndaAcceptedAt: null },
    })
    const res = await admin.get(
      `/v1/testers/assignment-candidates?buildId=${world.projectA.buildId}&status=ACTIVE&limit=50`,
    )
    expect(res.status).toBe(200)
    const row = (res.body.data as { user: { id: string }; ndaAcceptedAt: string | null }[]).find(
      (r) => r.user.id === world.testerUnassigned.id,
    )
    expect(row).toBeDefined()
    expect(row!.ndaAcceptedAt).toBeNull()
  })
})

describe('answering an invitation', () => {
  it('cannot accept a cancelled project, and can still decline it', async () => {
    await prisma.project.update({
      where: { id: world.projectA.id },
      data: { status: ProjectStatus.CANCELLED },
    })
    const tester = await Client.signIn(world.testerInvited.email)
    const accept = await tester.post(`/v1/projects/${world.projectA.id}/respond`, {
      buildId: world.projectA.buildId,
      response: AssignmentStatus.ACCEPTED,
    })
    expect(accept.status).toBe(400)
    const decline = await tester.post(`/v1/projects/${world.projectA.id}/respond`, {
      buildId: world.projectA.buildId,
      response: AssignmentStatus.DECLINED,
    })
    expect(decline.status).toBe(200)
  })

  it('has nothing to answer on a deleted project', async () => {
    await prisma.project.update({
      where: { id: world.projectA.id },
      data: { deletedAt: new Date() },
    })
    const tester = await Client.signIn(world.testerInvited.email)
    const accept = await tester.post(`/v1/projects/${world.projectA.id}/respond`, {
      buildId: world.projectA.buildId,
      response: AssignmentStatus.ACCEPTED,
    })
    expect(accept.status).toBe(404)
  })
})

describe('ratings name what they rate', () => {
  it('refuses a project rating from a tester who never worked on it', async () => {
    const outsider = await Client.signIn(world.testerOther.email)
    const res = await outsider.post('/v1/ratings', {
      subjectType: RatingSubjectType.PROJECT,
      projectId: world.projectA.id,
      score: 1,
      comment: 'never was here',
    })
    expect(res.status).toBe(400)
    expect(await prisma.rating.count({ where: { projectId: world.projectA.id } })).toBe(0)
  })

  it("refuses a project rating from another organisation's customer", async () => {
    const other = await Client.signIn(world.customerB.email)
    const res = await other.post('/v1/ratings', {
      subjectType: RatingSubjectType.PROJECT,
      projectId: world.projectA.id,
      score: 1,
    })
    expect(res.status).toBe(403)
  })

  it('refuses a "customer" rating whose subject is a tester', async () => {
    const customer = await Client.signIn(world.customerA.email)
    const res = await customer.post('/v1/ratings', {
      subjectType: RatingSubjectType.CUSTOMER,
      subjectUserId: world.testerActive.id,
      projectId: world.projectA.id,
      score: 1,
    })
    expect(res.status).toBe(400)
  })

  it('still lets a customer rate a tester who worked the project', async () => {
    const customer = await Client.signIn(world.customerA.email)
    const res = await customer.post('/v1/ratings', {
      subjectType: RatingSubjectType.TESTER,
      subjectUserId: world.testerActive.id,
      projectId: world.projectA.id,
      score: 5,
    })
    expect(res.status).toBe(201)
  })
})
