import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { HrRole, ProjectApplicationStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { login as hrLogin } from '../../src/modules/hrms/auth/hr-auth.service.js'
import { resetDatabase, seedWorld, PASSWORD, type World } from '../helpers/fixtures.js'
import { anon, Client } from '../helpers/client.js'

/**
 * Round 9 owner decisions, platform lane pd5: internal bug comments tell the
 * managers, the HRMS change-password limit, and archiving a whole project.
 * (Announcement expiry in India time is web-only: web/tests/round9-decisions-pd5.test.tsx.)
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

describe('an internal bug comment (q41)', () => {
  it("notifies the project's managers, and never the reporter or the customer", async () => {
    await prisma.managerAssignment.createMany({
      data: [
        { projectId: world.projectA.id, managerId: world.subAdminFull.id },
        { projectId: world.projectA.id, managerId: world.admin.id },
      ],
    })
    const link = `/app/bugs/${world.bugA.id}`
    await admin
      .post(`/v1/bugs/${world.bugA.id}/comments`, {
        body: 'Looks like the payment gateway sandbox',
        isInternal: true,
      })
      .expect(201)

    const told = await prisma.notification.findMany({
      where: { link, type: 'MESSAGE_RECEIVED' },
      select: { userId: true, title: true },
    })
    // The other manager only: not the commenter, not the reporter, not the customer's owner.
    expect(told).toEqual([
      { userId: world.subAdminFull.id, title: `New comment on ${world.bugA.reference}` },
    ])
  })

  it('skips a manager who is no longer staff', async () => {
    // A manager row that outlived a role change: they cannot read internal notes any more.
    await prisma.managerAssignment.create({
      data: { projectId: world.projectA.id, managerId: world.subAdminFull.id },
    })
    await prisma.user.update({ where: { id: world.subAdminFull.id }, data: { role: 'TESTER' } })
    await admin
      .post(`/v1/bugs/${world.bugA.id}/comments`, { body: 'Internal only', isInternal: true })
      .expect(201)
    expect(await prisma.notification.count({ where: { link: `/app/bugs/${world.bugA.id}` } })).toBe(
      0,
    )
  })
})

describe('wrong current passwords on the HRMS change-password (q44)', () => {
  async function hrSession(): Promise<{ id: string; token: string }> {
    const hr = await prisma.hrEmployee.create({
      data: {
        employeeCode: 'PD5-1',
        firstName: 'Limit',
        lastName: 'Test',
        email: 'pd5-hr@test.local',
        passwordHash: await hashPassword(PASSWORD),
        role: HrRole.EMPLOYEE,
        joiningDate: new Date('2024-01-01'),
      },
      select: { id: true, email: true },
    })
    const { tokens } = await hrLogin({ email: hr.email, password: PASSWORD }, {})
    return { id: hr.id, token: tokens.accessToken }
  }
  const change = (token: string, currentPassword: string) =>
    anon()
      .post('/v1/hrms/auth/change-password')
      .set('authorization', `Bearer ${token}`)
      .send({ currentPassword, newPassword: NEW_PASSWORD })

  it('ten are allowed per 15 minutes, and they do not lock the account', async () => {
    const hr = await hrSession()
    for (let i = 0; i < 10; i++) {
      const miss = await change(hr.token, WRONG)
      expect(miss.status).toBe(401)
      // Not UNAUTHORIZED: the HRMS web would read that as an expired token and send it twice.
      expect(miss.body.error.code).toBe('WRONG_PASSWORD')
    }
    const eleventh = await change(hr.token, PASSWORD)
    expect(eleventh.status).toBe(429)
    expect(eleventh.body.error.message).toBe('Too many wrong passwords. Try again in 15 minutes.')

    const row = await prisma.hrEmployee.findUniqueOrThrow({
      where: { id: hr.id },
      select: { failedLoginCount: true, lockedUntil: true },
    })
    expect(row.failedLoginCount).toBe(0)
    expect(row.lockedUntil).toBeNull()
  })

  it('a change that goes through does not spend the budget', async () => {
    const hr = await hrSession()
    for (let i = 0; i < 9; i++) expect((await change(hr.token, WRONG)).status).toBe(401)
    expect((await change(hr.token, PASSWORD)).status).toBe(204)
    // The ninth miss was the last counted one; the success did not count.
    expect((await change(hr.token, WRONG)).status).toBe(401)
  })
})

describe('archiving a whole project (q45)', () => {
  it('withdraws its pending applications with a note, naming nobody', async () => {
    const second = await prisma.build.create({
      data: { projectId: world.projectA.id, name: 'Open build', acceptsApplications: true },
      select: { id: true },
    })
    const pending = await prisma.projectApplication.create({
      data: { projectId: world.projectA.id, buildId: second.id, testerId: world.testerOther.id },
      select: { id: true },
    })
    const declined = await prisma.projectApplication.create({
      data: {
        projectId: world.projectA.id,
        buildId: world.projectA.buildId,
        testerId: world.testerUnassigned.id,
        status: ProjectApplicationStatus.DECLINED,
        decisionNote: 'Not this time',
      },
      select: { id: true },
    })
    // Another project's application is left alone.
    const elsewhere = await prisma.projectApplication.create({
      data: {
        projectId: world.projectB.id,
        buildId: world.projectB.buildId,
        testerId: world.testerUnassigned.id,
      },
      select: { id: true },
    })

    expect((await admin.delete(`/v1/projects/${world.projectA.id}`)).status).toBeLessThan(300)

    const read = (id: string) =>
      prisma.projectApplication.findUniqueOrThrow({
        where: { id },
        select: { status: true, decisionNote: true, decidedById: true, decidedAt: true },
      })
    const closed = await read(pending.id)
    expect(closed.status).toBe(ProjectApplicationStatus.WITHDRAWN)
    expect(closed.decisionNote).toBe('This project was archived, so the application was closed.')
    expect(closed.decidedById).toBeNull()
    expect(closed.decidedAt).not.toBeNull()
    expect((await read(declined.id)).decisionNote).toBe('Not this time')
    expect((await read(elsewhere.id)).status).toBe(ProjectApplicationStatus.PENDING)
  })
})
