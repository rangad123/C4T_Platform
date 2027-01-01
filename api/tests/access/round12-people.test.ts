import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  AssignmentStatus,
  OrgMemberRole,
  OrganisationStatus,
  Role,
  UserStatus,
} from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { PERMISSIONS } from '../../src/config/permissions.js'
import { createLeaveRequest } from '../../src/modules/hrms/leave/hr-leaves.service.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/** Round 12, people lane: teams, managers, payout details, logged hours and leave dates. */

let world: World
let admin: Client
let seq = 0

async function makeUser(role: Role, status: UserStatus = UserStatus.ACTIVE) {
  seq += 1
  return prisma.user.create({
    data: {
      email: `r12-${role.toLowerCase()}-${seq}@test.local`,
      passwordHash: await hashPassword(PASSWORD),
      role,
      status,
      emailVerifiedAt: new Date(),
      firstName: 'R12',
      lastName: `User-${seq}`,
    },
    select: { id: true, email: true },
  })
}

/** An organisation whose members are accounts with these statuses. */
async function team(...people: { owner?: boolean; suspended?: boolean }[]) {
  const users = await Promise.all(
    people.map((p) =>
      makeUser(Role.CUSTOMER, p.suspended ? UserStatus.SUSPENDED : UserStatus.ACTIVE),
    ),
  )
  seq += 1
  const org = await prisma.organisation.create({
    data: {
      name: `Team ${seq}`,
      slug: `r12-team-${seq}`,
      status: OrganisationStatus.ACTIVE,
      members: {
        create: people.map((p, i) => ({
          userId: users[i]!.id,
          orgRole: p.owner ? OrgMemberRole.OWNER : OrgMemberRole.MEMBER,
          joinedAt: new Date(),
        })),
      },
    },
    select: { id: true },
  })
  return { orgId: org.id, users }
}

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  admin = await Client.signIn(world.admin.email)
}, 60_000)

afterAll(async () => {
  await prisma.$disconnect()
})

describe('a suspended co-owner is not the owner who remains', () => {
  it('keeps the only working owner of a team with other members', async () => {
    const { orgId, users } = await team({ owner: true }, { owner: true, suspended: true }, {})
    const owner = users[0]!
    const suspend = await admin.post(`/v1/users/${owner.id}/status`, { status: 'SUSPENDED' })
    expect(suspend.status).toBe(409)
    expect((await admin.delete(`/v1/users/${owner.id}`)).status).toBe(409)
    expect((await admin.delete(`/v1/organisations/${orgId}/members/${owner.id}`)).status).toBe(409)
  })

  it('still lets an owner go when a working owner remains, or only the suspended owner does', async () => {
    const shared = await team({ owner: true }, { owner: true }, { suspended: true })
    expect((await admin.delete(`/v1/users/${shared.users[0]!.id}`)).status).toBe(200)

    const pair = await team({ owner: true }, { owner: true, suspended: true })
    expect((await admin.delete(`/v1/users/${pair.users[0]!.id}`)).status).toBe(200)

    // The suspended owner themselves can be taken off the team.
    const other = await team({ owner: true }, { owner: true, suspended: true })
    const removed = await admin.delete(
      `/v1/organisations/${other.orgId}/members/${other.users[1]!.id}`,
    )
    expect(removed.status).toBeLessThan(300)
  })

  it('refuses to leave a suspended member as the only one on the team', async () => {
    const { users } = await team({ owner: true }, { suspended: true })
    expect((await admin.delete(`/v1/users/${users[0]!.id}`)).status).toBe(409)
  })
})

describe('changing a customer to "User"', () => {
  it('takes them off their team', async () => {
    const { orgId, users } = await team({ owner: true }, {})
    const member = users[1]!
    expect((await admin.post(`/v1/users/${member.id}/role`, { role: 'USER' })).status).toBe(200)
    const left = await prisma.organisationMember.findMany({ where: { organisationId: orgId } })
    expect(left.map((m) => m.userId)).toEqual([users[0]!.id])
  })

  it('is refused for the only owner of a team with other members', async () => {
    const { orgId, users } = await team({ owner: true }, {})
    const res = await admin.post(`/v1/users/${users[0]!.id}/role`, { role: 'USER' })
    expect(res.status).toBe(409)
    expect(await prisma.organisationMember.count({ where: { organisationId: orgId } })).toBe(2)
  })

  it('keeps the team of a "User" who becomes a customer', async () => {
    const { orgId, users } = await team({ owner: true }, {})
    await prisma.user.update({ where: { id: users[1]!.id }, data: { role: Role.USER } })
    const res = await admin.post(`/v1/users/${users[1]!.id}/role`, { role: 'CUSTOMER' })
    expect(res.status).toBe(200)
    expect(await prisma.organisationMember.count({ where: { organisationId: orgId } })).toBe(2)
  })
})

describe('a manager’s projects, read by a sub-admin', () => {
  async function subAdmin(codes: string[]) {
    const user = await makeUser(Role.SUB_ADMIN)
    const permissions = await prisma.permission.findMany({
      where: { code: { in: codes } },
      select: { id: true },
    })
    await prisma.userPermission.createMany({
      data: permissions.map((p) => ({ userId: user.id, permissionId: p.id })),
    })
    await prisma.managerAssignment.create({
      data: { managerId: user.id, projectId: world.projectA.id },
    })
    return Client.signIn(user.email)
  }

  /** What `client` is shown about a manager of both projects, and about one of none. */
  async function seenBy(client: Client) {
    const busy = await makeUser(Role.SUB_ADMIN)
    const free = await makeUser(Role.SUB_ADMIN)
    await prisma.managerAssignment.createMany({
      data: [world.projectA.id, world.projectB.id].map((projectId) => ({
        managerId: busy.id,
        projectId,
      })),
    })
    const [list, own, offered] = await Promise.all([
      client.get(`/v1/managers?search=${encodeURIComponent(busy.email)}`),
      client.get(`/v1/managers/${busy.id}/projects`),
      client.get(`/v1/managers/${free.id}/assignable-projects`),
    ])
    return {
      count: list.body.data[0]._count.projectsManaged as number,
      projects: (own.body.data as { project: { id: string } }[]).map((r) => r.project.id).sort(),
      offered: (offered.body.data as { id: string }[]).map((p) => p.id).sort(),
    }
  }

  it('shows one limited to some projects only those', async () => {
    const scoped = await subAdmin([
      PERMISSIONS.MANAGER_READ,
      PERMISSIONS.PROJECT_READ,
      PERMISSIONS.PROJECT_SCOPE_TO_ASSIGNED,
    ])
    expect(await seenBy(scoped)).toEqual({
      count: 1,
      projects: [world.projectA.id],
      offered: [world.projectA.id],
    })
  })

  it('shows anyone else all of them', async () => {
    const both = [world.projectA.id, world.projectB.id].sort()
    const all = { count: 2, projects: both, offered: both }
    expect(await seenBy(await subAdmin([PERMISSIONS.MANAGER_READ]))).toEqual(all)
    expect(await seenBy(admin)).toEqual(all)
  })
})

describe('the IFSC code of an Indian bank account', () => {
  const bank = { country: 'INDIAN', paymentType: 'IND_BANK_ACCOUNT', accountNumber: '1234567890' }

  it('is required when details are saved, and only for an Indian bank account', async () => {
    const tester = await Client.signIn(world.testerActive.email)
    for (const ifscCode of [undefined, '  ']) {
      const res = await tester.put('/v1/payment-accounts/mine', { ...bank, ifscCode })
      expect(res.status).toBe(422)
      expect(JSON.stringify(res.body.error)).toContain('IFSC code is required')
    }
    const saved = await tester.put('/v1/payment-accounts/mine', { ...bank, ifscCode: 'TEST0001' })
    expect(saved.status).toBe(200)
    const abroad = await tester.put('/v1/payment-accounts/mine', {
      ...bank,
      country: 'NON_INDIAN',
      paymentType: 'NON_IND_BANK_ACCOUNT',
    })
    expect(abroad.status).toBe(200)
  })

  it('does not stop someone whose saved details have none from being paid or editing their profile', async () => {
    const { id, email } = world.testerUnassigned
    await prisma.paymentAccount.create({
      data: {
        userId: id,
        country: 'INDIAN',
        paymentType: 'IND_BANK_ACCOUNT',
        secureDetails: Buffer.from('opaque'),
      },
    })
    await prisma.transaction.create({
      data: {
        reference: 'TXN-R12-1',
        type: 'TESTER_EARNING',
        amountMinor: 50_000,
        currency: 'INR',
        counterpartyId: id,
        recordedById: world.admin.id,
        occurredAt: new Date(),
      },
    })
    const tester = await Client.signIn(email)
    expect((await tester.patch('/v1/testers/me', { city: 'Pune' })).status).toBe(200)
    expect((await tester.post('/v1/transactions/payouts/request', {})).status).toBe(201)
  })
})

describe('hours for days before the tester joined the build', () => {
  const log = async (client: Client, workDate: string, minutes = 60) =>
    client.post('/v1/timesheets', { buildId: world.projectB.buildId, workDate, minutes })

  it('are refused, except the day before in UTC and a day already logged', async () => {
    const row = {
      projectId: world.projectB.id,
      buildId: world.projectB.buildId,
      testerId: world.testerOther.id,
    }
    await prisma.projectAssignment.update({
      where: { projectId_buildId_testerId: row },
      data: {
        status: AssignmentStatus.ACTIVE,
        invitedAt: new Date('2026-11-01T09:00:00.000Z'),
        respondedAt: new Date('2026-11-10T01:00:00.000Z'),
      },
    })
    await prisma.timesheetEntry.create({
      data: { ...row, workDate: new Date('2026-11-02T00:00:00.000Z'), minutes: 30 },
    })
    const tester = await Client.signIn(world.testerOther.email)

    const early = await log(tester, '2026-11-08')
    expect(early.status).toBe(400)
    expect(early.body.error.message).toContain('You joined this build on 2026-11-10')

    expect((await log(tester, '2026-11-09')).status).toBe(201)
    expect((await log(tester, '2026-11-10')).status).toBe(201)
    expect((await log(tester, '2026-11-02', 45)).status).toBe(201)
  })
})

describe('leave dates outside the employment', () => {
  const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`)

  async function ask(relievingDate: string | null, startDate: string, endDate: string) {
    seq += 1
    const employee = await prisma.hrEmployee.create({
      data: {
        employeeCode: `R12-${seq}`,
        firstName: 'Person',
        lastName: 'Test',
        email: `r12-emp-${seq}@test.local`,
        passwordHash: 'unused',
        joiningDate: day('2026-06-01'),
        relievingDate: relievingDate ? day(relievingDate) : null,
      },
      select: { id: true },
    })
    const type = await prisma.hrLeaveType.upsert({
      where: { name: 'Casual' },
      create: { name: 'Casual', defaultAnnualDays: 12 },
      update: {},
      select: { id: true },
    })
    return createLeaveRequest(employee.id, {
      leaveTypeId: type.id,
      startDate: day(startDate),
      endDate: day(endDate),
    })
  }

  it('are refused before the joining date and after the last day', async () => {
    await expect(ask(null, '2026-05-29', '2026-06-02')).rejects.toThrow(/before you joined/)
    await expect(ask('2026-07-31', '2026-07-30', '2026-08-03')).rejects.toThrow(
      /after your last day/,
    )
  })

  it('are accepted from the joining date up to the last day, or open-ended', async () => {
    await expect(ask('2026-07-31', '2026-06-01', '2026-06-01')).resolves.toBeTruthy()
    await expect(ask('2026-07-31', '2026-07-31', '2026-07-31')).resolves.toBeTruthy()
    await expect(ask(null, '2026-08-03', '2026-08-04')).resolves.toBeTruthy()
  })
})
