import { beforeAll, describe, expect, it, vi } from 'vitest'

const sent = vi.hoisted(() => [] as { to: string; subject: string }[])
vi.mock('../../src/lib/mailer.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sendMail: vi.fn((message: { to: string; subject: string }) => {
    sent.push({ to: message.to, subject: message.subject })
    return Promise.resolve()
  }),
}))

import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client, anon } from '../helpers/client.js'

/**
 * Round 8, notifications: who is told, how often, and whether what they are
 * told about can be opened.
 */

let w: World
let admin: Client
let custA: Client
let tActive: Client
let tOther: Client

beforeAll(async () => {
  await resetDatabase()
  w = await seedWorld()
  const sign = (u: { email: string }) => Client.signIn(u.email)
  ;[admin, custA, tActive, tOther] = await Promise.all([
    sign(w.admin),
    sign(w.customerA),
    sign(w.testerActive),
    sign(w.testerOther),
  ])
})

const notices = (userId: string, where: Record<string, unknown> = {}) =>
  prisma.notification.findMany({ where: { userId, ...where } })

/** Email is detached from the request; give it a moment to go out. */
async function mailTo(to: string, subject: RegExp): Promise<boolean> {
  for (let i = 0; i < 40; i++) {
    if (sent.some((m) => m.to === to && subject.test(m.subject))) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return false
}

describe('sending a broadcast twice at once', () => {
  it('reaches each recipient once', async () => {
    const draft = await admin.post('/v1/communication/broadcasts', {
      subject: 'Holiday schedule',
      body: 'We are closed on Friday.',
      recipientIds: [w.testerActive.id, w.testerOther.id],
    })
    expect(draft.status).toBe(201)
    const id = draft.body.data.id as string

    const [a, b] = await Promise.all([
      admin.post(`/v1/communication/broadcasts/${id}/send`),
      admin.post(`/v1/communication/broadcasts/${id}/send`),
    ])
    expect([a.status, b.status].sort()).toEqual([200, 400])

    const threads = await prisma.thread.count({
      where: { subject: 'Holiday schedule', participants: { some: { userId: w.testerActive.id } } },
    })
    expect(threads).toBe(1)
    expect(
      await notices(w.testerActive.id, { title: 'New message: Holiday schedule' }),
    ).toHaveLength(1)
  })
})

describe('announcements', () => {
  it('publishing a draft twice at once notifies each reader once', async () => {
    const draft = await admin.post('/v1/communication/announcements', {
      title: 'Maintenance window',
      body: 'The platform is down on Sunday.',
      audience: 'TESTERS',
      publishNow: false,
    })
    expect(draft.status).toBe(201)
    const id = draft.body.data.id as string

    const [a, b] = await Promise.all([
      admin.patch(`/v1/communication/announcements/${id}`, { publishNow: true }),
      admin.patch(`/v1/communication/announcements/${id}`, { publishNow: true }),
    ])
    expect([a.status, b.status]).toEqual([200, 200])
    expect(
      await notices(w.testerActive.id, { type: 'ANNOUNCEMENT', title: 'Maintenance window' }),
    ).toHaveLength(1)
  })

  it('a single announcement is readable only by those the list shows it to', async () => {
    const make = async (body: Record<string, unknown>) => {
      const r = await admin.post('/v1/communication/announcements', {
        body: 'Details inside.',
        ...body,
      })
      expect(r.status).toBe(201)
      return r.body.data.id as string
    }
    const draft = await make({ title: 'Unreleased plan', audience: 'ALL', publishNow: false })
    const staff = await make({ title: 'Staff only note', audience: 'ADMINS' })
    const projectB = await make({
      title: 'Project B news',
      audience: 'TESTERS',
      projectId: w.projectB.id,
    })
    const everyone = await make({ title: 'Hello everyone', audience: 'ALL' })

    const one = (c: Client, id: string) => c.get(`/v1/communication/announcements/${id}`)
    expect((await one(tActive, draft)).status).toBe(404)
    expect((await one(custA, staff)).status).toBe(404)
    expect((await one(tActive, staff)).status).toBe(404)
    expect((await one(tActive, projectB)).status).toBe(404)

    expect((await one(tOther, projectB)).status).toBe(200)
    expect((await one(tActive, everyone)).status).toBe(200)
    expect((await one(admin, draft)).status).toBe(200)
  })
})

describe('a new demo request', () => {
  it('is announced only to staff who may open leads', async () => {
    // subAdminLimited holds every *.read; take lead.read away.
    await prisma.userPermission.deleteMany({
      where: { userId: w.subAdminLimited.id, permission: { code: 'lead.read' } },
    })

    const r = await anon().post('/v1/leads').send({
      firstName: 'Asha',
      lastName: 'Rao',
      email: 'asha@prospect.example',
      company: 'Prospect Ltd',
    })
    expect(r.status).toBe(201)

    const told = async (userId: string) =>
      (await notices(userId, { type: 'SYSTEM', title: 'New demo request' })).length
    expect(await told(w.subAdminLimited.id)).toBe(0)
    expect(await told(w.subAdminFull.id)).toBe(1)
    expect(await told(w.admin.id)).toBe(1)
  })
})

describe('suspending a tester', () => {
  it('emails them, though the suspended account cannot sign in to read the bell', async () => {
    const profile = await prisma.testerProfile.findUniqueOrThrow({
      where: { userId: w.testerOther.id },
      select: { id: true },
    })
    await prisma.user.update({
      where: { id: w.testerOther.id },
      data: { emailVerifiedAt: new Date() },
    })
    const r = await admin.patch(`/v1/testers/${profile.id}/status`, {
      status: 'SUSPENDED',
      reason: 'Repeated duplicate reports',
    })
    expect(r.status).toBe(200)
    expect(await mailTo(w.testerOther.email, /tester status is now suspended/)).toBe(true)

    // Restore for the tests below.
    await admin.patch(`/v1/testers/${profile.id}/status`, { status: 'ACTIVE' }).expect(200)
  })
})

describe('test cases', () => {
  let testCaseId: string

  beforeAll(async () => {
    const created = await admin.post('/v1/test-cases', {
      buildId: w.projectA.buildId,
      title: 'Checkout with a saved card',
      description: 'Pay with a card already on file',
      steps: '1. Add to cart 2. Pay',
      expectedResult: 'The order is placed',
    })
    expect(created.status).toBe(201)
    testCaseId = created.body.data.id
  })

  it('assigning a tester who already holds the case does not tell them again', async () => {
    const assign = () =>
      admin.post(`/v1/test-cases/${testCaseId}/assignments`, { testerIds: [w.testerActive.id] })
    await assign().expect(201)
    await assign().expect(201)
    expect(
      await notices(w.testerActive.id, { title: 'A test case has been assigned to you' }),
    ).toHaveLength(1)
  })

  // Round 9 decision 9: the customer hears once the report is approved, not when it is filed.
  it('an approved report sends the customer to a page in their own portal', async () => {
    const filed = await tActive
      .post(`/v1/test-cases/${testCaseId}/reports`, { result: 'FAIL' })
      .expect(201)
    await admin
      .post(`/v1/test-reports/${filed.body.data.id}/review`, { decision: 'APPROVED' })
      .expect(200)
    const [notice] = await notices(w.customerA.id, {
      title: { startsWith: 'A test report (fail)' },
    })
    expect(notice?.link).toBeTruthy()
    expect(notice!.link!.startsWith('/app/admin/')).toBe(false)
  })
})

describe('project status changes', () => {
  it('do not notify the person who made the change', async () => {
    const project = await prisma.project.create({
      data: {
        reference: 'PRJ-R8N1',
        title: 'Draft to submit',
        organisationId: w.orgA.id,
        createdById: w.customerA.id,
        status: 'DRAFT',
      },
      select: { id: true },
    })
    const r = await custA.post(`/v1/projects/${project.id}/status`, { status: 'SUBMITTED' })
    expect(r.status).toBe(200)
    expect(
      await notices(w.customerA.id, {
        type: 'PROJECT_STATUS_CHANGED',
        link: `/app/projects/${project.id}`,
      }),
    ).toHaveLength(0)
  })
})

describe('assigning a manager', () => {
  it('tells them once, and never tells someone who assigned themselves', async () => {
    const assign = (managerId: string) =>
      admin.post('/v1/managers/assignments', { managerId, projectId: w.projectB.id })
    await assign(w.subAdminFull.id).expect(201)
    await assign(w.subAdminFull.id).expect(201)
    await assign(w.admin.id).expect(201)

    const managing = (userId: string) =>
      notices(userId, { type: 'PROJECT_ASSIGNED', title: { startsWith: 'You are now managing' } })
    expect(await managing(w.subAdminFull.id)).toHaveLength(1)
    expect(await managing(w.admin.id)).toHaveLength(0)
  })
})
