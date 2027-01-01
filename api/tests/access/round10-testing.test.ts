import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AssignmentStatus, Role, UserStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * Round 10, testing lane: time logged across builds, and the test-case controls following the
 * rule the test-case writes check.
 */

let w: World
let admin: Client
let custA: Client
let tActive: Client

/** A sub-admin holding exactly these permission codes. */
async function subAdminWith(email: string, codes: string[]): Promise<Client> {
  const user = await prisma.user.create({
    data: {
      email,
      passwordHash: await hashPassword(PASSWORD),
      role: Role.SUB_ADMIN,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName: 'Sub',
      lastName: 'Test',
      countryCode: 'IN',
    },
    select: { id: true },
  })
  const permissions = await prisma.permission.findMany({
    where: { code: { in: codes } },
    select: { id: true },
  })
  await prisma.userPermission.createMany({
    data: permissions.map((p) => ({ userId: user.id, permissionId: p.id })),
  })
  return Client.signIn(email)
}

beforeAll(async () => {
  await resetDatabase()
  w = await seedWorld()
  ;[admin, custA, tActive] = await Promise.all([
    Client.signIn(w.admin.email),
    Client.signIn(w.customerA.email),
    Client.signIn(w.testerActive.email),
  ])
}, 60_000)

afterAll(async () => {
  await prisma.$disconnect()
})

describe('a day has 24 hours across every build', () => {
  const day = '2026-12-01'
  let secondBuildId: string

  beforeAll(async () => {
    const build = await prisma.build.create({
      data: { projectId: w.projectA.id, name: 'Release 2' },
      select: { id: true },
    })
    secondBuildId = build.id
    await prisma.projectAssignment.create({
      data: {
        projectId: w.projectA.id,
        buildId: secondBuildId,
        testerId: w.testerActive.id,
        status: AssignmentStatus.ACTIVE,
        invitedAt: new Date('2026-01-01'),
      },
    })
  })

  it('refuses time on a second build that would take the day past 24 hours', async () => {
    const first = await tActive.post('/v1/timesheets', {
      buildId: w.projectA.buildId,
      workDate: day,
      minutes: 20 * 60,
    })
    expect(first.status).toBe(201)

    const over = await tActive.post('/v1/timesheets', {
      buildId: secondBuildId,
      workDate: day,
      minutes: 5 * 60,
    })
    expect(over.status).toBe(400)
    expect(over.body.error.message).toContain('20 h on other builds')
    expect(over.body.error.message).toContain('at most 4 h more')
    expect(await prisma.timesheetEntry.count({ where: { buildId: secondBuildId } })).toBe(0)

    const fits = await tActive.post('/v1/timesheets', {
      buildId: secondBuildId,
      workDate: day,
      minutes: 4 * 60,
    })
    expect(fits.status).toBe(201)

    // Correcting the first day counts only the other build, not the entry being replaced.
    const corrected = await tActive.post('/v1/timesheets', {
      buildId: w.projectA.buildId,
      workDate: day,
      minutes: 20 * 60,
    })
    expect(corrected.status).toBe(201)
    const tooMuch = await tActive.post('/v1/timesheets', {
      buildId: w.projectA.buildId,
      workDate: day,
      minutes: 21 * 60,
    })
    expect(tooMuch.status).toBe(400)

    // Another day is its own 24 hours.
    const nextDay = await tActive.post('/v1/timesheets', {
      buildId: secondBuildId,
      workDate: '2026-12-02',
      minutes: 20 * 60,
    })
    expect(nextDay.status).toBe(201)
  })

  it('does not count time a reviewer rejected', async () => {
    const entry = await prisma.timesheetEntry.findFirstOrThrow({
      where: { buildId: secondBuildId, workDate: new Date(`${day}T00:00:00.000Z`) },
      select: { id: true },
    })
    const rejected = await admin.post(`/v1/timesheets/${entry.id}/review`, {
      decision: 'REJECTED',
      note: 'Not worked',
    })
    expect(rejected.status).toBe(200)

    const fullDay = await tActive.post('/v1/timesheets', {
      buildId: w.projectA.buildId,
      workDate: day,
      minutes: 24 * 60,
    })
    expect(fullDay.status).toBe(201)
  })

  it('holds when two builds are saved at the same moment', async () => {
    const results = await Promise.all(
      [w.projectA.buildId, secondBuildId].map((buildId) =>
        tActive.post('/v1/timesheets', { buildId, workDate: '2026-12-03', minutes: 20 * 60 }),
      ),
    )
    expect(results.map((r) => r.status).sort()).toEqual([201, 400])
  })
})

describe('the test-case controls follow testcase.manage, not the right to staff', () => {
  it('reports canManageTestCases as the test-case writes decide it', async () => {
    const staffer = await subAdminWith('sub-assign@test.local', ['project.read', 'project.assign'])
    const writer = await subAdminWith('sub-write@test.local', ['project.read', 'project.write'])

    const body = {
      buildId: w.projectA.buildId,
      title: 'Pay with a card',
      description: 'Card payment works',
      steps: '1. Add to cart 2. Pay',
      expectedResult: 'Paid',
    }

    const asStaffer = await staffer.get(`/v1/projects/${w.projectA.id}`)
    expect(asStaffer.status).toBe(200)
    expect(asStaffer.body.data.capabilities.canAssignTesters).toBe(true)
    expect(asStaffer.body.data.capabilities.canManageTestCases).toBe(false)
    expect((await staffer.post('/v1/test-cases', body)).status).toBe(403)

    const asWriter = await writer.get(`/v1/projects/${w.projectA.id}`)
    expect(asWriter.body.data.capabilities.canAssignTesters).toBe(false)
    expect(asWriter.body.data.capabilities.canManageTestCases).toBe(true)
    expect((await writer.post('/v1/test-cases', body)).status).toBe(201)

    expect(
      (await admin.get(`/v1/projects/${w.projectA.id}`)).body.data.capabilities.canManageTestCases,
    ).toBe(true)
    expect(
      (await custA.get(`/v1/projects/${w.projectA.id}`)).body.data.capabilities.canManageTestCases,
    ).toBe(false)
    expect((await custA.post('/v1/test-cases', body)).status).toBe(403)
  })
})
