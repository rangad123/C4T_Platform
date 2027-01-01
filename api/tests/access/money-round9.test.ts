import { beforeAll, describe, expect, it, vi } from 'vitest'
import {
  PaymentAccountCountry,
  PaymentMethod,
  Role,
  TransactionType,
  UserStatus,
} from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { PERMISSIONS } from '../../src/config/permissions.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * Round 9 money fixes: a closed tester's wallet stays readable, a scoped
 * Sub-Admin cannot change or remove a payout, a plan is current through its
 * last day in India, and funds locked for a removed build can be released.
 */

let world: World
let admin: Client
let keyCounter = 0
const newKey = () => `r9-key-${Date.now()}-${++keyCounter}`

function ledgerRow(
  counterpartyId: string,
  type: TransactionType,
  amountMinor: bigint,
  extra: Record<string, unknown> = {},
) {
  return prisma.transaction.create({
    data: {
      reference: `TXN-R9-${Math.random().toString(36).slice(2, 10)}`,
      type,
      amountMinor,
      currency: 'INR',
      counterpartyId,
      recordedById: world.admin.id,
      occurredAt: new Date(),
      ...extra,
    },
  })
}

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  admin = await Client.signIn(world.admin.email)
})

describe('a tester who closed their account', () => {
  it('still has a wallet the admin can read, so the transfer can be recorded from their page', async () => {
    const id = world.testerInvited.id
    await prisma.paymentAccount.create({
      data: {
        userId: id,
        country: PaymentAccountCountry.INDIAN,
        paymentType: PaymentMethod.IND_BANK_ACCOUNT,
        secureDetails: Buffer.from('opaque'),
      },
    })
    await ledgerRow(id, TransactionType.TESTER_EARNING, 80_000n)
    await prisma.user.update({ where: { id }, data: { deletedAt: new Date() } })

    const res = await admin.get(`/v1/transactions/payouts/${id}`)
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ currency: 'INR', availableMinor: '80000' })
    // Still only testers.
    expect((await admin.get(`/v1/transactions/payouts/${world.customerA.id}`)).status).toBe(404)
  })
})

describe('a Sub-Admin held to their assigned projects', () => {
  let scoped: Client
  let payoutId: string
  let earningId: string

  beforeAll(async () => {
    const user = await prisma.user.create({
      data: {
        email: 'sub-scoped-money@test.local',
        passwordHash: await hashPassword(PASSWORD),
        role: Role.SUB_ADMIN,
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
        firstName: 'Sub',
        lastName: 'Scoped',
      },
      select: { id: true },
    })
    const permissions = await prisma.permission.findMany({
      where: {
        code: {
          in: [
            PERMISSIONS.TRANSACTION_READ,
            PERMISSIONS.TRANSACTION_WRITE,
            PERMISSIONS.PROJECT_READ,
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
      data: { managerId: user.id, projectId: world.projectA.id },
    })
    scoped = await Client.signIn('sub-scoped-money@test.local')

    const tester = world.testerActive.id
    await ledgerRow(tester, TransactionType.TESTER_EARNING, 100_000n)
    // A transfer filed under the project they manage, so they can see it.
    payoutId = (
      await ledgerRow(tester, TransactionType.TESTER_PAYOUT, 40_000n, {
        projectId: world.projectA.id,
      })
    ).id
    earningId = (
      await ledgerRow(tester, TransactionType.TESTER_EARNING, 5_000n, {
        projectId: world.projectA.id,
      })
    ).id
  })

  it('cannot remove a payout, which would put the money back in the tester’s wallet', async () => {
    expect((await scoped.get(`/v1/transactions/${payoutId}`)).status).toBe(200)
    const res = await scoped
      .delete(`/v1/transactions/${payoutId}`)
      .send({ reason: 'Recorded twice for one transfer' })
    expect(res.status).toBe(403)
    expect(await prisma.transaction.count({ where: { id: payoutId } })).toBe(1)
  })

  it('cannot change a payout’s TDS or net paid', async () => {
    const res = await scoped.patch(`/v1/transactions/${payoutId}`, { tdsAmountMinor: '4000' })
    expect(res.status).toBe(403)
    const row = await prisma.transaction.findUniqueOrThrow({ where: { id: payoutId } })
    expect(row.tdsAmountMinor).toBeNull()
  })

  it('still edits a credit on their own project, and an admin still removes the payout', async () => {
    const edited = await scoped.patch(`/v1/transactions/${earningId}`, { description: 'Sprint 1' })
    expect(edited.status).toBe(200)
    const removed = await admin
      .delete(`/v1/transactions/${payoutId}`)
      .send({ reason: 'Recorded twice for one transfer' })
    expect(removed.status).toBe(204)
  })
})

describe('a plan is current through its last day, in Indian dates', () => {
  it('a plan that starts and ends today is today’s plan', async () => {
    // Pinned to 01:30 in India, still the day before in UTC (the server's
    // zone), the last time that was: on the real clock this only bit from
    // 00:00 to 05:30 in India. In the past, so the fresh sign-in stays valid.
    const now = new Date()
    const pinned = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 20))
    if (pinned > now) pinned.setUTCDate(pinned.getUTCDate() - 1)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(pinned)
    try {
      const signedIn = await Client.signIn(world.admin.email)
      const created = await signedIn.post('/v1/org-finance/plans', { name: 'One day' })
      expect(created.status).toBe(201)
      const inIndia = new Date(pinned.getTime() + 330 * 60_000)
      const today = inIndia.toISOString().slice(0, 10)
      const assigned = await signedIn.post(`/v1/org-finance/organisations/${world.orgB.id}/plans`, {
        planId: created.body.data.id,
        startDate: today,
        endDate: today,
      })
      expect(assigned.status).toBe(201)

      const wallet = await signedIn.get(`/v1/org-finance/organisations/${world.orgB.id}`)
      expect(wallet.body.data.currentPlan?.plan.name).toBe('One day')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('funds locked for a build that was later removed', () => {
  let buildId: string

  beforeAll(async () => {
    buildId = (
      await prisma.build.create({
        data: { projectId: world.projectB.id, name: 'Sprint 2' },
        select: { id: true },
      })
    ).id
    const orgB = world.orgB.id
    expect(
      (
        await admin.post(`/v1/org-finance/organisations/${orgB}/top-ups`, {
          amountMinor: 50_000,
          key: newKey(),
        })
      ).status,
    ).toBe(201)
    expect(
      (
        await admin.post(`/v1/org-finance/builds/${buildId}/lock`, {
          amountMinor: 30_000,
          key: newKey(),
        })
      ).status,
    ).toBe(201)
    const removed = await admin.delete(`/v1/projects/${world.projectB.id}/builds/${buildId}`)
    expect(removed.status).toBe(204)
  })

  it('stay listed on the wallet, marked removed, and can be released to the balance', async () => {
    const before = await admin.get(`/v1/org-finance/organisations/${world.orgB.id}`)
    const listed = before.body.data.builds.find((b: { id: string }) => b.id === buildId)
    expect(listed).toMatchObject({ archived: true, remainingMinor: '30000' })

    const release = await admin.post(`/v1/org-finance/builds/${buildId}/release`)
    expect(release.status).toBe(201)
    expect(release.body.data).toMatchObject({ amountMinor: '30000' })

    const after = await admin.get(`/v1/org-finance/organisations/${world.orgB.id}`)
    expect(after.body.data).toMatchObject({ balanceMinor: '50000', lockedMinor: '0' })
    // Nothing is left on it, so it drops off the list.
    expect(after.body.data.builds.some((b: { id: string }) => b.id === buildId)).toBe(false)
  })

  it('takes no new lock', async () => {
    const res = await admin.post(`/v1/org-finance/builds/${buildId}/lock`, {
      amountMinor: 1_000,
      key: newKey(),
    })
    expect(res.status).toBe(404)
  })

  it('a build on a removed project takes no new lock either', async () => {
    await prisma.project.update({
      where: { id: world.projectB.id },
      data: { deletedAt: new Date() },
    })
    const res = await admin.post(`/v1/org-finance/builds/${world.projectB.buildId}/lock`, {
      amountMinor: 1_000,
      key: newKey(),
    })
    expect(res.status).toBe(404)
  })
})
