import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import { AssignmentStatus, BugStatus, ProjectStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * Round 8, projects lane: the round 7 owner decisions on builds, time logs, managers, duplicates, bug
 * visibility and build pages, plus an admin roster move that skipped the invite's checks.
 */

let w: World
let admin: Client
let custA: Client
let tActive: Client

async function bugOn(
  projectId: string,
  buildId: string,
  reportedById: string,
  status = BugStatus.NEW,
) {
  const bug = await prisma.bug.create({
    data: {
      reference: `BUG-R8-${Math.random().toString(36).slice(2, 10)}`,
      projectId,
      buildId,
      reportedById,
      title: 'A defect',
      description: 'Something is wrong here',
      stepsToReproduce: '1. Open 2. Look',
      expectedResult: 'It works',
      actualResult: 'It does not',
      severity: 'LOW',
      status,
    },
    select: { id: true },
  })
  return bug.id
}

async function setProjectStatus(id: string, status: ProjectStatus, extra: object = {}) {
  await prisma.project.update({ where: { id }, data: { status, ...extra } })
}

beforeAll(async () => {
  await resetDatabase()
  w = await seedWorld()
  ;[admin, custA, tActive] = await Promise.all([
    Client.signIn(w.admin.email),
    Client.signIn(w.customerA.email),
    Client.signIn(w.testerActive.email),
  ])
}, 60_000)

afterAll(async () => {
  await prisma.$disconnect()
})

describe('a customer cannot change a live build (decision 8)', () => {
  it('refuses a build edit once the project is past SUBMITTED, and still allows a new build', async () => {
    await setProjectStatus(w.projectA.id, ProjectStatus.IN_PROGRESS)
    const edit = await custA.patch(`/v1/projects/${w.projectA.id}/builds/${w.projectA.buildId}`, {
      instructions: 'Changed under the testers',
      maxTesters: 1,
    })
    expect(edit.status).toBe(403)
    const build = await prisma.build.findUniqueOrThrow({ where: { id: w.projectA.buildId } })
    expect(build.instructions).not.toBe('Changed under the testers')

    const created = await custA.post(`/v1/projects/${w.projectA.id}/builds`, { name: 'Release 2' })
    expect(created.status).toBe(201)

    // The delivery team still edits a live build.
    const byAdmin = await admin.patch(
      `/v1/projects/${w.projectA.id}/builds/${w.projectA.buildId}`,
      {
        instructions: 'Updated by the delivery team',
      },
    )
    expect(byAdmin.status).toBe(200)
  })

  it('lets the customer edit a build while the project is a draft', async () => {
    await setProjectStatus(w.projectA.id, ProjectStatus.DRAFT)
    const edit = await custA.patch(`/v1/projects/${w.projectA.id}/builds/${w.projectA.buildId}`, {
      instructions: 'Draft wording',
    })
    expect(edit.status).toBe(200)
    await setProjectStatus(w.projectA.id, ProjectStatus.IN_PROGRESS)
  })
})

describe('time on a closed project only up to the day it closed (decision 9)', () => {
  it('takes a day before completion and refuses a day after', async () => {
    await setProjectStatus(w.projectA.id, ProjectStatus.COMPLETED, {
      completedAt: new Date('2026-12-10T12:00:00Z'),
    })
    const before = await tActive.post('/v1/timesheets', {
      buildId: w.projectA.buildId,
      workDate: '2026-12-09',
      minutes: 60,
    })
    expect(before.status).toBe(201)
    const onTheDay = await tActive.post('/v1/timesheets', {
      buildId: w.projectA.buildId,
      workDate: '2026-12-10',
      minutes: 60,
    })
    expect(onTheDay.status).toBe(201)
    const after = await tActive.post('/v1/timesheets', {
      buildId: w.projectA.buildId,
      workDate: '2026-12-11',
      minutes: 60,
    })
    expect(after.status).toBe(400)
    expect(after.body.error.message).toContain('2026-12-10')
  })

  it('uses the cancellation day for a cancelled project', async () => {
    await setProjectStatus(w.projectA.id, ProjectStatus.CANCELLED, { completedAt: null })
    await prisma.auditLog.create({
      data: {
        action: 'project.status_changed',
        entityType: 'Project',
        entityId: w.projectA.id,
        after: { status: 'CANCELLED' },
        createdAt: new Date('2026-12-05T08:00:00Z'),
      },
    })
    const after = await tActive.post('/v1/timesheets', {
      buildId: w.projectA.buildId,
      workDate: '2026-12-06',
      minutes: 30,
    })
    expect(after.status).toBe(400)
    const before = await tActive.post('/v1/timesheets', {
      buildId: w.projectA.buildId,
      workDate: '2026-12-04',
      minutes: 30,
    })
    expect(before.status).toBe(201)
    await setProjectStatus(w.projectA.id, ProjectStatus.IN_PROGRESS)
  })
})

describe('the manager list hides archived projects (decision 10)', () => {
  it('leaves an archived project out of the list and the count', async () => {
    await prisma.managerAssignment.createMany({
      data: [
        { managerId: w.admin.id, projectId: w.projectA.id },
        { managerId: w.admin.id, projectId: w.projectB.id },
      ],
    })
    await prisma.project.update({ where: { id: w.projectB.id }, data: { deletedAt: new Date() } })

    const list = await admin.get(`/v1/managers/${w.admin.id}/projects`)
    expect(list.status).toBe(200)
    expect(list.body.data.map((r: { project: { id: string } }) => r.project.id)).toEqual([
      w.projectA.id,
    ])

    const managers = await admin.get('/v1/managers')
    const me = managers.body.data.find((m: { id: string }) => m.id === w.admin.id)
    expect(me._count.projectsManaged).toBe(1)

    await prisma.project.update({ where: { id: w.projectB.id }, data: { deletedAt: null } })
    await prisma.managerAssignment.deleteMany({ where: { managerId: w.admin.id } })
  })
})

describe('moving a bug out of DUPLICATE clears the link (decision 11)', () => {
  it('clears duplicateOfId on a single move', async () => {
    const original = await bugOn(w.projectA.id, w.projectA.buildId, w.testerActive.id)
    const dup = await bugOn(w.projectA.id, w.projectA.buildId, w.testerActive.id)
    const marked = await admin.post(`/v1/bugs/${dup}/status`, {
      status: 'DUPLICATE',
      duplicateOfId: original,
    })
    expect(marked.status).toBe(200)
    const back = await admin.post(`/v1/bugs/${dup}/status`, { status: 'CONFIRMED' })
    expect(back.status).toBe(200)
    expect((await prisma.bug.findUniqueOrThrow({ where: { id: dup } })).duplicateOfId).toBeNull()
  })

  it('clears duplicateOfId on a bulk move', async () => {
    const original = await bugOn(w.projectA.id, w.projectA.buildId, w.testerActive.id)
    const dup = await bugOn(w.projectA.id, w.projectA.buildId, w.testerActive.id)
    await prisma.bug.update({
      where: { id: dup },
      data: { status: BugStatus.DUPLICATE, duplicateOfId: original },
    })
    const res = await admin.post('/v1/bugs/bulk-status', { ids: [dup], status: 'CONFIRMED' })
    expect(res.status).toBe(200)
    expect(res.body.data.updated).toEqual([dup])
    expect((await prisma.bug.findUniqueOrThrow({ where: { id: dup } })).duplicateOfId).toBeNull()
  })
})

describe("a build's own bug visibility setting is honoured (decision 17)", () => {
  /** A second active tester on project A's build, and a bug of theirs testerActive may or may not see. */
  let otherBug: string
  beforeAll(async () => {
    await prisma.projectAssignment.create({
      data: {
        projectId: w.projectA.id,
        buildId: w.projectA.buildId,
        testerId: w.testerUnassigned.id,
        status: AssignmentStatus.ACTIVE,
      },
    })
    otherBug = await bugOn(w.projectA.id, w.projectA.buildId, w.testerUnassigned.id)
  })

  async function sees(): Promise<{ open: number; listed: boolean }> {
    const open = await tActive.get(`/v1/bugs/${otherBug}`)
    const list = await tActive.get(`/v1/bugs?projectId=${w.projectA.id}&limit=100`)
    return {
      open: open.status,
      listed: list.body.data.some((b: { id: string }) => b.id === otherBug),
    }
  }

  async function settings(project: boolean, build: boolean | null) {
    await prisma.project.update({
      where: { id: w.projectA.id },
      data: { testersCanSeeOtherBugs: project },
    })
    await prisma.build.update({
      where: { id: w.projectA.buildId },
      data: { testersCanSeeOtherBugs: build },
    })
  }

  it('build "yes" opens other testers\' bugs although the project says no', async () => {
    await settings(false, true)
    expect(await sees()).toEqual({ open: 200, listed: true })
  })

  it('build "no" hides them although the project says yes', async () => {
    await settings(true, false)
    expect(await sees()).toEqual({ open: 404, listed: false })
  })

  it('a build with no setting follows the project', async () => {
    await settings(true, null)
    expect(await sees()).toEqual({ open: 200, listed: true })
    await settings(false, null)
    expect(await sees()).toEqual({ open: 404, listed: false })
  })

  it("the project read carries each build's own setting for the tester tab", async () => {
    await settings(false, true)
    const res = await tActive.get(`/v1/projects/${w.projectA.id}`)
    expect(res.status).toBe(200)
    const build = res.body.data.builds.find((b: { id: string }) => b.id === w.projectA.buildId)
    expect(build.testersCanSeeOtherBugs).toBe(true)
    await settings(false, null)
  })
})

describe('a tester reads build pages only for builds they are on (decision 26)', () => {
  let buildTwo: string
  beforeAll(async () => {
    const build = await prisma.build.create({
      data: { projectId: w.projectA.id, name: 'Not yours' },
      select: { id: true },
    })
    buildTwo = build.id
  })

  it("refuses another build's summary, reviews and scenarios", async () => {
    for (const path of ['summary', 'test-reviews', 'test-scenarios']) {
      const res = await tActive.get(`/v1/builds/${buildTwo}/${path}`)
      expect(res.status, path).toBe(404)
    }
  })

  it('still serves their own build, and every build to the customer', async () => {
    for (const path of ['summary', 'test-reviews', 'test-scenarios']) {
      expect((await tActive.get(`/v1/builds/${w.projectA.buildId}/${path}`)).status, path).toBe(200)
      expect((await custA.get(`/v1/builds/${buildTwo}/${path}`)).status, path).toBe(200)
    }
  })
})

describe('putting a removed tester back takes the invite checks', () => {
  async function removedRow() {
    await prisma.projectAssignment.upsert({
      where: {
        projectId_buildId_testerId: {
          projectId: w.projectB.id,
          buildId: w.projectB.buildId,
          testerId: w.testerActive.id,
        },
      },
      create: {
        projectId: w.projectB.id,
        buildId: w.projectB.buildId,
        testerId: w.testerActive.id,
        status: AssignmentStatus.REMOVED,
      },
      update: { status: AssignmentStatus.REMOVED },
    })
  }

  it('refuses to seat them past the project cap', async () => {
    await removedRow()
    // testerOther holds the only seat on project B.
    await prisma.project.update({ where: { id: w.projectB.id }, data: { maxTesters: 1 } })
    const res = await admin.patch(
      `/v1/projects/${w.projectB.id}/assignments/${w.testerActive.id}`,
      {
        buildId: w.projectB.buildId,
        status: 'ACTIVE',
      },
    )
    expect(res.status).toBe(409)
    const row = await prisma.projectAssignment.findFirstOrThrow({
      where: { projectId: w.projectB.id, testerId: w.testerActive.id },
    })
    expect(row.status).toBe(AssignmentStatus.REMOVED)
  })

  it('refuses on a cancelled project', async () => {
    await removedRow()
    await prisma.project.update({
      where: { id: w.projectB.id },
      data: { maxTesters: null, status: ProjectStatus.CANCELLED },
    })
    const res = await admin.patch(
      `/v1/projects/${w.projectB.id}/assignments/${w.testerActive.id}`,
      {
        buildId: w.projectB.buildId,
        status: 'ACTIVE',
      },
    )
    expect(res.status).toBe(409)
  })

  it('still lets an admin bring them back on an open project with room, and remove a tester anywhere', async () => {
    await removedRow()
    await prisma.project.update({
      where: { id: w.projectB.id },
      data: { status: ProjectStatus.IN_PROGRESS },
    })
    const back = await admin.patch(
      `/v1/projects/${w.projectB.id}/assignments/${w.testerActive.id}`,
      {
        buildId: w.projectB.buildId,
        status: 'ACTIVE',
      },
    )
    expect(back.status).toBe(200)

    await prisma.project.update({
      where: { id: w.projectB.id },
      data: { status: ProjectStatus.CANCELLED },
    })
    const off = await admin.patch(`/v1/projects/${w.projectB.id}/assignments/${w.testerOther.id}`, {
      buildId: w.projectB.buildId,
      status: 'REMOVED',
    })
    expect(off.status).toBe(200)
  })
})

describe('accepting an application from a tester who was meanwhile invited', () => {
  it('answers the invitation for them and tells them', async () => {
    await prisma.build.update({
      where: { id: w.projectA.buildId },
      data: { acceptsApplications: true },
    })
    const tOther = await Client.signIn(w.testerOther.email)
    const applied = await tOther.post('/v1/applications', { buildId: w.projectA.buildId })
    expect(applied.status).toBe(201)

    // While the application waits, someone invites the same tester from the invite panel.
    const invited = await admin.post(`/v1/projects/${w.projectA.id}/assignments`, {
      testerIds: [w.testerOther.id],
      buildId: w.projectA.buildId,
    })
    expect(invited.status).toBe(201)

    const decided = await admin.post(`/v1/applications/${applied.body.data.id}/decision`, {
      decision: 'ACCEPTED',
    })
    expect(decided.status, JSON.stringify(decided.body)).toBe(200)
    const row = await prisma.projectAssignment.findFirstOrThrow({
      where: { buildId: w.projectA.buildId, testerId: w.testerOther.id },
    })
    expect(row.status).toBe(AssignmentStatus.ACCEPTED)
    const notice = await prisma.notification.findFirst({
      where: { userId: w.testerOther.id, title: { contains: 'application' } },
    })
    expect(notice?.title).toContain('was accepted')
  })
})
