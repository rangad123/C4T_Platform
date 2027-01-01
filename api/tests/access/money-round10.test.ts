import { beforeAll, describe, expect, it } from 'vitest'
import {
  PaymentAccountCountry,
  PaymentMethod,
  ProjectStatus,
  Role,
  TesterStatus,
  UserStatus,
} from '@prisma/client'
import { PERMISSIONS } from '../../src/config/permissions.js'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/** Round 10, platform lane `money`. */

let world: World
let admin: Client
let counter = 0
const newKey = () => `r10-money-${Date.now()}-${++counter}`

async function newTester(paymentType?: PaymentMethod) {
  const email = `r10-money-${++counter}@test.local`
  const user = await prisma.user.create({
    data: {
      email,
      passwordHash: await hashPassword(PASSWORD),
      role: Role.TESTER,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName: 'Ten',
      lastName: 'Money',
      testerProfile: {
        create: { status: TesterStatus.ACTIVE, verifiedAt: new Date(), countryCode: 'IN' },
      },
    },
    select: { id: true },
  })
  if (paymentType) {
    await prisma.paymentAccount.create({
      data: {
        userId: user.id,
        country:
          paymentType === PaymentMethod.PAYPAL || paymentType === PaymentMethod.NON_IND_BANK_ACCOUNT
            ? PaymentAccountCountry.NON_INDIAN
            : PaymentAccountCountry.INDIAN,
        paymentType,
        secureDetails: Buffer.from('opaque'),
      },
    })
  }
  return { id: user.id, email }
}

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  admin = await Client.signIn(world.admin.email)
})

/** A build on `projectId` with `amountMinor` locked for it from a fresh top-up of org A. */
async function fundedBuild(projectId: string, amountMinor: number) {
  const build = await prisma.build.create({
    data: { projectId, name: `Funded ${++counter}` },
    select: { id: true },
  })
  const topUp = await admin.post(`/v1/org-finance/organisations/${world.orgA.id}/top-ups`, {
    amountMinor,
    key: newKey(),
  })
  expect(topUp.status).toBe(201)
  const lock = await admin.post(`/v1/org-finance/builds/${build.id}/lock`, {
    amountMinor,
    key: newKey(),
  })
  expect(lock.status).toBe(201)
  return build.id
}

async function scopedSubAdmin(email: string, projectId: string) {
  const user = await prisma.user.create({
    data: {
      email,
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
  await prisma.managerAssignment.create({ data: { managerId: user.id, projectId } })
  return Client.signIn(email)
}

describe('an organisation wallet read by a Sub-Admin held to their assigned projects', () => {
  it('shows only the builds and wallet moves of their own projects', async () => {
    // Org A's second project, which the Sub-Admin does not manage.
    const other = await prisma.project.create({
      data: {
        reference: 'C4T-TEST-R10M',
        organisationId: world.orgA.id,
        createdById: world.customerA.id,
        title: 'Project A2',
        status: ProjectStatus.IN_PROGRESS,
      },
      select: { id: true },
    })
    const ownBuild = await fundedBuild(world.projectA.id, 20_000)
    const otherBuild = await fundedBuild(other.id, 30_000)
    const tester = await newTester(PaymentMethod.IND_BANK_ACCOUNT)
    const draw = await admin.post('/v1/transactions', {
      type: 'TESTER_EARNING',
      amountMinor: 12_000,
      currency: 'INR',
      counterpartyId: tester.id,
      buildId: otherBuild,
    })
    expect(draw.status).toBe(201)

    const scoped = await scopedSubAdmin('r10-money-scoped@test.local', world.projectA.id)
    // Their ledger does not show the other project's payment to the tester...
    const ledger = await scoped.get(`/v1/transactions?counterpartyId=${tester.id}`)
    expect(ledger.status).toBe(200)
    expect(ledger.body.data).toHaveLength(0)

    // ...and neither does the wallet page.
    const res = await scoped.get(`/v1/org-finance/organisations/${world.orgA.id}`)
    expect(res.status).toBe(200)
    const wallet = res.body.data as {
      balanceMinor: string
      builds: { id: string }[]
      history: { build: { id: string } | null; counterparty: unknown }[]
    }
    const buildIds = wallet.builds.map((b) => b.id)
    expect(buildIds).toContain(ownBuild)
    expect(buildIds).not.toContain(otherBuild)
    expect(wallet.history.some((r) => r.build?.id === otherBuild)).toBe(false)
    expect(wallet.history.some((r) => r.build?.id === ownBuild)).toBe(true)
    // Top-ups belong to the organisation, which is in their scope.
    expect(wallet.history.some((r) => r.build === null)).toBe(true)

    // A full admin still sees everything.
    const full = await admin.get(`/v1/org-finance/organisations/${world.orgA.id}`)
    expect(full.body.data.builds.map((b: { id: string }) => b.id)).toContain(otherBuild)
    expect(
      full.body.data.history.some(
        (r: { build: { id: string } | null }) => r.build?.id === otherBuild,
      ),
    ).toBe(true)
  })
})

describe('a transfer against a request in another currency', () => {
  it('is refused for its currency, not as more than the tester asked for', async () => {
    const tester = await newTester(PaymentMethod.PAYPAL)
    // A rupee balance left from before the tester moved to PayPal.
    await prisma.transaction.create({
      data: {
        reference: `TXN-R10M-${++counter}`,
        type: 'TESTER_EARNING',
        amountMinor: 100_000n,
        currency: 'INR',
        counterpartyId: tester.id,
        recordedById: world.admin.id,
        occurredAt: new Date(),
      },
    })
    const credit = await admin.post('/v1/transactions', {
      type: 'TESTER_EARNING',
      amountMinor: 3_000,
      currency: 'USD',
      counterpartyId: tester.id,
    })
    expect(credit.status).toBe(201)
    const testerClient = await Client.signIn(tester.email)
    const request = await testerClient.post('/v1/transactions/payouts/request', {})
    expect(request.status).toBe(201)
    expect(request.body.data.currency).toBe('USD')

    // ₹1,000 is not "more than" $30: it is the wrong currency.
    const transfer = await admin.post('/v1/transactions', {
      type: 'TESTER_PAYOUT',
      amountMinor: 100_000,
      currency: 'INR',
      counterpartyId: tester.id,
      key: newKey(),
    })
    expect(transfer.status).toBe(400)
    expect(transfer.body.error.message).toBe('The tester asked to be paid in USD')
  })
})

describe('changing a payout’s TDS', () => {
  it('keeps the old figures in the audit row', async () => {
    const tester = await newTester(PaymentMethod.IND_BANK_ACCOUNT)
    expect(
      (
        await admin.post('/v1/transactions', {
          type: 'TESTER_EARNING',
          amountMinor: 100_000,
          currency: 'INR',
          counterpartyId: tester.id,
        })
      ).status,
    ).toBe(201)
    const payout = await admin.post('/v1/transactions', {
      type: 'TESTER_PAYOUT',
      amountMinor: 100_000,
      currency: 'INR',
      counterpartyId: tester.id,
      tdsAmountMinor: 10_000,
      key: newKey(),
    })
    expect(payout.status).toBe(201)

    const patched = await admin.patch(`/v1/transactions/${payout.body.data.id}`, {
      tdsAmountMinor: '0',
    })
    expect(patched.status).toBe(200)
    expect(patched.body.data.paidAmountMinor).toBe('100000')

    const audit = await prisma.auditLog.findFirst({
      where: { action: 'transaction.updated', entityId: payout.body.data.id },
    })
    // The ₹100 withheld before the edit is still on record.
    expect(audit?.before).toEqual({ tdsAmountMinor: '10000', paidAmountMinor: '90000' })
    expect(audit?.after).toEqual({ tdsAmountMinor: '0', paidAmountMinor: '100000' })
  })
})

describe('the tester money ledger', () => {
  it('leaves out the organisation wallet’s escrow rows when asked, and keeps the tester’s credit', async () => {
    const buildId = await fundedBuild(world.projectA.id, 50_000)
    const tester = await newTester(PaymentMethod.IND_BANK_ACCOUNT)
    const draw = await admin.post('/v1/transactions', {
      type: 'TESTER_EARNING',
      amountMinor: 10_000,
      currency: 'INR',
      counterpartyId: tester.id,
      buildId,
    })
    expect(draw.status).toBe(201)
    await prisma.build.update({ where: { id: buildId }, data: { status: 'CLOSED' } })
    expect((await admin.post(`/v1/org-finance/builds/${buildId}/release`, {})).status).toBe(201)
    // A legacy adjustment naming the tester is not escrow.
    const legacy = await prisma.transaction.create({
      data: {
        reference: `TXN-R10M-${++counter}`,
        type: 'ADJUSTMENT',
        amountMinor: 500n,
        currency: 'INR',
        counterpartyId: tester.id,
        recordedById: world.admin.id,
        occurredAt: new Date(),
      },
    })

    const query = `type=TESTER_EARNING,TESTER_PAYOUT,ADJUSTMENT&buildId=${buildId}`
    const everything = await admin.get(`/v1/transactions?${query}`)
    expect(everything.status).toBe(200)
    // Lock, draw and release are all filed under the build.
    expect(everything.body.data).toHaveLength(3)

    const ledger = await admin.get(`/v1/transactions?${query}&excludeEscrow=true`)
    expect(ledger.status).toBe(200)
    expect(ledger.body.data.map((r: { id: string }) => r.id)).toEqual([draw.body.data.id])
    expect(
      ledger.body.meta.totalsByType.find((t: { type: string }) => t.type === 'ADJUSTMENT'),
    ).toBeUndefined()

    const mine = await admin.get(
      `/v1/transactions?counterpartyId=${tester.id}&excludeEscrow=true&type=ADJUSTMENT`,
    )
    expect(mine.body.data.map((r: { id: string }) => r.id)).toEqual([legacy.id])
  })
})
