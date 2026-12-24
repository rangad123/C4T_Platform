import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest'

const sent = vi.hoisted(() => [] as { to: string; subject: string }[])
vi.mock('../../src/lib/mailer.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sendMail: vi.fn((message: { to: string; subject: string }) => {
    sent.push({ to: message.to, subject: message.subject })
    return Promise.resolve()
  }),
}))
import { AssignmentStatus, BugStatus, ProjectStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * Rules on project work that one path enforced and a sibling path did not:
 * the bulk bug move against the single one, test results against bug reports,
 * the counts on a project against the lists they summarise, and date order on
 * an edit against the create.
 */

let w: World
let admin: Client
let custA: Client
let tActive: Client
let tSecond: Client

/** A bug on project A, reported by testerActive, in the given state. */
async function bugIn(status: BugStatus, extra: { resolvedAt?: Date } = {}) {
  const bug = await prisma.bug.create({
    data: {
      reference: `BUG-R7-${Math.random().toString(36).slice(2, 10)}`,
      projectId: w.projectA.id,
      buildId: w.projectA.buildId,
      reportedById: w.testerActive.id,
      title: 'A defect',
      description: 'Something is wrong here',
      stepsToReproduce: '1. Open 2. Look',
      expectedResult: 'It works',
      actualResult: 'It does not',
      severity: 'LOW',
      status,
      ...extra,
    },
    select: { id: true },
  })
  return bug.id
}

beforeAll(async () => {
  await resetDatabase()
  w = await seedWorld()
  // A second tester working project A's build, so test case reads have someone else in them.
  await prisma.projectAssignment.create({
    data: {
      projectId: w.projectA.id,
      buildId: w.projectA.buildId,
      testerId: w.testerUnassigned.id,
      status: AssignmentStatus.ACTIVE,
    },
  })
  ;[admin, custA, tActive, tSecond] = await Promise.all([
    Client.signIn(w.admin.email),
    Client.signIn(w.customerA.email),
    Client.signIn(w.testerActive.email),
    Client.signIn(w.testerUnassigned.email),
  ])
}, 60_000)

afterAll(async () => {
  await prisma.$disconnect()
})

describe('bulk bug status follows the single-bug rules', () => {
  it('refuses a bulk duplicate, which has no bug to name as the original', async () => {
    const id = await bugIn(BugStatus.NEW)
    const res = await admin.post('/v1/bugs/bulk-status', { ids: [id], status: 'DUPLICATE' })
    expect(res.status).toBe(422)
    expect((await prisma.bug.findUniqueOrThrow({ where: { id } })).status).toBe(BugStatus.NEW)
  })

  it('refuses a bulk rejection or won’t fix without a note', async () => {
    const id = await bugIn(BugStatus.NEW)
    for (const status of ['REJECTED', 'WONT_FIX']) {
      const res = await admin.post('/v1/bugs/bulk-status', { ids: [id], status })
      expect(res.status).toBe(422)
    }
    expect((await prisma.bug.findUniqueOrThrow({ where: { id } })).status).toBe(BugStatus.NEW)
  })

  it('tells the reporter, as a single move does', async () => {
    const id = await bugIn(BugStatus.CONFIRMED)
    const res = await admin.post('/v1/bugs/bulk-status', { ids: [id], status: 'FIXED' })
    expect(res.status).toBe(200)
    expect(res.body.data.updated).toEqual([id])

    const notice = await prisma.notification.findFirst({
      where: { userId: w.testerActive.id, type: 'BUG_STATUS_CHANGED', link: `/app/bugs/${id}` },
    })
    expect(notice).not.toBeNull()
  })
})

describe('a bulk bug move mails each person once', () => {
  it('writes every in-app notice but sends the reporter one email', async () => {
    const ids = [
      await bugIn(BugStatus.CONFIRMED),
      await bugIn(BugStatus.CONFIRMED),
      await bugIn(BugStatus.CONFIRMED),
    ]
    sent.length = 0
    const res = await admin.post('/v1/bugs/bulk-status', { ids, status: 'FIXED' })
    expect(res.body.data.updated).toEqual(ids)

    const notices = await prisma.notification.count({
      where: {
        userId: w.testerActive.id,
        type: 'BUG_STATUS_CHANGED',
        link: { in: ids.map((id) => `/app/bugs/${id}`) },
      },
    })
    expect(notices).toBe(3)
    await vi.waitFor(() => {
      expect(sent.filter((m) => m.to === w.testerActive.email)).toHaveLength(1)
    })
    // Give any stray detached send a moment to show up.
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(sent.filter((m) => m.to === w.testerActive.email)).toHaveLength(1)
  })
})

describe('resolvedAt moves only with the status', () => {
  const fixedOn = new Date('2026-10-01T10:00:00.000Z')

  it('a severity correction on a fixed bug keeps the date it was fixed', async () => {
    const id = await bugIn(BugStatus.FIXED, { resolvedAt: fixedOn })
    expect((await admin.post(`/v1/bugs/${id}/status`, { severity: 'HIGH' })).status).toBe(200)
    const after = await prisma.bug.findUniqueOrThrow({ where: { id } })
    expect(after.severity).toBe('HIGH')
    expect(after.resolvedAt?.toISOString()).toBe(fixedOn.toISOString())
  })

  it('the same through the bulk move', async () => {
    const id = await bugIn(BugStatus.VERIFIED, { resolvedAt: fixedOn })
    const res = await admin.post('/v1/bugs/bulk-status', { ids: [id], severity: 'CRITICAL' })
    expect(res.body.data.updated).toEqual([id])
    const after = await prisma.bug.findUniqueOrThrow({ where: { id } })
    expect(after.resolvedAt?.toISOString()).toBe(fixedOn.toISOString())
  })

  it('a real move still stamps it', async () => {
    const id = await bugIn(BugStatus.CONFIRMED)
    await admin.post(`/v1/bugs/${id}/status`, { status: 'FIXED' }).expect(200)
    expect((await prisma.bug.findUniqueOrThrow({ where: { id } })).resolvedAt).not.toBeNull()
  })
})

describe('test cases', () => {
  let testCaseId: string

  beforeAll(async () => {
    const created = await admin.post('/v1/test-cases', {
      buildId: w.projectA.buildId,
      title: 'Sign in with email',
      description: 'Sign in with a known account',
      steps: '1. Open sign in 2. Submit',
      expectedResult: 'The dashboard opens',
    })
    expect(created.status).toBe(201)
    testCaseId = created.body.data.id
    await admin
      .post(`/v1/test-cases/${testCaseId}/assignments`, {
        testerIds: [w.testerActive.id, w.testerUnassigned.id],
      })
      .expect(201)
    await tActive.post(`/v1/test-cases/${testCaseId}/reports`, { result: 'PASS' }).expect(201)
    // The other tester ran it last, so their result is the newest on the case.
    await tSecond.post(`/v1/test-cases/${testCaseId}/reports`, { result: 'FAIL' }).expect(201)
    await prisma.testReport.updateMany({
      where: { testCaseId },
      data: { reviewStatus: 'APPROVED' },
    })
  })

  it('a tester sees their own assignment and their own result, not the other tester’s', async () => {
    for (const res of [
      await tActive.get(`/v1/test-cases?buildId=${w.projectA.buildId}`),
      await tActive.get('/v1/test-cases'),
    ]) {
      expect(res.status).toBe(200)
      const [tc] = res.body.data
      expect(tc.assignments.map((a: { tester: { id: string } }) => a.tester.id)).toEqual([
        w.testerActive.id,
      ])
      expect(tc.reports.map((r: { result: string }) => r.result)).toEqual(['PASS'])
      expect(tc._count.reports).toBe(1)
    }
    const one = await tActive.get(`/v1/test-cases/${testCaseId}`)
    expect(one.body.data.reports.map((r: { result: string }) => r.result)).toEqual(['PASS'])
    expect(one.body.data.createdBy).not.toHaveProperty('email')
  })

  it('no tester email address reaches a customer or a tester', async () => {
    for (const res of [
      await custA.get(`/v1/test-cases?buildId=${w.projectA.buildId}`),
      await custA.get(`/v1/test-cases/${testCaseId}`),
      await tActive.get(`/v1/test-cases/${testCaseId}`),
    ]) {
      expect(res.status).toBe(200)
      const body = JSON.stringify(res.body.data)
      expect(body).not.toContain(w.testerActive.email)
      expect(body).not.toContain(w.testerUnassigned.email)
    }
    // The customer still sees both testers' approved results.
    const asCustomer = await custA.get(`/v1/test-cases/${testCaseId}`)
    expect(asCustomer.body.data.reports).toHaveLength(2)
    // Staff keep the addresses.
    const asAdmin = await admin.get(`/v1/test-cases/${testCaseId}`)
    expect(JSON.stringify(asAdmin.body.data)).toContain(w.testerActive.email)
  })

  it('a tester taken off the build cannot file results there from another build', async () => {
    const other = await prisma.build.create({
      data: { projectId: w.projectA.id, name: 'Release 2' },
      select: { id: true },
    })
    await prisma.projectAssignment.create({
      data: {
        projectId: w.projectA.id,
        buildId: other.id,
        testerId: w.testerUnassigned.id,
        status: AssignmentStatus.ACTIVE,
      },
    })
    await prisma.projectAssignment.updateMany({
      where: { buildId: w.projectA.buildId, testerId: w.testerUnassigned.id },
      data: { status: AssignmentStatus.REMOVED },
    })

    const res = await tSecond.post(`/v1/test-cases/${testCaseId}/reports`, { result: 'PASS' })
    expect(res.status).toBe(403)
  })

  it('a paused project takes no test results, as it takes no bugs', async () => {
    await prisma.project.update({
      where: { id: w.projectA.id },
      data: { status: ProjectStatus.PAUSED },
    })
    try {
      const res = await tActive.post(`/v1/test-cases/${testCaseId}/reports`, { result: 'PASS' })
      expect(res.status).toBe(409)
    } finally {
      await prisma.project.update({
        where: { id: w.projectA.id },
        data: { status: ProjectStatus.IN_PROGRESS },
      })
    }
  })
})

describe('counts agree with the lists', () => {
  it('a withdrawn bug leaves the project’s and build’s bug counts', async () => {
    const created = await tActive.post('/v1/bugs', {
      projectId: w.projectA.id,
      title: 'Filed by mistake',
      description: 'Withdrawing this one',
      stepsToReproduce: '1. oops 2. oops',
      expectedResult: 'Nothing filed',
      actualResult: 'Filed anyway',
      severity: 'LOW',
    })
    expect(created.status).toBe(201)
    await tActive.delete(`/v1/bugs/${created.body.data.id}`).expect(200)

    const list = await admin.get(`/v1/bugs?projectId=${w.projectA.id}&limit=100`)
    const project = await admin.get(`/v1/projects/${w.projectA.id}`)
    expect(project.body.data._count.bugs).toBe(list.body.meta.total)

    const listed = await admin.get(`/v1/projects?search=${w.projectA.reference}`)
    expect(listed.body.data[0]._count.bugs).toBe(list.body.meta.total)

    const build = await admin.get(`/v1/projects/${w.projectA.id}/builds/${w.projectA.buildId}`)
    const buildList = await admin.get(`/v1/bugs?buildId=${w.projectA.buildId}&limit=100`)
    expect(build.body.data._count.bugs).toBe(buildList.body.meta.total)
  })

  it('a deleted test case leaves the build’s test case count', async () => {
    const created = await admin.post('/v1/test-cases', {
      buildId: w.projectA.buildId,
      title: 'Temporary case',
      description: 'Will be deleted',
      steps: '1. Nothing',
      expectedResult: 'Nothing',
    })
    await admin.delete(`/v1/test-cases/${created.body.data.id}`).expect(204)

    const build = await admin.get(`/v1/projects/${w.projectA.id}/builds/${w.projectA.buildId}`)
    const cases = await admin.get(`/v1/test-cases?buildId=${w.projectA.buildId}`)
    expect(build.body.data._count.testCases).toBe(cases.body.meta.total)
  })
})

describe('staffing uses the rostering gate, not the working one', () => {
  it('a draft project can be staffed; a paused one cannot', async () => {
    const draft = await prisma.project.create({
      data: {
        reference: 'C4T-R7-DRAFT',
        title: 'Draft project',
        organisationId: w.orgA.id,
        createdById: w.customerA.id,
        status: ProjectStatus.DRAFT,
        builds: { create: { name: 'Original build', isDefault: true } },
      },
      select: { id: true },
    })
    const path = `/v1/projects/${draft.id}/assignments`
    const invited = await admin.post(path, { testerIds: [w.testerOther.id] })
    expect(invited.status).toBe(201)
    expect(invited.body.data.invited).toBe(1)

    await prisma.project.update({ where: { id: draft.id }, data: { status: ProjectStatus.PAUSED } })
    const refused = await admin.post(path, { testerIds: [w.testerInvited.id] })
    expect(refused.status).toBe(409)
  })
})

describe('dates stay in order on an edit', () => {
  it('a project cannot be moved to end before its stored start', async () => {
    await admin.patch(`/v1/projects/${w.projectA.id}`, { startDate: '2026-12-10' }).expect(200)
    const res = await admin.patch(`/v1/projects/${w.projectA.id}`, { endDate: '2026-12-01' })
    expect(res.status).toBe(400)
    await admin.patch(`/v1/projects/${w.projectA.id}`, { endDate: '2026-12-20' }).expect(200)
  })

  it('nor can a build, on create or edit', async () => {
    const path = `/v1/projects/${w.projectA.id}/builds`
    const bad = await admin.post(path, {
      name: 'Backwards',
      startDate: '2026-12-10',
      endDate: '2026-12-01',
    })
    expect(bad.status).toBe(400)

    const build = await admin.post(path, { name: 'Forwards', startDate: '2026-12-10' })
    expect(build.status).toBe(201)
    const res = await admin.patch(`${path}/${build.body.data.id}`, { endDate: '2026-12-01' })
    expect(res.status).toBe(400)
  })

  it('a build already stored backwards still takes an edit that moves no date', async () => {
    const path = `/v1/projects/${w.projectA.id}/builds`
    const stored = await prisma.build.create({
      data: {
        projectId: w.projectA.id,
        name: 'Stored backwards',
        startDate: new Date('2026-12-10'),
        endDate: new Date('2026-12-01'),
      },
      select: { id: true },
    })
    const ok = await admin.patch(`${path}/${stored.id}`, { status: 'ASSIGNED' })
    expect(ok.status).toBe(200)
    expect(ok.body.data.status).toBe('ASSIGNED')

    const res = await admin.patch(`${path}/${stored.id}`, { endDate: '2026-12-05' })
    expect(res.status).toBe(400)
  })
})
