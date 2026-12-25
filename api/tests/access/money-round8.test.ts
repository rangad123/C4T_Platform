import { beforeAll, describe, expect, it } from 'vitest'
import { PaymentAccountCountry, PaymentMethod, TransactionType } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * Round 8 money rules: one wallet per currency, a minimum per currency,
 * testers who closed their account still payable, a form key on a payout,
 * TDS only on payouts, and date filters in Indian time.
 */

let world: World
let admin: Client

/** A ledger row written straight to the database, as the legacy import did. */
function legacyRow(
  counterpartyId: string,
  type: TransactionType,
  amountMinor: bigint,
  currency: string,
  extra: Record<string, unknown> = {},
) {
  return prisma.transaction.create({
    data: {
      reference: `TXN-R8-${Math.random().toString(36).slice(2, 10)}`,
      type,
      amountMinor,
      currency,
      counterpartyId,
      recordedById: world.admin.id,
      occurredAt: new Date(),
      ...extra,
    },
  })
}

function paymentDetails(userId: string, paymentType: PaymentMethod) {
  return prisma.paymentAccount.create({
    data: {
      userId,
      country:
        paymentType === PaymentMethod.PAYPAL || paymentType === PaymentMethod.NON_IND_BANK_ACCOUNT
          ? PaymentAccountCountry.NON_INDIAN
          : PaymentAccountCountry.INDIAN,
      paymentType,
      secureDetails: Buffer.from('opaque'),
    },
  })
}

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  admin = await Client.signIn(world.admin.email)
})

describe('one wallet per currency', () => {
  let paypal: Client
  let paypalId: string

  beforeAll(async () => {
    paypalId = world.testerUnassigned.id
    paypal = await Client.signIn(world.testerUnassigned.email)
    await paymentDetails(paypalId, PaymentMethod.PAYPAL)
  })

  it('refuses a credit in another currency than the payment details, with a plain message', async () => {
    const res = await admin.post('/v1/transactions', {
      type: TransactionType.TESTER_EARNING,
      amountMinor: 100_000,
      currency: 'INR',
      counterpartyId: paypalId,
    })
    expect(res.status).toBe(400)
    expect(res.body.error.message).toBe(
      'This tester is paid in USD, from their payment details. Record it in USD.',
    )
    expect(await prisma.transaction.count({ where: { counterpartyId: paypalId } })).toBe(0)
  })

  it('keeps a legacy rupee balance out of the dollar wallet', async () => {
    // $20 credited the normal way; ₹1,000 left over from before the rule.
    const usd = await admin.post('/v1/transactions', {
      type: TransactionType.TESTER_EARNING,
      amountMinor: 2_000,
      currency: 'USD',
      counterpartyId: paypalId,
    })
    expect(usd.status).toBe(201)
    await legacyRow(paypalId, TransactionType.TESTER_EARNING, 100_000n, 'INR')

    const mine = await paypal.get('/v1/transactions/payouts/mine')
    expect(mine.status).toBe(200)
    expect(mine.body.data).toMatchObject({
      currency: 'USD',
      availableMinor: '2000',
      creditedMinor: '2000',
      otherWallets: [
        {
          currency: 'INR',
          availableMinor: '100000',
          creditedMinor: '100000',
          paidOutMinor: '0',
          requestedMinor: '0',
        },
      ],
    })
    const asAdmin = await admin.get(`/v1/transactions/payouts/${paypalId}`)
    expect(asAdmin.body.data).toMatchObject({ currency: 'USD', availableMinor: '2000' })
    expect(asAdmin.body.data.otherWallets).toHaveLength(1)
  })

  it('a request takes only the dollar wallet, and $10 is enough', async () => {
    const mine = await paypal.get('/v1/transactions/payouts/mine')
    expect(mine.body.data).toMatchObject({
      minimumMinor: '1000',
      meetsMinimum: true,
      canRequest: true,
    })
    const made = await paypal.post('/v1/transactions/payouts/request', {})
    expect(made.status).toBe(201)
    expect(made.body.data).toMatchObject({ amountMinor: '2000', currency: 'USD' })
  })

  it('a direct transfer is checked against its own currency’s wallet', async () => {
    await prisma.payoutRequest.deleteMany({ where: { testerId: paypalId } })
    // $20 available; the ₹1,000 must not make a $50 transfer fit.
    const res = await admin.post('/v1/transactions', {
      type: TransactionType.TESTER_PAYOUT,
      amountMinor: 5_000,
      currency: 'USD',
      counterpartyId: paypalId,
    })
    expect(res.status).toBe(400)
    expect(res.body.error.message).toMatch(/more than the tester has available/)
  })
})

describe('minimum payout per currency', () => {
  it('a rupee wallet still needs ₹500', async () => {
    const id = world.testerOther.id
    const client = await Client.signIn(world.testerOther.email)
    await paymentDetails(id, PaymentMethod.IND_BANK_ACCOUNT)
    await legacyRow(id, TransactionType.TESTER_EARNING, 40_000n, 'INR')

    const mine = await client.get('/v1/transactions/payouts/mine')
    expect(mine.body.data).toMatchObject({
      currency: 'INR',
      minimumMinor: '50000',
      meetsMinimum: false,
      canRequest: false,
    })
    const made = await client.post('/v1/transactions/payouts/request', {})
    expect(made.status).toBe(400)
    expect(made.body.error.message).toMatch(/below the minimum/)
  })
})

describe('a tester who closed their account while owed money', () => {
  let closedId: string

  beforeAll(async () => {
    closedId = world.testerInvited.id
    await paymentDetails(closedId, PaymentMethod.IND_BANK_ACCOUNT)
    await legacyRow(closedId, TransactionType.TESTER_EARNING, 70_000n, 'INR')
    await prisma.user.update({ where: { id: closedId }, data: { deletedAt: new Date() } })
  })

  it('stays on Pending payments, marked account closed, and both totals agree', async () => {
    const owed = await admin.get('/v1/transactions/owed?limit=100')
    expect(owed.status).toBe(200)
    const row = owed.body.data.find((r: { testerId: string }) => r.testerId === closedId)
    expect(row).toMatchObject({ accountClosed: true, owedMinor: '70000', currency: 'INR' })

    const listed = (owed.body.data as { currency: string; owedMinor: string }[])
      .filter((r) => r.currency === 'INR')
      .reduce((sum, r) => sum + BigInt(r.owedMinor), 0n)
    const stats = await admin.get('/v1/stats/admin')
    const dashboard = (
      stats.body.data.payouts.owed as { currency: string; amountMinor: string }[]
    ).find((o) => o.currency === 'INR')
    expect(dashboard?.amountMinor).toBe(listed.toString())
  })

  it('can be paid what they are owed, but credited nothing new', async () => {
    const paid = await admin.post('/v1/transactions', {
      type: TransactionType.TESTER_PAYOUT,
      amountMinor: 70_000,
      currency: 'INR',
      counterpartyId: closedId,
    })
    expect(paid.status).toBe(201)

    const credit = await admin.post('/v1/transactions', {
      type: TransactionType.TESTER_EARNING,
      amountMinor: 1_000,
      currency: 'INR',
      counterpartyId: closedId,
    })
    expect(credit.status).toBe(400)
    expect(credit.body.error.message).toBe('This tester closed their account')
  })
})

describe('a form key on a payout', () => {
  let testerId: string

  beforeAll(async () => {
    testerId = world.testerActive.id
    await paymentDetails(testerId, PaymentMethod.IND_BANK_ACCOUNT)
    await legacyRow(testerId, TransactionType.TESTER_EARNING, 500_000n, 'INR')
  })

  const payout = (key: string, amountMinor = 100_000) =>
    admin.post('/v1/transactions', {
      type: TransactionType.TESTER_PAYOUT,
      amountMinor,
      currency: 'INR',
      counterpartyId: testerId,
      key,
    })

  it('a resubmitted form returns the first payout instead of recording a second', async () => {
    const first = await payout('form-key-0001')
    expect(first.status).toBe(201)
    const again = await payout('form-key-0001')
    expect(again.status).toBe(200)
    expect(again.body.meta).toEqual({ replayed: true })
    expect(again.body.data.id).toBe(first.body.data.id)
    expect(
      await prisma.transaction.count({
        where: { counterpartyId: testerId, type: TransactionType.TESTER_PAYOUT },
      }),
    ).toBe(1)
  })

  it('two submits of one form at the same moment record one payout', async () => {
    const results = await Promise.all([payout('form-key-0002'), payout('form-key-0002')])
    expect(results.map((r) => r.status).sort()).toEqual([200, 201])
    expect(await prisma.transaction.count({ where: { walletKey: 'payout:form-key-0002' } })).toBe(1)
  })

  it('a key reused for a different payout is refused', async () => {
    const res = await payout('form-key-0001', 50_000)
    expect(res.status).toBe(409)
  })

  it('a replay also works after the payout settled a request', async () => {
    const client = await Client.signIn(world.testerActive.email)
    const req = await client.post('/v1/transactions/payouts/request', { amountMinor: 60_000 })
    expect(req.status).toBe(201)
    const first = await payout('form-key-0003', 60_000)
    expect(first.status).toBe(201)
    const again = await payout('form-key-0003', 60_000)
    expect(again.status).toBe(200)
    expect(again.body.data.id).toBe(first.body.data.id)
  })
})

describe('TDS is withheld from a payout only', () => {
  it('refuses TDS on a credit, which the wallet never deducted', async () => {
    const res = await admin.post('/v1/transactions', {
      type: TransactionType.TESTER_EARNING,
      amountMinor: 10_000,
      currency: 'INR',
      counterpartyId: world.testerActive.id,
      tdsAmountMinor: 1_000,
    })
    expect(res.status).toBe(400)
    expect(res.body.error.message).toBe('TDS is withheld from a payout only')

    const earning = await legacyRow(
      world.testerActive.id,
      TransactionType.TESTER_EARNING,
      10_000n,
      'INR',
      { tdsAmountMinor: 500n },
    )
    expect(
      (await admin.patch(`/v1/transactions/${earning.id}`, { tdsAmountMinor: '1000' })).status,
    ).toBe(400)
    // A TDS recorded on a credit before the rule can still be cleared.
    expect(
      (await admin.patch(`/v1/transactions/${earning.id}`, { tdsAmountMinor: '0' })).status,
    ).toBe(200)
  })

  it('a wrong TDS on a payout can be set back to zero', async () => {
    const row = await legacyRow(
      world.testerActive.id,
      TransactionType.TESTER_PAYOUT,
      10_000n,
      'INR',
      { tdsAmountMinor: 1_000n, paidAmountMinor: 9_000n },
    )
    const res = await admin.patch(`/v1/transactions/${row.id}`, { tdsAmountMinor: '0' })
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ tdsAmountMinor: '0', paidAmountMinor: '10000' })
  })
})

describe('financial year and month filters follow Indian dates', () => {
  it('files a payout made at 02:30 IST on 1 April under April and the new year', async () => {
    const row = await legacyRow(
      world.testerOther.id,
      TransactionType.TESTER_PAYOUT,
      100n,
      'INR',
      // 1 Apr 2026 02:30 IST.
      { occurredAt: new Date('2026-03-31T21:00:00Z'), reference: 'TXN-R8-IST-0001' },
    )
    const ids = async (query: string) =>
      ((await admin.get(`/v1/transactions?limit=100&${query}`)).body.data as { id: string }[]).map(
        (r) => r.id,
      )
    expect(await ids('financeYear=2026')).toContain(row.id)
    expect(await ids('financeYear=2025')).not.toContain(row.id)
    expect(await ids('month=2026-04')).toContain(row.id)
    expect(await ids('month=2026-03')).not.toContain(row.id)
  })

  it('keeps a date-only entry on its own day', async () => {
    const row = await legacyRow(world.testerOther.id, TransactionType.TESTER_PAYOUT, 100n, 'INR', {
      occurredAt: new Date('2026-03-31T00:00:00Z'),
    })
    const res = await admin.get('/v1/transactions?limit=100&financeYear=2025')
    expect((res.body.data as { id: string }[]).map((r) => r.id)).toContain(row.id)
  })
})

describe('a counterparty is always a tester', () => {
  it('refuses a customer or an admin as the counterparty, and notifies nobody', async () => {
    for (const [type, counterpartyId] of [
      [TransactionType.CUSTOMER_INVOICE, world.customerA.id],
      [TransactionType.ADJUSTMENT, world.subAdminFull.id],
    ] as const) {
      const res = await admin.post('/v1/transactions', {
        type,
        amountMinor: 1_000,
        currency: 'INR',
        organisationId: world.orgA.id,
        counterpartyId,
      })
      expect(res.status).toBe(400)
      expect(res.body.error.message).toBe('The counterparty is not a tester account')
      expect(await prisma.notification.count({ where: { userId: counterpartyId } })).toBe(0)
    }
  })
})
