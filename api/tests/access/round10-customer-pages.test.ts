import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import { BugSeverity, BugStatus, TransactionType } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * Round 10, customer pages lane: what the API hands the customer pages.
 */

let world: World
let admin: Client
let customerA: Client

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  ;[admin, customerA] = await Promise.all([
    Client.signIn(world.admin.email),
    Client.signIn(world.customerA.email),
  ])
  await prisma.transaction.create({
    data: {
      reference: 'TXN-R10-0001',
      type: TransactionType.TESTER_PAYOUT,
      amountMinor: 120_000n,
      organisationId: world.orgA.id,
      counterpartyId: world.testerActive.id,
      recordedById: world.admin.id,
      occurredAt: new Date(),
    },
  })
}, 60_000)

afterAll(async () => {
  await prisma.$disconnect()
})

describe('GET /v1/organisations/:id', () => {
  it('tells a customer nothing about the ledger, not even how many rows it has', async () => {
    const res = await customerA.get(`/v1/organisations/${world.orgA.id}`)
    expect(res.status).toBe(200)
    expect(res.body.data._count.projects).toBeGreaterThan(0)
    expect(res.body.data._count).not.toHaveProperty('transactions')
  })

  it('still gives the delivery team the count', async () => {
    const res = await admin.get(`/v1/organisations/${world.orgA.id}`)
    expect(res.status).toBe(200)
    expect(res.body.data._count.transactions).toBe(1)
  })
})

describe('GET /v1/bugs?open=true', () => {
  let fixed: string
  let criticalOpen: string

  beforeAll(async () => {
    const base = {
      projectId: world.projectA.id,
      buildId: world.projectA.buildId,
      reportedById: world.testerActive.id,
      description: 'd',
      stepsToReproduce: 's',
    }
    fixed = (
      await prisma.bug.create({
        data: {
          ...base,
          reference: 'BUG-R10-0001',
          title: 'Fixed',
          status: BugStatus.FIXED,
          severity: BugSeverity.CRITICAL,
        },
      })
    ).id
    criticalOpen = (
      await prisma.bug.create({
        data: {
          ...base,
          reference: 'BUG-R10-0002',
          title: 'Being fixed',
          status: BugStatus.IN_PROGRESS,
          severity: BugSeverity.CRITICAL,
        },
      })
    ).id
  })

  const ids = (body: { data: { id: string }[] }) => body.data.map((row) => row.id).sort()

  it('lists the rows the dashboard counts as open bugs, and no closed one', async () => {
    const [list, stats] = await Promise.all([
      customerA.get('/v1/bugs?open=true'),
      customerA.get('/v1/stats/customer'),
    ])
    expect(list.status).toBe(200)
    expect(ids(list.body)).toEqual([world.bugA.id, criticalOpen].sort())
    expect(ids(list.body)).not.toContain(fixed)
    expect(list.body.meta.total).toBe(stats.body.data.openBugs)
  })

  it('with severity, matches the critical-bugs tile', async () => {
    const [list, stats] = await Promise.all([
      customerA.get('/v1/bugs?open=true&severity=CRITICAL'),
      customerA.get('/v1/stats/customer'),
    ])
    expect(ids(list.body)).toEqual([criticalOpen])
    expect(list.body.meta.total).toBe(stats.body.data.openCriticalBugs)
  })

  it('without it, still lists every status', async () => {
    const res = await customerA.get('/v1/bugs')
    expect(ids(res.body)).toContain(fixed)
  })
})
