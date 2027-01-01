import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import { AssignmentStatus, BugSeverity, BugStatus, ProjectStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * Round 10, bugs lane: comment counts, duplicates named by reference, other testers' reports on
 * an archived project, triage "link as duplicate" on a bug already a duplicate, the severity
 * sort, and a bulk severity the bugs already had.
 */

let w: World
let admin: Client
let custA: Client
let tActive: Client

async function bugOn(
  o: {
    projectId?: string
    buildId?: string
    reportedById?: string
    status?: BugStatus
    severity?: BugSeverity
    duplicateOfId?: string
    title?: string
  } = {},
) {
  return prisma.bug.create({
    data: {
      reference: `BUG-2026-R10${Math.random().toString().slice(2, 9)}`,
      projectId: o.projectId ?? w.projectA.id,
      buildId: o.buildId ?? w.projectA.buildId,
      reportedById: o.reportedById ?? w.testerActive.id,
      title: o.title ?? 'A defect',
      description: 'Something is wrong here',
      stepsToReproduce: '1. Open 2. Look',
      severity: o.severity ?? BugSeverity.LOW,
      status: o.status ?? BugStatus.NEW,
      duplicateOfId: o.duplicateOfId ?? null,
    },
    select: { id: true, reference: true },
  })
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

describe('comment counts', () => {
  it('count internal notes only for staff', async () => {
    const bug = await bugOn({ title: 'Counted comments' })
    await prisma.bugComment.createMany({
      data: [
        { bugId: bug.id, authorId: w.admin.id, body: 'Public', isInternal: false },
        { bugId: bug.id, authorId: w.admin.id, body: 'Staff only', isInternal: true },
        { bugId: bug.id, authorId: w.admin.id, body: 'Staff only too', isInternal: true },
      ],
    })
    const count = async (c: Client) => {
      const list = await c.get(`/v1/bugs?projectId=${w.projectA.id}&search=Counted`).expect(200)
      const one = await c.get(`/v1/bugs/${bug.id}`).expect(200)
      return [list.body.data[0]._count.comments, one.body.data._count.comments]
    }
    expect(await count(custA)).toEqual([1, 1])
    expect(await count(tActive)).toEqual([1, 1])
    expect(await count(admin)).toEqual([3, 3])
  })
})

describe('the original of a duplicate, named by its reference', () => {
  it('the customer and the platform can type the reference the page shows', async () => {
    const original = await bugOn()
    const dup = await bugOn()
    await custA
      .post(`/v1/bugs/${dup.id}/status`, {
        status: 'DUPLICATE',
        duplicateOfId: original.reference.toLowerCase(),
      })
      .expect(200)
    const row = await prisma.bug.findUniqueOrThrow({ where: { id: dup.id } })
    expect(row).toMatchObject({ status: BugStatus.DUPLICATE, duplicateOfId: original.id })
  })

  it("a reference on another project, or the bug's own, is refused", async () => {
    const elsewhere = await bugOn({
      projectId: w.projectB.id,
      buildId: w.projectB.buildId,
      reportedById: w.testerOther.id,
    })
    const dup = await bugOn()
    await admin
      .post(`/v1/bugs/${dup.id}/status`, {
        status: 'DUPLICATE',
        duplicateOfId: elsewhere.reference,
      })
      .expect(400)
    await admin
      .post(`/v1/bugs/${dup.id}/status`, { status: 'DUPLICATE', duplicateOfId: dup.reference })
      .expect(400)
    expect((await prisma.bug.findUniqueOrThrow({ where: { id: dup.id } })).status).toBe(
      BugStatus.NEW,
    )
  })
})

describe("other testers' reports on an archived project", () => {
  it('leave the list and no longer open; the tester keeps their own', async () => {
    const project = await prisma.project.create({
      data: {
        reference: 'C4T-TEST-R10A',
        organisationId: w.orgA.id,
        createdById: w.customerA.id,
        title: 'Shared bugs',
        status: ProjectStatus.IN_PROGRESS,
        testersCanSeeOtherBugs: true,
        builds: { create: { name: 'Only build', isDefault: true } },
      },
      select: { id: true, builds: { select: { id: true } } },
    })
    const buildId = project.builds[0]!.id
    await prisma.projectAssignment.createMany({
      data: [w.testerActive.id, w.testerOther.id].map((testerId) => ({
        projectId: project.id,
        buildId,
        testerId,
        status: AssignmentStatus.ACTIVE,
      })),
    })
    const theirs = await bugOn({ projectId: project.id, buildId, reportedById: w.testerOther.id })
    const mine = await bugOn({ projectId: project.id, buildId })

    const listed = async () =>
      (await tActive.get(`/v1/bugs?projectId=${project.id}`).expect(200)).body.data
        .map((b: { id: string }) => b.id)
        .sort()
    expect(await listed()).toEqual([theirs.id, mine.id].sort())
    await tActive.get(`/v1/bugs/${theirs.id}`).expect(200)

    await prisma.project.update({ where: { id: project.id }, data: { deletedAt: new Date() } })
    expect(await listed()).toEqual([mine.id])
    await tActive.get(`/v1/bugs/${theirs.id}`).expect(404)
    await tActive.get(`/v1/bugs/${mine.id}`).expect(200)
  })
})

describe('triage: link as duplicate, on a report that already is one', () => {
  it('points it at the new issue’s report', async () => {
    const oldOriginal = await bugOn()
    const newOriginal = await bugOn()
    const report = await bugOn({ status: BugStatus.DUPLICATE, duplicateOfId: oldOriginal.id })
    const issueFor = async (bugIds: string[]) => {
      const issue = await prisma.triageIssue.create({
        data: {
          reference: `TRI-R10-${Math.random().toString(36).slice(2)}`,
          projectId: w.projectA.id,
          title: 'Shared cause',
          firstReportedAt: new Date(),
          lastReportedAt: new Date(),
        },
      })
      await prisma.triageIssueReport.createMany({
        data: bugIds.map((bugId) => ({
          issueId: issue.id,
          bugId,
          projectId: w.projectA.id,
          source: 'HUMAN' as const,
        })),
      })
      return issue.id
    }
    await issueFor([oldOriginal.id, report.id])
    const target = await issueFor([newOriginal.id])

    await admin
      .post(`/v1/triage/issues/${target}/decisions`, {
        action: 'LINK_REPORT',
        bugId: report.id,
        markDuplicate: true,
      })
      .expect(200)
    const row = await prisma.bug.findUniqueOrThrow({ where: { id: report.id } })
    expect(row).toMatchObject({ status: BugStatus.DUPLICATE, duplicateOfId: newOriginal.id })
  })
})

describe('the severity sort', () => {
  it('descending lists the most severe first', async () => {
    const title = 'Sorted by severity'
    for (const severity of [BugSeverity.LOW, BugSeverity.CRITICAL, BugSeverity.MEDIUM]) {
      await bugOn({ severity, title })
    }
    const order = async (o: string) =>
      (
        await admin
          .get(
            `/v1/bugs?projectId=${w.projectA.id}&search=${encodeURIComponent(title)}&sort=severity&order=${o}`,
          )
          .expect(200)
      ).body.data.map((b: { severity: string }) => b.severity)
    expect(await order('desc')).toEqual(['CRITICAL', 'MEDIUM', 'LOW'])
    expect(await order('asc')).toEqual(['LOW', 'MEDIUM', 'CRITICAL'])
  })
})

describe('a bulk severity change', () => {
  it('skips the bugs that already have it', async () => {
    const already = await bugOn({ severity: BugSeverity.HIGH })
    const low = await bugOn({ severity: BugSeverity.LOW })
    const res = await admin
      .post('/v1/bugs/bulk-status', { ids: [already.id, low.id], severity: 'HIGH' })
      .expect(200)
    expect(res.body.data.updated).toEqual([low.id])
    expect(res.body.data.skipped).toEqual([{ id: already.id, reason: 'Already HIGH' }])
    expect((await prisma.bug.findUniqueOrThrow({ where: { id: low.id } })).severity).toBe('HIGH')
  })

  it('still changes severity on a bug whose status is already the one sent', async () => {
    const bug = await bugOn({ severity: BugSeverity.LOW, status: BugStatus.CONFIRMED })
    const res = await admin
      .post('/v1/bugs/bulk-status', { ids: [bug.id], status: 'CONFIRMED', severity: 'HIGH' })
      .expect(200)
    expect(res.body.data.updated).toEqual([bug.id])
  })
})
