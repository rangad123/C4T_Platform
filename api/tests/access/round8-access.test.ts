import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import { Role, TransactionType, UserStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { PERMISSIONS } from '../../src/config/permissions.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * Round 8, access lane. Each block is one rule, asserted from both sides:
 * refused for the wrong caller, still allowed for the right one.
 */

let world: World
let admin: Client
let customerA: Client
let subAdminLimited: Client
/** Every permission except the project scope, which the seeded full sub-admin also holds. */
let unscoped: { id: string; client: Client }

const SCOPE = PERMISSIONS.PROJECT_SCOPE_TO_ASSIGNED
let seq = 0

async function makeSubAdmin(codes: string[]) {
  seq += 1
  const email = `r8-sub-${seq}@test.local`
  const user = await prisma.user.create({
    data: {
      email,
      passwordHash: await hashPassword(PASSWORD),
      role: Role.SUB_ADMIN,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName: 'Sub',
      lastName: `Round8-${seq}`,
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
  return { id: user.id, client: await Client.signIn(email) }
}

async function codesOf(userId: string): Promise<string[]> {
  const grants = await prisma.userPermission.findMany({
    where: { userId },
    select: { permission: { select: { code: true } } },
  })
  return grants.map((g) => g.permission.code).sort()
}

async function manage(managerId: string, projectId: string) {
  await prisma.managerAssignment.create({ data: { managerId, projectId } })
}

const newUser = (email: string, role: string, extra: Record<string, unknown> = {}) => ({
  email,
  password: PASSWORD,
  role,
  firstName: 'New',
  activateImmediately: true,
  ...extra,
})

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  admin = await Client.signIn(world.admin.email)
  customerA = await Client.signIn(world.customerA.email)
  subAdminLimited = await Client.signIn(world.subAdminLimited.email)
  const every = await prisma.permission.findMany({ select: { code: true } })
  unscoped = await makeSubAdmin(every.map((p) => p.code).filter((code) => code !== SCOPE))
})

afterAll(async () => {
  await prisma.$disconnect()
})

// ─── Owner decision 20 ──────────────────────────────────────────────────────

describe('making a sub-admin needs subadmin.manage', () => {
  it('refuses user.write alone, on create and on a role change', async () => {
    const { client } = await makeSubAdmin([...defaultReads(), PERMISSIONS.USER_WRITE])
    const created = await client.post('/v1/users', newUser('r8-made-1@test.local', 'SUB_ADMIN'))
    expect(created.status).toBe(403)
    expect(await prisma.user.count({ where: { email: 'r8-made-1@test.local' } })).toBe(0)

    const role = await client.post(`/v1/users/${world.testerUnassigned.id}/role`, {
      role: 'SUB_ADMIN',
    })
    expect(role.status).toBe(403)
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: world.testerUnassigned.id } })).role,
    ).toBe(Role.TESTER)

    // Other accounts are still theirs to make.
    const customer = await client.post('/v1/users', newUser('r8-cust-1@test.local', 'CUSTOMER'))
    expect(customer.status).toBe(201)
  })

  it('allows it with subadmin.manage', async () => {
    const { client } = await makeSubAdmin([
      ...defaultReads(),
      PERMISSIONS.USER_WRITE,
      PERMISSIONS.SUBADMIN_MANAGE,
    ])
    const created = await client.post('/v1/users', newUser('r8-made-2@test.local', 'SUB_ADMIN'))
    expect(created.status).toBe(201)
  })
})

function defaultReads(): string[] {
  return [
    PERMISSIONS.PROJECT_READ,
    PERMISSIONS.ORGANISATION_READ,
    PERMISSIONS.TESTER_READ,
    PERMISSIONS.BUG_READ,
    PERMISSIONS.COMMUNICATION_READ,
    PERMISSIONS.RATING_READ,
    PERMISSIONS.STATS_READ,
    PERMISSIONS.LEAD_READ,
    PERMISSIONS.BLOG_READ,
  ]
}

// ─── Scope shedding ─────────────────────────────────────────────────────────

describe('a scoped sub-admin cannot set up an unscoped one', () => {
  let scoped: Client
  let colleague: string

  beforeAll(async () => {
    ;({ client: scoped } = await makeSubAdmin([
      ...defaultReads(),
      PERMISSIONS.USER_WRITE,
      PERMISSIONS.SUBADMIN_MANAGE,
      SCOPE,
    ]))
    colleague = (await makeSubAdmin([PERMISSIONS.PROJECT_READ, SCOPE])).id
  })

  it('refuses a new sub-admin whose codes leave the scope out', async () => {
    const res = await scoped.post(
      '/v1/users',
      newUser('r8-shed-1@test.local', 'SUB_ADMIN', { permissionCodes: [PERMISSIONS.PROJECT_READ] }),
    )
    expect(res.status).toBe(403)
    expect(await prisma.user.count({ where: { email: 'r8-shed-1@test.local' } })).toBe(0)
  })

  it('gives a default-grant sub-admin the same scope', async () => {
    const res = await scoped.post('/v1/users', newUser('r8-shed-2@test.local', 'SUB_ADMIN'))
    expect(res.status).toBe(201)
    expect(await codesOf(res.body.data.id as string)).toContain(SCOPE)
  })

  it('gives a promoted account the same scope', async () => {
    const target = await prisma.user.create({
      data: {
        email: 'r8-shed-3@test.local',
        passwordHash: await hashPassword(PASSWORD),
        role: Role.CUSTOMER,
        status: UserStatus.ACTIVE,
        firstName: 'Promote',
      },
      select: { id: true },
    })
    const res = await scoped.post(`/v1/users/${target.id}/role`, { role: 'SUB_ADMIN' })
    expect(res.status).toBe(200)
    expect(await codesOf(target.id)).toContain(SCOPE)
  })

  it('refuses lifting the scope from a colleague, and allows saving it kept', async () => {
    const lifted = await scoped.put(`/v1/users/${colleague}/permissions`, {
      permissionCodes: [PERMISSIONS.PROJECT_READ],
    })
    expect(lifted.status).toBe(403)
    expect(await codesOf(colleague)).toContain(SCOPE)

    const kept = await scoped.put(`/v1/users/${colleague}/permissions`, {
      permissionCodes: [PERMISSIONS.PROJECT_READ, PERMISSIONS.BUG_READ, SCOPE],
    })
    expect(kept.status).toBe(200)
  })

  it('still lets an admin lift it', async () => {
    const res = await admin.put(`/v1/users/${colleague}/permissions`, {
      permissionCodes: [PERMISSIONS.PROJECT_READ],
    })
    expect(res.status).toBe(200)
    expect(await codesOf(colleague)).not.toContain(SCOPE)
  })
})

// ─── Demoted managers ───────────────────────────────────────────────────────

describe('a manager row does not survive leaving the staff side', () => {
  it('a role change away from sub-admin drops their project assignments', async () => {
    const { id } = await makeSubAdmin([PERMISSIONS.PROJECT_READ])
    await manage(id, world.projectB.id)
    const res = await admin.post(`/v1/users/${id}/role`, { role: 'CUSTOMER' })
    expect(res.status).toBe(200)
    expect(await prisma.managerAssignment.count({ where: { managerId: id } })).toBe(0)
  })

  it('a leftover row gives a customer nothing on another organisation’s project', async () => {
    await manage(world.customerA.id, world.projectB.id)
    try {
      expect((await customerA.get(`/v1/projects/${world.projectB.id}`)).status).toBe(404)
      expect(
        (await customerA.get(`/v1/triage/issues?projectId=${world.projectB.id}`)).status,
      ).not.toBe(200)
    } finally {
      await prisma.managerAssignment.deleteMany({ where: { managerId: world.customerA.id } })
    }
    // Their own organisation's project is untouched.
    expect((await customerA.get(`/v1/projects/${world.projectA.id}`)).status).toBe(200)
  })
})

// ─── Owner decision 21 ──────────────────────────────────────────────────────

describe('a scoped sub-admin cannot assign themselves a project', () => {
  // Outside their projects the project is not found for them, whoever they
  // name (PR #65 review, must fix 2); on their own they can assign someone else.
  it('refuses self-assignment outside their projects, and allows assigning someone else on theirs', async () => {
    const scoped = await makeSubAdmin([
      PERMISSIONS.MANAGER_READ,
      PERMISSIONS.MANAGER_WRITE,
      PERMISSIONS.PROJECT_READ,
      SCOPE,
    ])
    const self = await scoped.client.post('/v1/managers/assignments', {
      managerId: scoped.id,
      projectId: world.projectB.id,
    })
    expect(self.status).toBe(404)
    expect(await prisma.managerAssignment.count({ where: { managerId: scoped.id } })).toBe(0)

    await prisma.managerAssignment.create({
      data: { managerId: scoped.id, projectId: world.projectA.id },
    })
    const other = await scoped.client.post('/v1/managers/assignments', {
      managerId: world.subAdminLimited.id,
      projectId: world.projectA.id,
    })
    expect(other.status).toBe(201)
    await prisma.managerAssignment.deleteMany({
      where: { managerId: { in: [world.subAdminLimited.id, scoped.id] } },
    })
  })

  it('still lets an unscoped sub-admin assign themselves', async () => {
    const res = await unscoped.client.post('/v1/managers/assignments', {
      managerId: unscoped.id,
      projectId: world.projectB.id,
    })
    expect(res.status).toBe(201)
    await prisma.managerAssignment.deleteMany({ where: { managerId: unscoped.id } })
  })
})

// ─── Owner decision 19 ──────────────────────────────────────────────────────

describe('catalog writes need catalog.write', () => {
  it('refuses a sub-admin without it and allows one with it', async () => {
    const refused = await subAdminLimited.post('/v1/catalog/heard-about', { name: 'Round 8 radio' })
    expect(refused.status).toBe(403)
    const skill = await subAdminLimited.post('/v1/catalog/skills', { name: 'Round 8 skill' })
    expect(skill.status).toBe(403)
    expect(await prisma.heardAboutSource.count({ where: { name: 'Round 8 radio' } })).toBe(0)

    const allowed = await unscoped.client.post('/v1/catalog/heard-about', { name: 'Round 8 radio' })
    expect(allowed.status).toBe(201)
    const retire = await subAdminLimited.patch(`/v1/catalog/heard-about/${allowed.body.data.id}`, {
      isActive: false,
    })
    expect(retire.status).toBe(403)
  })

  it('reads stay open to everyone signed in', async () => {
    expect((await subAdminLimited.get('/v1/catalog')).status).toBe(200)
  })
})

// ─── Owner decision 23 and organisation.read ────────────────────────────────

describe('organisation members', () => {
  it('a customer owner cannot add an existing account directly', async () => {
    const res = await customerA.post(`/v1/organisations/${world.orgA.id}/members`, {
      userId: world.customerB.id,
      orgRole: 'MEMBER',
    })
    expect(res.status).toBe(403)
    expect(
      await prisma.organisationMember.count({
        where: { organisationId: world.orgA.id, userId: world.customerB.id },
      }),
    ).toBe(0)
  })

  it('the admin side cannot add a staff account, but can add a customer', async () => {
    const staff = await admin.post(`/v1/organisations/${world.orgA.id}/members`, {
      userId: world.subAdminLimited.id,
      orgRole: 'MEMBER',
    })
    expect(staff.status).toBe(400)

    const ok = await admin.post(`/v1/organisations/${world.orgA.id}/members`, {
      userId: world.customerB.id,
      orgRole: 'MEMBER',
    })
    expect(ok.status).toBe(201)
    await prisma.organisationMember.deleteMany({
      where: { organisationId: world.orgA.id, userId: world.customerB.id },
    })
  })

  it('a sub-admin without organisation.read cannot open an organisation', async () => {
    const { client } = await makeSubAdmin([PERMISSIONS.PROJECT_READ])
    const res = await client.get(`/v1/organisations/${world.orgA.id}`)
    expect(res.status).toBe(404)
    expect(JSON.stringify(res.body)).not.toContain('customer-a@test.local')
    expect((await client.get(`/v1/organisations/${world.orgA.id}/invitations`)).status).toBe(404)

    const reader = await makeSubAdmin([PERMISSIONS.ORGANISATION_READ])
    expect((await reader.client.get(`/v1/organisations/${world.orgA.id}`)).status).toBe(200)
  })
})

// ─── Owner decision 24 ──────────────────────────────────────────────────────

describe('starting a conversation', () => {
  const thread = (projectId: string, to: string) => ({
    type: 'PROJECT',
    projectId,
    participantIds: [to],
    message: 'Round 8 hello',
  })

  it('needs communication.write for a sub-admin', async () => {
    const res = await subAdminLimited.post(
      '/v1/communication/threads',
      thread(world.projectA.id, world.customerA.id),
    )
    expect(res.status).toBe(403)
  })

  it('needs the project in a scoped sub-admin’s scope', async () => {
    const scoped = await makeSubAdmin([
      PERMISSIONS.COMMUNICATION_READ,
      PERMISSIONS.COMMUNICATION_WRITE,
      PERMISSIONS.PROJECT_READ,
      SCOPE,
    ])
    await manage(scoped.id, world.projectA.id)
    const outside = await scoped.client.post(
      '/v1/communication/threads',
      thread(world.projectB.id, world.customerB.id),
    )
    expect(outside.status).toBe(403)
    expect(await prisma.thread.count({ where: { createdById: scoped.id } })).toBe(0)

    const inside = await scoped.client.post(
      '/v1/communication/threads',
      thread(world.projectA.id, world.customerA.id),
    )
    expect(inside.status).toBe(201)
  })

  it('still works for a sub-admin with the permission', async () => {
    const res = await unscoped.client.post(
      '/v1/communication/threads',
      thread(world.projectB.id, world.customerB.id),
    )
    expect(res.status).toBe(201)
  })
})

// ─── Owner decision 22 ──────────────────────────────────────────────────────

describe('a scoped sub-admin’s money and Jira access follow their projects', () => {
  let scoped: { id: string; client: Client }
  let rowA: string
  let rowB: string

  beforeAll(async () => {
    scoped = await makeSubAdmin([
      ...defaultReads(),
      PERMISSIONS.TRANSACTION_READ,
      PERMISSIONS.TRANSACTION_WRITE,
      PERMISSIONS.ORGANISATION_WRITE,
      SCOPE,
    ])
    await manage(scoped.id, world.projectA.id)
    const earning = (projectId: string, reference: string) =>
      prisma.transaction.create({
        data: {
          reference,
          type: TransactionType.TESTER_EARNING,
          amountMinor: 10000n,
          currency: 'INR',
          occurredAt: new Date(),
          projectId,
          counterpartyId: world.testerActive.id,
          recordedById: world.admin.id,
        },
        select: { id: true },
      })
    rowA = (await earning(world.projectA.id, 'TXN-R8-A')).id
    rowB = (await earning(world.projectB.id, 'TXN-R8-B')).id
  })

  it('lists and opens only rows on their projects', async () => {
    const list = await scoped.client.get('/v1/transactions')
    expect(list.status).toBe(200)
    const ids = (list.body.data as { id: string }[]).map((t) => t.id)
    expect(ids).toContain(rowA)
    expect(ids).not.toContain(rowB)
    expect((await scoped.client.get(`/v1/transactions/${rowB}`)).status).toBe(404)
    expect(
      (await scoped.client.patch(`/v1/transactions/${rowB}`, { description: 'x' })).status,
    ).toBe(404)
    expect(
      (await scoped.client.patch(`/v1/transactions/${rowA}`, { description: 'ok' })).status,
    ).toBe(200)
  })

  it('records money only on their projects, and never a tester payout', async () => {
    const body = (projectId: string) => ({
      type: 'TESTER_EARNING',
      amountMinor: '5000',
      projectId,
      counterpartyId: world.testerActive.id,
    })
    expect((await scoped.client.post('/v1/transactions', body(world.projectB.id))).status).toBe(403)
    expect((await scoped.client.post('/v1/transactions', body(world.projectA.id))).status).toBe(201)
    const payout = await scoped.client.post('/v1/transactions', {
      type: 'TESTER_PAYOUT',
      amountMinor: '100',
      counterpartyId: world.testerActive.id,
    })
    expect(payout.status).toBe(403)
  })

  it('gets no tester-wide balances', async () => {
    expect((await scoped.client.get('/v1/transactions/owed')).status).toBe(403)
    expect(
      (await scoped.client.get(`/v1/transactions/payouts/${world.testerActive.id}`)).status,
    ).toBe(403)
    // An unscoped sub-admin still does.
    expect((await unscoped.client.get('/v1/transactions/owed')).status).toBe(200)
  })

  it('reaches only the wallets of their projects’ organisations', async () => {
    expect((await scoped.client.get(`/v1/org-finance/organisations/${world.orgB.id}`)).status).toBe(
      404,
    )
    expect((await scoped.client.get(`/v1/org-finance/organisations/${world.orgA.id}`)).status).toBe(
      200,
    )
    const topUp = await scoped.client.post(
      `/v1/org-finance/organisations/${world.orgB.id}/top-ups`,
      {
        amountMinor: '1000',
        key: 'round8-topup-b',
      },
    )
    expect(topUp.status).toBe(404)
    const lock = await scoped.client.post(`/v1/org-finance/builds/${world.projectB.buildId}/lock`, {
      amountMinor: '1000',
      key: 'round8-lock-b',
    })
    expect(lock.status).toBe(404)
  })

  it('reaches only the Jira connections of their projects’ organisations', async () => {
    expect((await scoped.client.get(`/v1/bug-tracker/organisations/${world.orgB.id}`)).status).toBe(
      404,
    )
    expect((await scoped.client.get(`/v1/bug-tracker/organisations/${world.orgA.id}`)).status).toBe(
      200,
    )
  })

  it('sees no platform money on the dashboard, and only their projects counted', async () => {
    const mine = await scoped.client.get('/v1/stats/admin')
    expect(mine.status).toBe(200)
    expect(mine.body.data.finance).toBeNull()
    expect(mine.body.data.payouts).toBeNull()
    const all = await admin.get('/v1/stats/admin')
    const total = (byStatus: Record<string, number>) =>
      Object.values(byStatus).reduce((a, b) => a + b, 0)
    expect(total(mine.body.data.projects.byStatus)).toBe(1)
    expect(total(all.body.data.projects.byStatus)).toBe(2)
    expect(all.body.data.finance).not.toBeNull()
  })
})

// ─── Tester pickers and histories ───────────────────────────────────────────

describe('tester pickers and histories follow the caller’s projects', () => {
  it('the assignment picker answers only for a project the caller may staff', async () => {
    const scoped = await makeSubAdmin([PERMISSIONS.PROJECT_ASSIGN, PERMISSIONS.PROJECT_READ, SCOPE])
    await manage(scoped.id, world.projectA.id)
    const outside = await scoped.client.get(
      `/v1/testers/assignment-candidates?buildId=${world.projectB.buildId}`,
    )
    expect(outside.status).toBe(404)
    expect(JSON.stringify(outside.body)).not.toContain('tester-other@test.local')
    const inside = await scoped.client.get(
      `/v1/testers/assignment-candidates?buildId=${world.projectA.buildId}`,
    )
    expect(inside.status).toBe(200)
    expect(
      (
        await unscoped.client.get(
          `/v1/testers/assignment-candidates?buildId=${world.projectB.buildId}`,
        )
      ).status,
    ).toBe(200)
  })

  it('a tester’s engagement history leaves out projects the sub-admin cannot open', async () => {
    const profile = await prisma.testerProfile.findUniqueOrThrow({
      where: { userId: world.testerOther.id },
      select: { id: true },
    })
    const path = `/v1/testers/discover/${profile.id}/engagements`
    const scoped = await makeSubAdmin([PERMISSIONS.PROJECT_READ, SCOPE])
    const limited = await scoped.client.get(path)
    expect(limited.status).toBe(200)
    expect(JSON.stringify(limited.body)).not.toContain(world.projectB.id)

    const noRead = await makeSubAdmin([PERMISSIONS.TESTER_READ])
    expect(JSON.stringify((await noRead.client.get(path)).body)).not.toContain(world.projectB.id)

    const full = await unscoped.client.get(path)
    expect(JSON.stringify(full.body)).toContain(world.projectB.id)
  })
})

// ─── Report bug counts ──────────────────────────────────────────────────────

describe('project report bug counts follow bug.read', () => {
  it('a sub-admin without bug.read is not told about bugs', async () => {
    const { client } = await makeSubAdmin([PERMISSIONS.PROJECT_READ])
    const res = await client.get(`/v1/reports/by-project/${world.projectA.id}`)
    expect(res.status).toBe(200)
    expect(res.body.data.bugs.total).toBe(0)
    const full = await admin.get(`/v1/reports/by-project/${world.projectA.id}`)
    expect(full.body.data.bugs.total).toBeGreaterThan(0)
  })
})
