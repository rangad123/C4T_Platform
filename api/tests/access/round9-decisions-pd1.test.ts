import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
  AssignmentStatus,
  HrRole,
  ProjectApplicationStatus,
  ProjectStatus,
  Role,
  TesterStatus,
  UserStatus,
} from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { grantSuspendToVerifiers } from '../../src/lib/access/suspend-grant.js'
import { login as hrLogin } from '../../src/modules/hrms/auth/hr-auth.service.js'
import { PERMISSIONS } from '../../src/config/permissions.js'
import { resetDatabase, seedWorld, PASSWORD, type World } from '../helpers/fixtures.js'
import { anon, Client } from '../helpers/client.js'

/**
 * Round 8 and 9 owner decisions, platform lane pd1: the sign-in lock after it
 * runs out, tester.suspend for verifiers, the tester cap, the change-password
 * limit, verifying a pending account, who may file bugs, archived builds and
 * time on projects that are not running.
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

const WRONG = 'Wrong-Password!1'
const NEW_PASSWORD = 'BrandNewPass!2027'

/** A second build on project A with `testerId` on it, archived. */
async function archivedBuildWith(testerId: string, status: AssignmentStatus): Promise<string> {
  const build = await prisma.build.create({
    data: { projectId: world.projectA.id, name: 'Second build' },
    select: { id: true },
  })
  await prisma.projectAssignment.create({
    data: { projectId: world.projectA.id, buildId: build.id, testerId, status },
  })
  await prisma.build.update({ where: { id: build.id }, data: { deletedAt: new Date() } })
  return build.id
}

describe('a sign-in lock that has run out (r8-10)', () => {
  it('starts the count again, so one typo does not lock again', async () => {
    const email = world.testerUnassigned.email
    await prisma.user.update({
      where: { email },
      data: { failedLoginCount: 8, lockedUntil: new Date(Date.now() - 60_000) },
    })

    const typo = await anon().post('/v1/auth/login').send({ email, password: WRONG })
    expect(typo.status).toBe(401)
    const row = await prisma.user.findUniqueOrThrow({
      where: { email },
      select: { failedLoginCount: true, lockedUntil: true },
    })
    expect(row.failedLoginCount).toBe(1)
    expect(row.lockedUntil).toBeNull()

    const right = await anon().post('/v1/auth/login').send({ email, password: PASSWORD })
    expect(right.status).toBe(200)
  })

  it('does the same on the HRMS sign-in', async () => {
    const hr = await prisma.hrEmployee.create({
      data: {
        employeeCode: 'PD1-1',
        firstName: 'Lock',
        lastName: 'Test',
        email: 'pd1-hr@test.local',
        passwordHash: await hashPassword(PASSWORD),
        role: HrRole.EMPLOYEE,
        joiningDate: new Date('2024-01-01'),
        failedLoginCount: 8,
        lockedUntil: new Date(Date.now() - 60_000),
      },
      select: { id: true, email: true },
    })
    await expect(hrLogin({ email: hr.email, password: WRONG }, {})).rejects.toMatchObject({
      statusCode: 401,
    })
    const row = await prisma.hrEmployee.findUniqueOrThrow({
      where: { id: hr.id },
      select: { failedLoginCount: true, lockedUntil: true },
    })
    expect(row.failedLoginCount).toBe(1)
    expect(row.lockedUntil).toBeNull()
  })
})

describe('tester.suspend for every holder of tester.verify (r8-11)', () => {
  it('a dry run writes nothing; applying grants it once', async () => {
    const verify = await prisma.permission.findUniqueOrThrow({
      where: { code: PERMISSIONS.TESTER_VERIFY },
    })
    await prisma.userPermission.create({
      data: { userId: world.subAdminLimited.id, permissionId: verify.id },
    })
    // subAdminFull holds both already, so only subAdminLimited lacks it.
    const dry = await grantSuspendToVerifiers(prisma, false)
    expect(dry.map((p) => p.id)).toEqual([world.subAdminLimited.id])

    const profile = await prisma.testerProfile.findUniqueOrThrow({
      where: { userId: world.testerUnassigned.id },
      select: { id: true },
    })
    const sub = await Client.signIn(world.subAdminLimited.email)
    const before = await sub.patch(`/v1/testers/${profile.id}/status`, { status: 'SUSPENDED' })
    expect(before.status).toBe(403)

    expect((await grantSuspendToVerifiers(prisma, true)).length).toBe(1)
    expect(await grantSuspendToVerifiers(prisma, false)).toEqual([])

    const after = await sub.patch(`/v1/testers/${profile.id}/status`, { status: 'SUSPENDED' })
    expect(after.status).toBe(200)
  })
})

describe('the project tester cap counts live builds only (r8-12)', () => {
  it('a tester on an archived build holds no seat', async () => {
    // Seats on the live build: testerActive and testerInvited.
    await prisma.project.update({ where: { id: world.projectA.id }, data: { maxTesters: 3 } })
    await archivedBuildWith(world.testerUnassigned.id, AssignmentStatus.ACTIVE)

    const detail = await admin.get(`/v1/projects/${world.projectA.id}`)
    expect(detail.status).toBe(200)
    expect(detail.body.data.distinctTesterCount).toBe(2)

    const invite = await admin.post(`/v1/projects/${world.projectA.id}/assignments`, {
      testerIds: [world.testerOther.id],
    })
    expect(invite.status).toBe(201)
  })
})

describe('wrong current passwords on change-password (r9-16)', () => {
  it('ten are allowed per 15 minutes, and they do not lock the account', async () => {
    const tester = await Client.signIn(world.testerUnassigned.email)
    for (let i = 0; i < 10; i++) {
      const miss = await tester.post('/v1/auth/change-password', {
        currentPassword: WRONG,
        newPassword: NEW_PASSWORD,
      })
      expect(miss.status).toBe(401)
      // Not UNAUTHORIZED: the web would read that as an expired token and send it twice.
      expect(miss.body.error.code).toBe('WRONG_PASSWORD')
    }
    const eleventh = await tester.post('/v1/auth/change-password', {
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    })
    expect(eleventh.status).toBe(429)

    const row = await prisma.user.findUniqueOrThrow({
      where: { id: world.testerUnassigned.id },
      select: { failedLoginCount: true, lockedUntil: true },
    })
    expect(row).toEqual({ failedLoginCount: 0, lockedUntil: null })
    expect(
      (await anon().post('/v1/auth/login').send({ email: tester.email, password: PASSWORD }))
        .status,
    ).toBe(200)
  })

  it('a change that goes through does not spend the budget', async () => {
    const tester = await Client.signIn(world.testerOther.email)
    let current = PASSWORD
    for (let i = 0; i < 11; i++) {
      const next = `${NEW_PASSWORD}-${i}`
      const ok = await tester.post('/v1/auth/change-password', {
        currentPassword: current,
        newPassword: next,
      })
      expect(ok.status).toBe(200)
      current = next
    }
  })
})

describe('verifying a tester whose email is not confirmed (r9-17)', () => {
  it('also activates the pending account, and leaves the email unconfirmed', async () => {
    const user = await prisma.user.create({
      data: {
        email: 'pd1-pending@test.local',
        passwordHash: await hashPassword(PASSWORD),
        role: Role.TESTER,
        status: UserStatus.PENDING,
        firstName: 'Pending',
        testerProfile: { create: { status: TesterStatus.PENDING, ndaAcceptedAt: new Date() } },
      },
      select: { id: true, testerProfile: { select: { id: true } } },
    })
    const res = await admin.patch(`/v1/testers/${user.testerProfile!.id}/status`, {
      status: 'ACTIVE',
    })
    expect(res.status).toBe(200)
    const row = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { status: true, emailVerifiedAt: true },
    })
    expect(row).toEqual({ status: UserStatus.ACTIVE, emailVerifiedAt: null })

    const invite = await admin.post(`/v1/projects/${world.projectA.id}/assignments`, {
      testerIds: [user.id],
    })
    expect(invite.status).toBe(201)
  })
})

describe('only an active tester profile files bugs (r9-18)', () => {
  it('refuses a tester sent back to pending who still holds an active row', async () => {
    await prisma.testerProfile.update({
      where: { userId: world.testerActive.id },
      data: { status: TesterStatus.PENDING },
    })
    const tester = await Client.signIn(world.testerActive.email)
    const res = await tester.post('/v1/bugs', {
      projectId: world.projectA.id,
      title: 'Search returns no results',
      description: 'Searching for a known product returns an empty list',
      stepsToReproduce: '1. Open search 2. Type "shoes" 3. Submit',
      expectedResult: 'The expected screen appears',
      actualResult: 'Something else appears',
      severity: 'MEDIUM',
    })
    expect(res.status).toBe(403)
    expect(res.body.error.message).toBe(
      'Your tester profile is not active, so you cannot report bugs.',
    )
  })
})

describe('a roster row on an archived build grants nothing (r9-19)', () => {
  it('the project neither opens nor lists', async () => {
    await archivedBuildWith(world.testerUnassigned.id, AssignmentStatus.ACTIVE)
    const tester = await Client.signIn(world.testerUnassigned.email)

    expect((await tester.get(`/v1/projects/${world.projectA.id}`)).status).toBe(404)
    const list = await tester.get('/v1/projects')
    expect(list.status).toBe(200)
    expect(list.body.data).toEqual([])
  })

  it('other testers bugs on the archived build are no longer visible', async () => {
    const archived = await archivedBuildWith(world.testerUnassigned.id, AssignmentStatus.ACTIVE)
    await prisma.build.update({ where: { id: archived }, data: { testersCanSeeOtherBugs: true } })
    const bug = await prisma.bug.create({
      data: {
        reference: 'BUG-PD1-1',
        projectId: world.projectA.id,
        buildId: archived,
        reportedById: world.testerActive.id,
        title: 'On the archived build',
        description: 'x',
        stepsToReproduce: 'x',
        severity: 'LOW',
      },
      select: { id: true },
    })
    const tester = await Client.signIn(world.testerUnassigned.email)
    expect((await tester.get(`/v1/bugs/${bug.id}`)).status).toBe(404)
    const list = await tester.get('/v1/bugs')
    expect(list.body.data).toEqual([])
  })
})

describe('no new time on projects that are not running (r9-20)', () => {
  const body = () => ({ buildId: world.projectA.buildId, workDate: '2026-12-20', minutes: 60 })

  it('refuses a new day on a paused, draft or submitted project', async () => {
    const tester = await Client.signIn(world.testerActive.email)
    for (const status of [ProjectStatus.PAUSED, ProjectStatus.DRAFT, ProjectStatus.SUBMITTED]) {
      await prisma.project.update({ where: { id: world.projectA.id }, data: { status } })
      const res = await tester.post('/v1/timesheets', body())
      expect(res.status, status).toBe(409)
    }
    expect(await prisma.timesheetEntry.count()).toBe(0)
  })

  it('a day logged before the pause can still be corrected', async () => {
    const tester = await Client.signIn(world.testerActive.email)
    expect((await tester.post('/v1/timesheets', body())).status).toBe(201)
    await prisma.project.update({
      where: { id: world.projectA.id },
      data: { status: ProjectStatus.PAUSED },
    })
    const fix = await tester.post('/v1/timesheets', { ...body(), minutes: 90 })
    expect(fix.status).toBe(201)
    // The same day, corrected in place.
    const rows = await prisma.timesheetEntry.findMany({ select: { minutes: true } })
    expect(rows).toEqual([{ minutes: 90 }])
  })
})

describe('archiving a build closes its pending applications (r9-21)', () => {
  it('withdraws them with a note', async () => {
    const build = await prisma.build.create({
      data: { projectId: world.projectA.id, name: 'Open build', acceptsApplications: true },
      select: { id: true },
    })
    const application = await prisma.projectApplication.create({
      data: { projectId: world.projectA.id, buildId: build.id, testerId: world.testerOther.id },
      select: { id: true },
    })
    const res = await admin.delete(`/v1/projects/${world.projectA.id}/builds/${build.id}`)
    expect(res.status).toBe(204)

    const row = await prisma.projectApplication.findUniqueOrThrow({
      where: { id: application.id },
      select: { status: true, decisionNote: true },
    })
    expect(row.status).toBe(ProjectApplicationStatus.WITHDRAWN)
    expect(row.decisionNote).toBe('This build was archived, so the application was closed.')
  })
})
