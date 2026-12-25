import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import { BugStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * Round 9, bugs lane: the duplicate link, what a bug read and a status move hand back, the
 * severity capability, and the end day of a date report.
 */

let w: World
let admin: Client
let custA: Client
let tActive: Client
let subLimited: Client

async function bugOn(
  reportedById: string,
  o: { status?: BugStatus; duplicateOfId?: string; createdAt?: Date; deletedAt?: Date } = {},
) {
  const bug = await prisma.bug.create({
    data: {
      reference: `BUG-R9-${Math.random().toString(36).slice(2, 10)}`,
      projectId: w.projectA.id,
      buildId: w.projectA.buildId,
      reportedById,
      title: 'A defect',
      description: 'Something is wrong here',
      stepsToReproduce: '1. Open 2. Look',
      expectedResult: 'It works',
      actualResult: 'It does not',
      severity: 'LOW',
      status: o.status ?? BugStatus.NEW,
      duplicateOfId: o.duplicateOfId ?? null,
      ...(o.createdAt ? { createdAt: o.createdAt } : {}),
      ...(o.deletedAt ? { deletedAt: o.deletedAt } : {}),
    },
    select: { id: true },
  })
  return bug.id
}

const linkOf = async (id: string) =>
  (await prisma.bug.findUniqueOrThrow({ where: { id } })).duplicateOfId

beforeAll(async () => {
  await resetDatabase()
  w = await seedWorld()
  ;[admin, custA, tActive, subLimited] = await Promise.all([
    Client.signIn(w.admin.email),
    Client.signIn(w.customerA.email),
    Client.signIn(w.testerActive.email),
    Client.signIn(w.subAdminLimited.email),
  ])
}, 60_000)

afterAll(async () => {
  await prisma.$disconnect()
})

describe('the duplicate link goes with the DUPLICATE status', () => {
  it('a reporter cannot unlink their own duplicate from its original', async () => {
    const original = await bugOn(w.testerActive.id)
    const dup = await bugOn(w.testerActive.id, {
      status: BugStatus.DUPLICATE,
      duplicateOfId: original,
    })
    const res = await tActive.post(`/v1/bugs/${dup}/status`, { duplicateOfId: null })
    expect(res.status).toBe(400)
    expect(await linkOf(dup)).toBe(original)
  })

  it('a reporter cannot re-point it either', async () => {
    const original = await bugOn(w.testerActive.id)
    const other = await bugOn(w.testerActive.id)
    const dup = await bugOn(w.testerActive.id, {
      status: BugStatus.DUPLICATE,
      duplicateOfId: original,
    })
    const res = await tActive.post(`/v1/bugs/${dup}/status`, { duplicateOfId: other })
    expect(res.status).toBe(403)
    expect(await linkOf(dup)).toBe(original)
  })

  it('nobody pins a link on a bug that is not a duplicate', async () => {
    const original = await bugOn(w.testerActive.id)
    const bug = await bugOn(w.testerActive.id, { status: BugStatus.CONFIRMED })
    const res = await custA.post(`/v1/bugs/${bug}/status`, { duplicateOfId: original })
    expect(res.status).toBe(400)
    expect(await linkOf(bug)).toBeNull()
  })

  it('two bugs cannot be marked duplicates of each other', async () => {
    const a = await bugOn(w.testerActive.id)
    const b = await bugOn(w.testerActive.id, { status: BugStatus.DUPLICATE, duplicateOfId: a })
    const res = await admin.post(`/v1/bugs/${a}/status`, { status: 'DUPLICATE', duplicateOfId: b })
    expect(res.status).toBe(400)
    expect((await prisma.bug.findUniqueOrThrow({ where: { id: a } })).status).toBe(BugStatus.NEW)
  })

  it('the customer and the platform still mark and re-point duplicates', async () => {
    const first = await bugOn(w.testerActive.id)
    const second = await bugOn(w.testerActive.id)
    const dup = await bugOn(w.testerActive.id)
    await custA
      .post(`/v1/bugs/${dup}/status`, { status: 'DUPLICATE', duplicateOfId: first })
      .expect(200)
    expect(await linkOf(dup)).toBe(first)
    await admin.post(`/v1/bugs/${dup}/status`, { duplicateOfId: second }).expect(200)
    expect(await linkOf(dup)).toBe(second)
    // Leaving DUPLICATE with the customer's "clear duplicate" tick still works.
    await custA
      .post(`/v1/bugs/${dup}/status`, { status: 'CONFIRMED', duplicateOfId: null })
      .expect(200)
    expect(await linkOf(dup)).toBeNull()
  })
})

describe('the original of a duplicate, as each reader sees it', () => {
  it("a tester is not told another tester's report they cannot open", async () => {
    // testersCanSeeOtherBugs is off on project A, so testerActive cannot open this one.
    const theirs = await bugOn(w.testerInvited.id)
    const mine = await bugOn(w.testerActive.id, {
      status: BugStatus.DUPLICATE,
      duplicateOfId: theirs,
    })
    await tActive.get(`/v1/bugs/${theirs}`).expect(404)
    const res = await tActive.get(`/v1/bugs/${mine}`).expect(200)
    expect(res.body.data.duplicateOf).toBeNull()
    // The customer can open it, so they still get the link.
    const asCustomer = await custA.get(`/v1/bugs/${mine}`).expect(200)
    expect(asCustomer.body.data.duplicateOf?.id).toBe(theirs)
  })

  it('a tester still sees their own original', async () => {
    const original = await bugOn(w.testerActive.id)
    const dup = await bugOn(w.testerActive.id, {
      status: BugStatus.DUPLICATE,
      duplicateOfId: original,
    })
    const res = await tActive.get(`/v1/bugs/${dup}`).expect(200)
    expect(res.body.data.duplicateOf?.id).toBe(original)
  })

  it('a withdrawn original is not linked to on any portal', async () => {
    const gone = await bugOn(w.testerActive.id, { deletedAt: new Date() })
    const dup = await bugOn(w.testerActive.id, {
      status: BugStatus.DUPLICATE,
      duplicateOfId: gone,
    })
    for (const reader of [admin, custA, tActive]) {
      const res = await reader.get(`/v1/bugs/${dup}`).expect(200)
      expect(res.body.data.duplicateOf).toBeNull()
    }
  })
})

describe('what a write hands back', () => {
  it("a customer's status move does not return the reporter's email", async () => {
    const bug = await bugOn(w.testerActive.id)
    const res = await custA.post(`/v1/bugs/${bug}/status`, { status: 'CONFIRMED' }).expect(200)
    expect(res.body.data.reportedBy.firstName).toBeDefined()
    expect(res.body.data.reportedBy).not.toHaveProperty('email')
    expect(JSON.stringify(res.body)).not.toContain(w.testerActive.email)
    // Admin-side still gets it.
    const byAdmin = await admin.post(`/v1/bugs/${bug}/status`, { status: 'IN_PROGRESS' })
    expect(byAdmin.status).toBe(200)
    expect(byAdmin.body.data.reportedBy.email).toBe(w.testerActive.email)
  })
})

describe('a bulk move reports what it moved', () => {
  it('a bug already in the target status, or sent twice, is not counted as moved', async () => {
    const fresh = await bugOn(w.testerActive.id)
    const already = await bugOn(w.testerActive.id, { status: BugStatus.CONFIRMED })
    const res = await admin
      .post('/v1/bugs/bulk-status', { ids: [fresh, already, fresh], status: 'CONFIRMED' })
      .expect(200)
    expect(res.body.data.updated).toEqual([fresh])
    expect(res.body.data.skipped).toEqual([{ id: already, reason: 'Already CONFIRMED' }])
    const history = await prisma.bugStatusHistory.count({ where: { bugId: fresh } })
    expect(history).toBe(1)
  })
})

describe('severity is offered only to someone who may change it', () => {
  it('a sub-admin with bug.read only is not offered it, and is refused', async () => {
    const bug = await bugOn(w.testerActive.id)
    const res = await subLimited.get(`/v1/bugs/${bug}`).expect(200)
    expect(res.body.data.capabilities.canChangeSeverity).toBe(false)
    await subLimited.post(`/v1/bugs/${bug}/status`, { severity: 'HIGH' }).expect(403)

    const asAdmin = await admin.get(`/v1/bugs/${bug}`).expect(200)
    expect(asAdmin.body.data.capabilities.canChangeSeverity).toBe(true)
  })
})

describe('a date report covers its last day', () => {
  it('counts the bugs reported on the end day, and a one-day range is that day', async () => {
    await bugOn(w.testerActive.id, { createdAt: new Date('2026-03-09T23:30:00.000Z') })
    await bugOn(w.testerActive.id, { createdAt: new Date('2026-03-10T12:00:00.000Z') })
    await bugOn(w.testerActive.id, { createdAt: new Date('2026-03-11T00:30:00.000Z') })

    const oneDay = await admin
      .get('/v1/reports/by-date?startDate=2026-03-10&endDate=2026-03-10')
      .expect(200)
    expect(oneDay.body.data.bugs.total).toBe(1)

    const twoDays = await admin
      .get('/v1/reports/by-date?startDate=2026-03-09&endDate=2026-03-10')
      .expect(200)
    expect(twoDays.body.data.bugs.total).toBe(2)

    // The bug list's own date filter reads a bare end day the same way.
    const list = await admin
      .get(`/v1/bugs?projectId=${w.projectA.id}&startDate=2026-03-10&endDate=2026-03-10`)
      .expect(200)
    expect(list.body.data).toHaveLength(1)
  })
})
