import { beforeAll, describe, expect, it, vi } from 'vitest'

const sent = vi.hoisted(() => [] as { to: string; subject: string }[])
vi.mock('../../src/lib/mailer.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sendMail: vi.fn((message: { to: string; subject: string }) => {
    sent.push({ to: message.to, subject: message.subject })
    return Promise.resolve()
  }),
}))

import { AssignmentStatus, BugSeverity, BugStatus, ProjectStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * Round 8 and 9 owner decisions (lane pd4): builds on live projects, who on
 * the delivery side hears about what, the bug-report email throttle, and
 * what a customer's bug list and the admin dashboard count.
 */

let w: World
let admin: Client
let custA: Client
let tActive: Client
let tNone: Client

beforeAll(async () => {
  await resetDatabase()
  w = await seedWorld()
  const sign = (u: { email: string }) => Client.signIn(u.email)
  ;[admin, custA, tActive, tNone] = await Promise.all([
    sign(w.admin),
    sign(w.customerA),
    sign(w.testerActive),
    sign(w.testerUnassigned),
  ])
})

let seq = 0
/** A fresh project of org A with one default build, so tests do not share notices. */
async function project(status: ProjectStatus, extraBuild = false) {
  seq += 1
  const created = await prisma.project.create({
    data: {
      reference: `PRJ-PD4-${seq}`,
      title: `Decision project ${seq}`,
      organisationId: w.orgA.id,
      createdById: w.customerA.id,
      status,
      builds: {
        create: [
          { name: 'First build', isDefault: true },
          ...(extraBuild ? [{ name: 'Second build', isDefault: false }] : []),
        ],
      },
    },
    select: { id: true, title: true, builds: { select: { id: true, isDefault: true } } },
  })
  const buildId = created.builds.find((b) => b.isDefault)!.id
  const otherBuildId = created.builds.find((b) => !b.isDefault)?.id
  return { id: created.id, title: created.title, buildId, otherBuildId }
}

const notices = (userId: string, where: Record<string, unknown> = {}) =>
  prisma.notification.findMany({ where: { userId, ...where } })

/** Email is detached from the request: wait until `done` holds, or fail after 10 s. */
async function waitUntil(done: () => boolean) {
  for (let waited = 0; !done(); waited += 25) {
    if (waited > 10_000) throw new Error('the expected email never went out')
    await new Promise((r) => setTimeout(r, 25))
  }
}

const bugReport = (projectId: string, title: string) => ({
  projectId,
  title,
  description: 'The page shows an error instead of the list',
  stepsToReproduce: '1. Open the page 2. Look',
  expectedResult: 'The list appears',
  actualResult: 'An error appears',
  severity: 'MEDIUM',
})

describe('r8-13: archiving a build', () => {
  it('a customer cannot archive a build once the project is live, as with editing one', async () => {
    const live = await project(ProjectStatus.IN_PROGRESS, true)
    const res = await custA.delete(`/v1/projects/${live.id}/builds/${live.otherBuildId}`)
    expect(res.status).toBe(403)
    const build = await prisma.build.findUniqueOrThrow({ where: { id: live.otherBuildId! } })
    expect(build.deletedAt).toBeNull()

    // The delivery team still can.
    await admin.delete(`/v1/projects/${live.id}/builds/${live.otherBuildId}`).expect(204)
  })

  it('a customer can still archive a build on a draft', async () => {
    const draft = await project(ProjectStatus.DRAFT, true)
    await custA.delete(`/v1/projects/${draft.id}/builds/${draft.otherBuildId}`).expect(204)
  })
})

describe('r8-21: a customer submits a project', () => {
  it('with no manager, admins who may approve it are told', async () => {
    const draft = await project(ProjectStatus.DRAFT)
    await custA.post(`/v1/projects/${draft.id}/status`, { status: 'SUBMITTED' }).expect(200)
    const told = await notices(w.admin.id, { link: `/app/projects/${draft.id}` })
    expect(told).toHaveLength(1)
    expect(told[0]!.type).toBe('PROJECT_STATUS_CHANGED')
    // A sub-admin held to their assigned projects cannot open it.
    expect(await notices(w.subAdminFull.id, { link: `/app/projects/${draft.id}` })).toHaveLength(0)
    expect(await notices(w.subAdminLimited.id, { link: `/app/projects/${draft.id}` })).toHaveLength(
      0,
    )
  })

  it('with a manager, the manager is told and the admins are not', async () => {
    const draft = await project(ProjectStatus.DRAFT)
    await prisma.managerAssignment.create({
      data: { projectId: draft.id, managerId: w.subAdminFull.id },
    })
    await custA.post(`/v1/projects/${draft.id}/status`, { status: 'SUBMITTED' }).expect(200)
    expect(await notices(w.subAdminFull.id, { link: `/app/projects/${draft.id}` })).toHaveLength(1)
    expect(await notices(w.admin.id, { link: `/app/projects/${draft.id}` })).toHaveLength(0)
  })
})

describe('r8-22: an application to a build with no manager', () => {
  it('reaches the admins', async () => {
    const live = await project(ProjectStatus.IN_PROGRESS)
    await prisma.build.update({ where: { id: live.buildId }, data: { acceptsApplications: true } })
    await tNone.post('/v1/applications', { buildId: live.buildId }).expect(201)
    const told = await notices(w.admin.id, {
      title: { startsWith: `A tester applied to "${live.title}"` },
    })
    expect(told).toHaveLength(1)
  })
})

describe('r8-23: the bug-report email throttle', () => {
  it('sends one email per project while the earlier notice is unread', async () => {
    const one = await project(ProjectStatus.IN_PROGRESS)
    const two = await project(ProjectStatus.IN_PROGRESS)
    await prisma.projectAssignment.createMany({
      data: [one, two].map((p) => ({
        projectId: p.id,
        buildId: p.buildId,
        testerId: w.testerActive.id,
        status: AssignmentStatus.ACTIVE,
        respondedAt: new Date(),
      })),
    })
    sent.length = 0
    const mailsAbout = (title: string) =>
      sent.filter((m) => m.to === w.customerA.email && m.subject.includes(`"${title}"`)).length

    await tActive.post('/v1/bugs', bugReport(one.id, 'First broken page')).expect(201)
    await waitUntil(() => mailsAbout(one.title) === 1)
    await tActive.post('/v1/bugs', bugReport(one.id, 'Second broken page')).expect(201)
    // Another project is its own conversation. Its mail is sent after the
    // second one's would have been, so once it is here the second had its turn.
    await tActive.post('/v1/bugs', bugReport(two.id, 'Third broken page')).expect(201)
    await waitUntil(() => mailsAbout(two.title) === 1)
    expect(mailsAbout(one.title)).toBe(1)
    // Both notices are still in the app.
    expect(
      await notices(w.customerA.id, { type: 'BUG_REPORTED', title: { contains: one.title } }),
    ).toHaveLength(2)
  })
})

describe('r8-24: a bug comment', () => {
  it("notifies the project's managers too", async () => {
    const live = await project(ProjectStatus.IN_PROGRESS)
    await prisma.managerAssignment.create({
      data: { projectId: live.id, managerId: w.subAdminFull.id },
    })
    const bug = await prisma.bug.create({
      data: {
        reference: `BUG-PD4-${seq}`,
        projectId: live.id,
        buildId: live.buildId,
        reportedById: w.testerActive.id,
        title: 'Menu does not open',
        description: 'Nothing happens on tap',
        stepsToReproduce: '1. Tap the menu',
        severity: BugSeverity.LOW,
        status: BugStatus.NEW,
      },
      select: { id: true },
    })
    await custA
      .post(`/v1/bugs/${bug.id}/comments`, { body: 'Is this on every phone?', isInternal: false })
      .expect(201)
    const told = await notices(w.subAdminFull.id, {
      type: 'MESSAGE_RECEIVED',
      link: `/app/bugs/${bug.id}`,
    })
    expect(told).toHaveLength(1)
  })
})

describe('r8-25: the admin "open critical" count', () => {
  it('includes a critical bug being fixed, as the customer view does', async () => {
    const before = (await admin.get('/v1/stats/admin').expect(200)).body.data.bugs
      .openCritical as number
    await prisma.bug.create({
      data: {
        reference: 'BUG-PD4-CRIT',
        projectId: w.projectA.id,
        buildId: w.projectA.buildId,
        reportedById: w.testerActive.id,
        title: 'Payments fail for everyone',
        description: 'No payment completes',
        stepsToReproduce: '1. Pay',
        severity: BugSeverity.CRITICAL,
        status: BugStatus.IN_PROGRESS,
      },
    })
    const after = (await admin.get('/v1/stats/admin').expect(200)).body.data.bugs.openCritical
    expect(after).toBe(before + 1)
  })
})

describe('r9-9: test reports', () => {
  let testCaseId: string

  beforeAll(async () => {
    await prisma.managerAssignment.create({
      data: { projectId: w.projectA.id, managerId: w.subAdminFull.id },
    })
    const created = await admin.post('/v1/test-cases', {
      buildId: w.projectA.buildId,
      title: 'Sign in with a saved password',
      description: 'The browser fills the password',
      steps: '1. Open sign in 2. Accept the saved password',
      expectedResult: 'The account opens',
    })
    expect(created.status).toBe(201)
    testCaseId = created.body.data.id
    await admin
      .post(`/v1/test-cases/${testCaseId}/assignments`, { testerIds: [w.testerActive.id] })
      .expect(201)
  })

  const toCustomer = (word: string) =>
    notices(w.customerA.id, { title: { startsWith: `A test report (fail) was ${word}` } })

  it('a filed report tells the managers, not the customer', async () => {
    await tActive.post(`/v1/test-cases/${testCaseId}/reports`, { result: 'FAIL' }).expect(201)
    expect(await toCustomer('filed')).toHaveLength(0)
    expect(
      await notices(w.subAdminFull.id, { title: { startsWith: 'A test report (fail) was filed' } }),
    ).toHaveLength(1)
  })

  it('the customer hears once a reviewer approves it, with a link to the build', async () => {
    const report = await prisma.testReport.findFirstOrThrow({
      where: { testCaseId, reviewStatus: 'PENDING' },
      select: { id: true },
    })
    await admin.post(`/v1/test-reports/${report.id}/review`, { decision: 'APPROVED' }).expect(200)
    const [notice, ...more] = await toCustomer('approved')
    expect(more).toHaveLength(0)
    expect(notice?.link).toBe(
      `/app/projects/${w.projectA.id}?section=testing&buildId=${w.projectA.buildId}`,
    )
  })

  it('a rejected report never reaches the customer', async () => {
    await tActive.post(`/v1/test-cases/${testCaseId}/reports`, { result: 'FAIL' }).expect(201)
    const report = await prisma.testReport.findFirstOrThrow({
      where: { testCaseId, reviewStatus: 'PENDING' },
      select: { id: true },
    })
    await admin
      .post(`/v1/test-reports/${report.id}/review`, { decision: 'REJECTED', note: 'Wrong steps' })
      .expect(200)
    expect(await toCustomer('approved')).toHaveLength(1)
    expect(
      await notices(w.customerA.id, { title: { contains: 'rejected' }, type: 'BUG_REPORTED' }),
    ).toHaveLength(0)
  })
})

describe("r9-10: a customer's bug list", () => {
  it('leaves out bugs on an archived project, as the dashboard counts do', async () => {
    const gone = await project(ProjectStatus.IN_PROGRESS)
    const bug = await prisma.bug.create({
      data: {
        reference: 'BUG-PD4-ARCH',
        projectId: gone.id,
        buildId: gone.buildId,
        reportedById: w.testerActive.id,
        title: 'Old bug on an archived project',
        description: 'Still open when the project was archived',
        stepsToReproduce: '1. Open',
        severity: BugSeverity.HIGH,
        status: BugStatus.NEW,
      },
      select: { id: true },
    })
    const listed = async () =>
      ((await custA.get('/v1/bugs?limit=100').expect(200)).body.data as { id: string }[]).map(
        (b) => b.id,
      )
    expect(await listed()).toContain(bug.id)

    await prisma.project.update({ where: { id: gone.id }, data: { deletedAt: new Date() } })
    expect(await listed()).not.toContain(bug.id)
    // Nor does it open by its address, as the project no longer does.
    await custA.get(`/v1/bugs/${bug.id}`).expect(404)
    // The platform side still finds it.
    const all = (await admin.get('/v1/bugs?limit=100').expect(200)).body.data as { id: string }[]
    expect(all.map((b) => b.id)).toContain(bug.id)
  })
})

describe('r9-11: a tester removed from the project', () => {
  it('still verifies their own fixed bug (owner decision: verification belongs to the finder)', async () => {
    const live = await project(ProjectStatus.IN_PROGRESS)
    await prisma.projectAssignment.create({
      data: {
        projectId: live.id,
        buildId: live.buildId,
        testerId: w.testerActive.id,
        status: AssignmentStatus.REMOVED,
      },
    })
    const bug = await prisma.bug.create({
      data: {
        reference: 'BUG-PD4-RM',
        projectId: live.id,
        buildId: live.buildId,
        reportedById: w.testerActive.id,
        title: 'Fixed before the tester left',
        description: 'Needs the finder to verify',
        stepsToReproduce: '1. Open',
        severity: BugSeverity.LOW,
        status: BugStatus.FIXED,
      },
      select: { id: true },
    })
    await tActive.post(`/v1/bugs/${bug.id}/status`, { status: 'VERIFIED' }).expect(200)
  })
})
