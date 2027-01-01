import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  AssignmentStatus,
  ExecutionReviewStatus,
  ProjectApplicationStatus,
  ProjectStatus,
  Role,
  TestCaseResult,
  UserStatus,
} from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { attachReport, withProjectLock } from '../../src/modules/triage/triage.service.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { makeBug, makeIssue } from '../helpers/triage-fixtures.js'
import { Client } from '../helpers/client.js'

/** Round 12: tester places, cancelled projects, withdrawn bugs, separated reports and two lists. */

let w: World
let admin: Client
let custA: Client
let tActive: Client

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

describe('a tester place belongs to an open tester account', () => {
  const inviteThird = () =>
    admin.post(`/v1/projects/${w.projectA.id}/assignments`, { testerIds: [w.testerOther.id] })

  afterEach(async () => {
    await prisma.projectAssignment.deleteMany({
      where: { projectId: w.projectA.id, testerId: w.testerOther.id },
    })
    await prisma.user.update({
      where: { id: w.testerInvited.id },
      data: { role: Role.TESTER, status: UserStatus.ACTIVE, deletedAt: null },
    })
    await prisma.project.update({ where: { id: w.projectA.id }, data: { maxTesters: null } })
    await prisma.build.update({ where: { id: w.projectA.buildId }, data: { maxTesters: null } })
  })

  for (const cap of ['project', 'build'] as const) {
    it(`frees the ${cap}'s place when the account is closed or changed`, async () => {
      // Two rows, two places: the seed's active tester and the invited one.
      if (cap === 'project') {
        await prisma.project.update({ where: { id: w.projectA.id }, data: { maxTesters: 2 } })
      } else {
        await prisma.build.update({ where: { id: w.projectA.buildId }, data: { maxTesters: 2 } })
      }
      expect((await inviteThird()).status).toBe(409)

      await prisma.user.update({
        where: { id: w.testerInvited.id },
        data: { status: UserStatus.ARCHIVED, deletedAt: new Date() },
      })
      expect((await inviteThird()).status).toBeLessThan(300)
      await prisma.projectAssignment.deleteMany({
        where: { projectId: w.projectA.id, testerId: w.testerOther.id },
      })

      await prisma.user.update({
        where: { id: w.testerInvited.id },
        data: { status: UserStatus.ACTIVE, deletedAt: null, role: Role.CUSTOMER },
      })
      expect((await inviteThird()).status).toBeLessThan(300)
    })
  }

  it('keeps the place of a suspended tester, and the page counts the same people', async () => {
    const count = async () =>
      (await admin.get(`/v1/projects/${w.projectA.id}`).expect(200)).body.data.distinctTesterCount
    await prisma.user.update({
      where: { id: w.testerInvited.id },
      data: { status: UserStatus.SUSPENDED },
    })
    expect(await count()).toBe(2)
    await prisma.user.update({
      where: { id: w.testerInvited.id },
      data: { status: UserStatus.ARCHIVED, deletedAt: new Date() },
    })
    expect(await count()).toBe(1)
  })
})

describe('withdrawing a bug filed from a test case', () => {
  let caseId: string

  beforeAll(async () => {
    const testCase = await prisma.testCase.create({
      data: {
        buildId: w.projectA.buildId,
        title: 'Pay with a card',
        description: 'The card form takes a payment.',
        steps: '1. Pay with a card',
        expectedResult: 'The payment goes through',
        createdById: w.admin.id,
        assignments: { create: { testerId: w.testerActive.id } },
      },
      select: { id: true },
    })
    caseId = testCase.id
  })

  async function failAndFile(title: string): Promise<string> {
    const res = await tActive.post('/v1/bugs', {
      projectId: w.projectA.id,
      buildId: w.projectA.buildId,
      testCaseId: caseId,
      title,
      description: 'The card form never submits.',
      stepsToReproduce: '1. Pay with a card',
      expectedResult: 'The payment goes through',
      actualResult: 'Nothing happens',
      severity: 'HIGH',
    })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    return res.body.data.id as string
  }
  const results = (bugId: string) =>
    prisma.testReport.findMany({ where: { linkedBugId: bugId }, select: { result: true } })

  it('takes back the failed result waiting for review, and no other result', async () => {
    const bugId = await failAndFile('Card form is stuck')
    const other = await failAndFile('Card form is stuck again')
    await prisma.testReport.create({
      data: {
        testCaseId: caseId,
        buildId: w.projectA.buildId,
        testerId: w.testerActive.id,
        result: TestCaseResult.PASS,
        linkedBugId: bugId,
      },
    })

    await tActive.delete(`/v1/bugs/${bugId}`)
    expect((await prisma.bug.findUniqueOrThrow({ where: { id: bugId } })).deletedAt).not.toBeNull()
    expect(await results(bugId)).toEqual([{ result: TestCaseResult.PASS }])
    expect(await results(other)).toHaveLength(1)
  })

  it('keeps a result that was already reviewed', async () => {
    const bugId = await failAndFile('Card form loses the number')
    await prisma.testReport.updateMany({
      where: { linkedBugId: bugId },
      data: { reviewStatus: ExecutionReviewStatus.APPROVED },
    })
    await tActive.delete(`/v1/bugs/${bugId}`)
    expect(await results(bugId)).toHaveLength(1)
  })

  it("keeps the tester's result when staff delete the bug", async () => {
    const bugId = await failAndFile('Card form shows the wrong total')
    await admin.delete(`/v1/bugs/${bugId}`)
    expect((await prisma.bug.findUniqueOrThrow({ where: { id: bugId } })).deletedAt).not.toBeNull()
    expect(await results(bugId)).toHaveLength(1)
  })
})

describe('separating a duplicate report', () => {
  const separate = (issueId: string, bugId: string) =>
    admin.post(`/v1/triage/issues/${issueId}/decisions`, {
      action: 'SEPARATE_REPORT',
      bugId,
      note: 'Different screen',
    })

  it('stops it being a duplicate of a report in the issue it left, and tells the reporter', async () => {
    const one = await makeIssue(w)
    const dup = await makeBug(w)
    const linked = await admin.post(`/v1/triage/issues/${one.issueId}/decisions`, {
      action: 'LINK_REPORT',
      bugId: dup.id,
      markDuplicate: true,
    })
    expect(linked.status).toBe(200)

    expect((await separate(one.issueId, dup.id)).status).toBe(200)
    const bug = await prisma.bug.findUniqueOrThrow({
      where: { id: dup.id },
      include: { statusHistory: { orderBy: { createdAt: 'asc' } } },
    })
    expect(bug).toMatchObject({ status: 'NEW', duplicateOfId: null, resolvedAt: null })
    expect(bug.statusHistory.at(-1)).toMatchObject({ fromStatus: 'DUPLICATE', toStatus: 'NEW' })
    expect(
      await prisma.notification.count({
        where: { userId: w.testerActive.id, title: `${dup.reference} is now new` },
      }),
    ).toBe(1)
  })

  it('leaves a duplicate of a report elsewhere alone', async () => {
    const one = await makeIssue(w)
    const elsewhere = await makeBug(w)
    const dup = await makeBug(w, { status: 'DUPLICATE' })
    await prisma.bug.update({ where: { id: dup.id }, data: { duplicateOfId: elsewhere.id } })
    await withProjectLock(w.projectA.id, (tx) =>
      attachReport(tx, dup.id, one.issueId, { source: 'SYSTEM' }),
    )
    expect((await separate(one.issueId, dup.id)).status).toBe(200)
    expect(await prisma.bug.findUniqueOrThrow({ where: { id: dup.id } })).toMatchObject({
      status: 'DUPLICATE',
      duplicateOfId: elsewhere.id,
    })
  })
})

describe('issues sorted by severity or priority', () => {
  it('puts the worst first on descending, and issues without one last either way', async () => {
    const made = [await makeIssue(w), await makeIssue(w), await makeIssue(w)].map((i) => i.issueId)
    const [low, worst, none] = made as [string, string, string]
    await prisma.triageIssue.update({
      where: { id: low },
      data: { severity: 'LOW', priority: 'P3' },
    })
    await prisma.triageIssue.update({
      where: { id: worst },
      data: { severity: 'CRITICAL', priority: 'P0' },
    })
    const order = async (query: string) => {
      const res = await admin
        .get(`/v1/triage/issues?projectId=${w.projectA.id}&limit=100&${query}`)
        .expect(200)
      return (res.body.data as { id: string }[]).map((i) => i.id).filter((id) => made.includes(id))
    }
    for (const sort of ['severity', 'priority']) {
      expect(await order(`sort=${sort}`), sort).toEqual([worst, low, none])
      expect(await order(`sort=${sort}&order=asc`), sort).toEqual([low, worst, none])
    }
  })
})

describe('renaming a blog category', () => {
  it('keeps its web address', async () => {
    const created = await admin.post('/v1/blog/categories', { name: 'Release notes' })
    expect(created.status).toBe(201)
    const renamed = await admin.patch(`/v1/blog/categories/${created.body.data.id}`, {
      name: 'Product news',
    })
    expect(renamed.status).toBe(200)
    expect(renamed.body.data).toMatchObject({ name: 'Product news', slug: 'release-notes' })
  })
})

// Last: it cancels project A.
describe('cancelling a project', () => {
  it('closes what is still open, tells nobody new, and leaves working testers on it', async () => {
    const application = await prisma.projectApplication.create({
      data: {
        projectId: w.projectA.id,
        buildId: w.projectA.buildId,
        testerId: w.testerUnassigned.id,
      },
      select: { id: true },
    })
    const notices = () =>
      prisma.notification.count({
        where: { userId: { in: [w.testerInvited.id, w.testerUnassigned.id] } },
      })
    const before = await notices()

    await admin
      .post(`/v1/projects/${w.projectA.id}/status`, { status: ProjectStatus.CANCELLED })
      .expect(200)

    const rows = await prisma.projectAssignment.findMany({
      where: { projectId: w.projectA.id },
      select: { testerId: true, status: true, removedAt: true },
    })
    expect(rows.find((r) => r.testerId === w.testerActive.id)).toMatchObject({
      status: AssignmentStatus.ACTIVE,
      removedAt: null,
    })
    const invited = rows.find((r) => r.testerId === w.testerInvited.id)!
    expect(invited.status).toBe(AssignmentStatus.REMOVED)
    expect(invited.removedAt).not.toBeNull()
    expect(
      await prisma.projectApplication.findUniqueOrThrow({ where: { id: application.id } }),
    ).toMatchObject({
      status: ProjectApplicationStatus.WITHDRAWN,
      decisionNote: 'This project was cancelled, so the application was closed.',
      decidedById: null,
    })
    expect(await notices()).toBe(before)
  })

  it('leaves another project alone, and a customer abandoning a draft closes its invitation', async () => {
    const draft = await custA.post('/v1/projects', { title: 'Abandoned draft' })
    expect(draft.status).toBe(201)
    const projectId = draft.body.data.id as string
    const invite = await admin.post(`/v1/projects/${projectId}/assignments`, {
      testerIds: [w.testerUnassigned.id],
    })
    expect(invite.status).toBeLessThan(300)
    await custA.post(`/v1/projects/${projectId}/status`, { status: 'CANCELLED' }).expect(200)
    expect(
      await prisma.projectAssignment.findMany({ where: { projectId }, select: { status: true } }),
    ).toEqual([{ status: AssignmentStatus.REMOVED }])
    expect(
      await prisma.projectAssignment.count({
        where: { projectId: w.projectB.id, status: AssignmentStatus.ACTIVE },
      }),
    ).toBe(1)
  })
})
