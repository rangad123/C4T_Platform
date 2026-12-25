import { beforeAll, describe, expect, it } from 'vitest'
import {
  BuildStatus,
  PaymentAccountCountry,
  PaymentMethod,
  Role,
  TesterStatus,
  TransactionType,
  UserStatus,
} from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * Owner decisions of 2026-12-25 on tester money (round 8 questions 14 and 16,
 * round 9 questions 12 to 15).
 */

let world: World
let admin: Client
let counter = 0
const newKey = () => `pd2-key-${Date.now()}-${++counter}`

async function newTester(paymentType?: PaymentMethod) {
  const email = `pd2-tester-${++counter}@test.local`
  const user = await prisma.user.create({
    data: {
      email,
      passwordHash: await hashPassword(PASSWORD),
      role: Role.TESTER,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName: 'Pd',
      lastName: 'Two',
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

/** A ledger row written straight to the database, as the legacy import did. */
function legacyRow(testerId: string, type: TransactionType, amountMinor: bigint, currency: string) {
  return prisma.transaction.create({
    data: {
      reference: `TXN-PD2-${Math.random().toString(36).slice(2, 10)}`,
      type,
      amountMinor,
      currency,
      counterpartyId: testerId,
      recordedById: world.admin.id,
      occurredAt: new Date(),
    },
  })
}

function record(body: Record<string, unknown>) {
  return admin.post('/v1/transactions', body)
}

async function wallet(testerId: string) {
  const res = await admin.get(`/v1/transactions/payouts/${testerId}`)
  expect(res.status).toBe(200)
  return res.body.data as {
    currency: string
    availableMinor: string
    otherWallets: { currency: string; availableMinor: string }[]
  }
}

async function orgWallet(orgId: string) {
  const res = await admin.get(`/v1/org-finance/organisations/${orgId}`)
  expect(res.status).toBe(200)
  return res.body.data as { balanceMinor: string; lockedMinor: string }
}

/** A build on project A with `amountMinor` locked for it from a fresh top-up. */
async function fundedBuild(amountMinor: number) {
  const build = await prisma.build.create({
    data: { projectId: world.projectA.id, name: `Funded ${++counter}` },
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

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  admin = await Client.signIn(world.admin.email)
})

describe('r8-14: money held in another currency than the payment details', () => {
  it('is paid by a direct transfer in that currency, up to that currency’s balance', async () => {
    const tester = await newTester(PaymentMethod.IND_BANK_ACCOUNT)
    await legacyRow(tester.id, TransactionType.TESTER_EARNING, 3_000n, 'USD')

    const paid = await record({
      type: TransactionType.TESTER_PAYOUT,
      amountMinor: 2_000,
      currency: 'USD',
      counterpartyId: tester.id,
    })
    expect(paid.status).toBe(201)
    expect((await wallet(tester.id)).otherWallets).toEqual([
      expect.objectContaining({ currency: 'USD', availableMinor: '1000' }),
    ])

    const tooMuch = await record({
      type: TransactionType.TESTER_PAYOUT,
      amountMinor: 1_001,
      currency: 'USD',
      counterpartyId: tester.id,
    })
    expect(tooMuch.status).toBe(400)
    expect(tooMuch.body.error.message).toMatch(/more than the tester has available/)
  })

  it('a new credit in that currency is still refused', async () => {
    const tester = await newTester(PaymentMethod.IND_BANK_ACCOUNT)
    const res = await record({
      type: TransactionType.TESTER_EARNING,
      amountMinor: 1_000,
      currency: 'USD',
      counterpartyId: tester.id,
    })
    expect(res.status).toBe(400)
    expect(res.body.error.message).toBe(
      'This tester is paid in INR, from their payment details. Record it in INR.',
    )
  })
})

describe('r8-16: a credit to a build after its locked funds were released', () => {
  it('is recorded unfunded, not drawn from the lock', async () => {
    const buildId = await fundedBuild(10_000)
    await prisma.build.update({ where: { id: buildId }, data: { status: BuildStatus.CLOSED } })
    expect((await admin.post(`/v1/org-finance/builds/${buildId}/release`)).status).toBe(201)
    const before = await orgWallet(world.orgA.id)

    const tester = await newTester(PaymentMethod.IND_BANK_ACCOUNT)
    const res = await record({
      type: TransactionType.TESTER_EARNING,
      amountMinor: 4_000,
      counterpartyId: tester.id,
      buildId,
    })
    expect(res.status).toBe(201)
    const row = await prisma.transaction.findUniqueOrThrow({ where: { id: res.body.data.id } })
    expect(row).toMatchObject({ walletMove: null, organisationId: null, buildId })
    expect(await orgWallet(world.orgA.id)).toMatchObject(before)
    expect((await wallet(tester.id)).availableMinor).toBe('4000')
  })
})

describe('r9-13: a tester paid in dollars on a rupee-funded build', () => {
  it('is credited in dollars, unfunded, and the lock is untouched', async () => {
    const buildId = await fundedBuild(10_000)
    const before = await orgWallet(world.orgA.id)
    const tester = await newTester(PaymentMethod.PAYPAL)

    const res = await record({
      type: TransactionType.TESTER_EARNING,
      amountMinor: 2_500,
      currency: 'USD',
      counterpartyId: tester.id,
      buildId,
    })
    expect(res.status).toBe(201)
    const row = await prisma.transaction.findUniqueOrThrow({ where: { id: res.body.data.id } })
    expect(row).toMatchObject({ walletMove: null, organisationId: null, currency: 'USD' })
    expect(await orgWallet(world.orgA.id)).toMatchObject(before)
    expect(await wallet(tester.id)).toMatchObject({ currency: 'USD', availableMinor: '2500' })
  })

  it('a rupee tester on the same build still draws from the lock', async () => {
    const buildId = await fundedBuild(10_000)
    const tester = await newTester(PaymentMethod.IND_BANK_ACCOUNT)
    const res = await record({
      type: TransactionType.TESTER_EARNING,
      amountMinor: 2_500,
      counterpartyId: tester.id,
      buildId,
    })
    expect(res.status).toBe(201)
    const row = await prisma.transaction.findUniqueOrThrow({ where: { id: res.body.data.id } })
    expect(row.walletMove).toBe('DRAW')
  })

  it('a dollar credit for a tester with no payment details is still refused there', async () => {
    const buildId = await fundedBuild(10_000)
    const tester = await newTester()
    const res = await record({
      type: TransactionType.TESTER_EARNING,
      amountMinor: 2_500,
      currency: 'USD',
      counterpartyId: tester.id,
      buildId,
    })
    expect(res.status).toBe(400)
    expect(res.body.error.message).toBe('This build is funded in INR')
  })
})

describe('r9-12: removing a credit recorded by mistake', () => {
  const remove = (id: string, reason = 'Credited to the wrong tester') =>
    admin.delete(`/v1/transactions/${id}`).send({ reason })

  it('removes an unpaid credit, with the reason in the audit log, and the wallet updates', async () => {
    const tester = await newTester(PaymentMethod.IND_BANK_ACCOUNT)
    const keep = await record({
      type: TransactionType.TESTER_EARNING,
      amountMinor: 1_000,
      counterpartyId: tester.id,
    })
    const wrong = await record({
      type: TransactionType.TESTER_EARNING,
      amountMinor: 500_000,
      counterpartyId: tester.id,
    })
    expect(keep.status).toBe(201)
    expect(wrong.status).toBe(201)
    expect((await wallet(tester.id)).availableMinor).toBe('501000')

    expect((await remove(wrong.body.data.id)).status).toBe(204)
    expect(await prisma.transaction.count({ where: { id: wrong.body.data.id } })).toBe(0)
    expect((await wallet(tester.id)).availableMinor).toBe('1000')

    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { entityId: wrong.body.data.id, action: 'transaction.earning_removed' },
    })
    expect(audit.after).toEqual({ reason: 'Credited to the wrong tester' })
    expect(audit.before).toMatchObject({ amountMinor: '500000', counterpartyId: tester.id })
  })

  it('needs a reason', async () => {
    const tester = await newTester(PaymentMethod.IND_BANK_ACCOUNT)
    const row = await record({
      type: TransactionType.TESTER_EARNING,
      amountMinor: 1_000,
      counterpartyId: tester.id,
    })
    const res = await admin.delete(`/v1/transactions/${row.body.data.id}`).send({})
    expect(res.status).toBe(422)
    expect(await prisma.transaction.count({ where: { id: row.body.data.id } })).toBe(1)
  })

  it('refuses a credit already paid out', async () => {
    const tester = await newTester(PaymentMethod.IND_BANK_ACCOUNT)
    const credit = await record({
      type: TransactionType.TESTER_EARNING,
      amountMinor: 100_000,
      counterpartyId: tester.id,
    })
    const payout = await record({
      type: TransactionType.TESTER_PAYOUT,
      amountMinor: 80_000,
      counterpartyId: tester.id,
    })
    expect(payout.status).toBe(201)
    const res = await remove(credit.body.data.id)
    expect(res.status).toBe(400)
    expect(res.body.error.message).toBe(
      'This credit has already been paid out or asked for in a payout request, so it stays.',
    )
    expect(await prisma.transaction.count({ where: { id: credit.body.data.id } })).toBe(1)
  })

  it('refuses a credit the tester has asked to be paid', async () => {
    const tester = await newTester(PaymentMethod.IND_BANK_ACCOUNT)
    const credit = await record({
      type: TransactionType.TESTER_EARNING,
      amountMinor: 100_000,
      counterpartyId: tester.id,
    })
    const client = await Client.signIn(tester.email)
    expect((await client.post('/v1/transactions/payouts/request', {})).status).toBe(201)
    expect((await remove(credit.body.data.id)).status).toBe(400)
  })

  it('refuses a credit drawn from a build’s locked funds', async () => {
    const buildId = await fundedBuild(10_000)
    const tester = await newTester(PaymentMethod.IND_BANK_ACCOUNT)
    const credit = await record({
      type: TransactionType.TESTER_EARNING,
      amountMinor: 4_000,
      counterpartyId: tester.id,
      buildId,
    })
    const res = await remove(credit.body.data.id)
    expect(res.status).toBe(400)
    expect(res.body.error.message).toMatch(/funds locked for its build/)
  })
})

describe('r9-14: payment details while a payout request is open', () => {
  it('cannot be changed until the request is cancelled', async () => {
    const tester = await newTester(PaymentMethod.IND_BANK_ACCOUNT)
    await record({
      type: TransactionType.TESTER_EARNING,
      amountMinor: 60_000,
      counterpartyId: tester.id,
    })
    const client = await Client.signIn(tester.email)
    const request = await client.post('/v1/transactions/payouts/request', {})
    expect(request.status).toBe(201)

    const paypal = { country: 'NON_INDIAN', paymentType: 'PAYPAL', paypalEmail: 'pd2@paypal.test' }
    const refused = await client.put('/v1/payment-accounts/mine', paypal)
    expect(refused.status).toBe(409)
    expect(refused.body.error.message).toBe(
      'You have a payout request in progress. Cancel it, or wait until it is paid, before changing your payment details.',
    )
    const row = await prisma.paymentAccount.findUniqueOrThrow({ where: { userId: tester.id } })
    expect(row.paymentType).toBe(PaymentMethod.IND_BANK_ACCOUNT)

    expect(
      (await client.delete(`/v1/transactions/payouts/requests/${request.body.data.id}`)).status,
    ).toBe(204)
    const saved = await client.put('/v1/payment-accounts/mine', paypal)
    expect(saved.status).toBe(200)
    expect(saved.body.data.paymentType).toBe('PAYPAL')
  })
})

describe('r9-15: a role change away from tester while they are owed money', () => {
  it('is refused, naming the balance', async () => {
    const tester = await newTester(PaymentMethod.IND_BANK_ACCOUNT)
    await record({
      type: TransactionType.TESTER_EARNING,
      amountMinor: 150_000,
      counterpartyId: tester.id,
    })
    await legacyRow(tester.id, TransactionType.TESTER_EARNING, 2_000n, 'USD')

    const res = await admin.post(`/v1/users/${tester.id}/role`, { role: 'CUSTOMER' })
    expect(res.status).toBe(409)
    expect(res.body.error.message).toBe(
      'This tester is still owed ₹1,500.00 and $20.00. Pay it out before changing their role.',
    )
    const user = await prisma.user.findUniqueOrThrow({ where: { id: tester.id } })
    expect(user.role).toBe(Role.TESTER)
  })

  it('money in an open request is still owed', async () => {
    const tester = await newTester(PaymentMethod.IND_BANK_ACCOUNT)
    await record({
      type: TransactionType.TESTER_EARNING,
      amountMinor: 60_000,
      counterpartyId: tester.id,
    })
    const client = await Client.signIn(tester.email)
    expect((await client.post('/v1/transactions/payouts/request', {})).status).toBe(201)
    const res = await admin.post(`/v1/users/${tester.id}/role`, { role: 'CUSTOMER' })
    expect(res.status).toBe(409)
    expect(res.body.error.message).toMatch(/still owed ₹600\.00/)
  })

  it('goes ahead once they are paid in full', async () => {
    const tester = await newTester(PaymentMethod.IND_BANK_ACCOUNT)
    await record({
      type: TransactionType.TESTER_EARNING,
      amountMinor: 60_000,
      counterpartyId: tester.id,
    })
    const paid = await record({
      type: TransactionType.TESTER_PAYOUT,
      amountMinor: 60_000,
      tdsAmountMinor: 6_000,
      counterpartyId: tester.id,
    })
    expect(paid.status).toBe(201)
    const res = await admin.post(`/v1/users/${tester.id}/role`, { role: 'CUSTOMER' })
    expect(res.status).toBe(200)
    expect(res.body.data.role).toBe(Role.CUSTOMER)
  })
})
