import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import {
  AssignmentStatus,
  BugSeverity,
  BugStatus,
  BugTrackerProvider,
  ExternalIssueStatus,
  FileScope,
  PaymentAccountCountry,
  PaymentMethod,
  RatingSubjectType,
  Role,
  TestCaseResult,
  ThreadType,
  TransactionType,
  UserStatus,
} from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import { PERMISSIONS } from '../../src/config/permissions.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * Round 7, access lane: each block is one hole that contradicted the existing
 * permission design, asserted from both sides (shut for the wrong caller,
 * still open for the right one).
 */

let world: World
let admin: Client
let customerA: Client
let testerActive: Client
let testerInvited: Client
let subAdminLimited: Client

async function makeSubAdmin(email: string, codes: string[]) {
  const user = await prisma.user.create({
    data: {
      email,
      passwordHash: await hashPassword(PASSWORD),
      role: Role.SUB_ADMIN,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName: 'Sub',
      lastName: 'Round7',
    },
    select: { id: true },
  })
  const permissions = await prisma.permission.findMany({
    where: { code: { in: codes } },
    select: { id: true },
  })
  await prisma.userPermission.createMany({
    data: permissions.map((p) => ({ userId: user.id, permissionId: p.id })),
  })
  return user
}

async function makeTester(email: string) {
  const user = await prisma.user.create({
    data: {
      email,
      passwordHash: await hashPassword(PASSWORD),
      role: Role.TESTER,
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      firstName: 'Tester',
      lastName: 'Round7',
    },
    select: { id: true },
  })
  await prisma.testerProfile.create({
    data: { userId: user.id, status: 'ACTIVE', verifiedAt: new Date(), ndaAcceptedAt: new Date() },
  })
  return user
}

let bugSeq = 0
async function makeBug(reportedById: string, projectId: string, buildId: string) {
  bugSeq += 1
  return prisma.bug.create({
    data: {
      reference: `BUG-R7-${String(bugSeq).padStart(4, '0')}`,
      projectId,
      buildId,
      reportedById,
      title: `Round 7 bug ${bugSeq}`,
      description: 'd',
      stepsToReproduce: 's',
      severity: BugSeverity.LOW,
      status: BugStatus.NEW,
    },
    select: { id: true },
  })
}

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  admin = await Client.signIn(world.admin.email)
  customerA = await Client.signIn(world.customerA.email)
  testerActive = await Client.signIn(world.testerActive.email)
  testerInvited = await Client.signIn(world.testerInvited.email)
  subAdminLimited = await Client.signIn(world.subAdminLimited.email)
})

afterAll(async () => {
  await prisma.$disconnect()
})

// ─── Conversations ──────────────────────────────────────────────────────────

describe('conversations follow thread.post and the assigned-projects scope', () => {
  let threadA: string
  let threadB: string
  let scopedThread: string
  let scoped: Client
  let scopedId: string

  beforeAll(async () => {
    const make = (projectId: string, userIds: string[]) =>
      prisma.thread.create({
        data: {
          type: ThreadType.PROJECT,
          projectId,
          createdById: world.admin.id,
          participants: { create: userIds.map((userId) => ({ userId })) },
          messages: { create: { senderId: world.admin.id, body: 'hello' } },
        },
        select: { id: true },
      })
    threadA = (await make(world.projectA.id, [world.admin.id, world.customerA.id])).id
    threadB = (await make(world.projectB.id, [world.admin.id, world.customerB.id])).id

    const user = await makeSubAdmin('sub-scoped-comms@test.local', [
      PERMISSIONS.COMMUNICATION_READ,
      PERMISSIONS.COMMUNICATION_WRITE,
      PERMISSIONS.PROJECT_SCOPE_TO_ASSIGNED,
    ])
    scopedId = user.id
    await prisma.managerAssignment.create({
      data: { managerId: user.id, projectId: world.projectA.id },
    })
    // A direct conversation this sub-admin takes part in, on no project.
    scopedThread = (
      await prisma.thread.create({
        data: {
          type: ThreadType.DIRECT,
          createdById: world.testerActive.id,
          participants: { create: [{ userId: world.testerActive.id }, { userId: user.id }] },
          messages: { create: { senderId: world.testerActive.id, body: 'question' } },
        },
        select: { id: true },
      })
    ).id
    scoped = await Client.signIn('sub-scoped-comms@test.local')
  })

  it('a sub-admin without communication.write cannot post into a thread they are not in', async () => {
    const res = await subAdminLimited.post(`/v1/communication/threads/${threadA}/messages`, {
      body: 'not allowed',
    })
    expect(res.status).toBe(403)
    expect(await prisma.message.count({ where: { threadId: threadA, body: 'not allowed' } })).toBe(
      0,
    )
  })

  it('a participant without communication.write can still reply', async () => {
    await prisma.threadParticipant.create({
      data: { threadId: threadB, userId: world.subAdminLimited.id },
    })
    const res = await subAdminLimited.post(`/v1/communication/threads/${threadB}/messages`, {
      body: 'reply as participant',
    })
    expect(res.status).toBe(201)
  })

  it('a scoped sub-admin cannot close a thread on a project they do not manage', async () => {
    expect((await scoped.post(`/v1/communication/threads/${threadB}/close`)).status).toBe(404)
    const row = await prisma.thread.findUniqueOrThrow({ where: { id: threadB } })
    expect(row.isClosed).toBe(false)
  })

  it('and can close one on a project they manage', async () => {
    expect((await scoped.post(`/v1/communication/threads/${threadA}/close`)).status).toBe(200)
  })

  it('a scoped sub-admin still sees the conversations they take part in', async () => {
    const list = await scoped.get('/v1/communication/threads')
    const ids = list.body.data.map((t: { id: string }) => t.id)
    expect(ids).toContain(scopedThread)
    expect(ids).not.toContain(threadB)
    expect((await scoped.get(`/v1/communication/threads/${scopedThread}`)).status).toBe(200)
    expect(scopedId).toBeTruthy()
  })

  it('a scoped sub-admin cannot download an attachment from a thread outside their projects', async () => {
    const file = await prisma.fileObject.create({
      data: {
        scope: FileScope.MESSAGE_ATTACHMENT,
        storageKey: 'test/r7/message-attachment',
        driver: 'local',
        originalName: 'note.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 10,
        uploadedById: world.customerB.id,
        isComplete: true,
      },
      select: { id: true },
    })
    const message = await prisma.message.create({
      data: { threadId: threadB, senderId: world.customerB.id, body: 'see attached' },
      select: { id: true },
    })
    await prisma.messageAttachment.create({ data: { messageId: message.id, fileId: file.id } })
    expect((await scoped.get(`/v1/uploads/${file.id}/download-url`)).status).toBe(404)
    expect((await admin.get(`/v1/uploads/${file.id}/download-url`)).status).toBe(200)
  })
})

// ─── Ratings ────────────────────────────────────────────────────────────────

describe('ratings follow rating.read and the assigned-projects scope', () => {
  let ratingB: string

  beforeAll(async () => {
    ratingB = (
      await prisma.rating.create({
        data: {
          authorId: world.customerB.id,
          subjectType: RatingSubjectType.TESTER,
          subjectUserId: world.testerOther.id,
          projectId: world.projectB.id,
          score: 4,
        },
        select: { id: true },
      })
    ).id
  })

  it('a sub-admin without rating.read lists none of other people’s ratings', async () => {
    await makeSubAdmin('sub-no-ratings@test.local', [PERMISSIONS.PROJECT_READ])
    const client = await Client.signIn('sub-no-ratings@test.local')
    const list = await client.get('/v1/ratings')
    expect(list.status).toBe(200)
    expect(list.body.data.map((r: { id: string }) => r.id)).not.toContain(ratingB)
  })

  it('one with rating.read still lists them', async () => {
    const list = await subAdminLimited.get('/v1/ratings')
    expect(list.body.data.map((r: { id: string }) => r.id)).toContain(ratingB)
  })

  it('a scoped moderator cannot hide a rating on a project they do not manage', async () => {
    const user = await makeSubAdmin('sub-scoped-ratings@test.local', [
      PERMISSIONS.RATING_READ,
      PERMISSIONS.RATING_MODERATE,
      PERMISSIONS.PROJECT_SCOPE_TO_ASSIGNED,
    ])
    await prisma.managerAssignment.create({
      data: { managerId: user.id, projectId: world.projectA.id },
    })
    const client = await Client.signIn('sub-scoped-ratings@test.local')
    const res = await client.post(`/v1/ratings/${ratingB}/visibility`, { isVisible: false })
    expect(res.status).toBe(404)
    const row = await prisma.rating.findUniqueOrThrow({ where: { id: ratingB } })
    expect(row.isVisible).toBe(true)

    // An unscoped moderator still can.
    await makeSubAdmin('sub-moderator@test.local', [
      PERMISSIONS.RATING_READ,
      PERMISSIONS.RATING_MODERATE,
    ])
    const moderator = await Client.signIn('sub-moderator@test.local')
    expect(
      (await moderator.post(`/v1/ratings/${ratingB}/visibility`, { isVisible: true })).status,
    ).toBe(200)
  })
})

// ─── Bugs across builds ─────────────────────────────────────────────────────

describe('a tester lists other testers’ bugs only on builds they work on', () => {
  let otherBuildBug: string
  let sameBuildBug: string

  beforeAll(async () => {
    await prisma.project.update({
      where: { id: world.projectA.id },
      data: { testersCanSeeOtherBugs: true },
    })
    const second = await prisma.build.create({
      data: { projectId: world.projectA.id, name: 'Second build' },
      select: { id: true },
    })
    const colleague = await makeTester('tester-colleague@test.local')
    await prisma.projectAssignment.createMany({
      data: [
        {
          projectId: world.projectA.id,
          buildId: second.id,
          testerId: colleague.id,
          status: AssignmentStatus.ACTIVE,
        },
        {
          projectId: world.projectA.id,
          buildId: world.projectA.buildId,
          testerId: colleague.id,
          status: AssignmentStatus.ACTIVE,
        },
      ],
    })
    otherBuildBug = (await makeBug(colleague.id, world.projectA.id, second.id)).id
    sameBuildBug = (await makeBug(colleague.id, world.projectA.id, world.projectA.buildId)).id
  })

  afterAll(async () => {
    await prisma.project.update({
      where: { id: world.projectA.id },
      data: { testersCanSeeOtherBugs: false },
    })
  })

  it('does not list a bug on a build they are not on, which they cannot open either', async () => {
    const list = await testerActive.get(`/v1/bugs?projectId=${world.projectA.id}&limit=100`)
    const ids = list.body.data.map((b: { id: string }) => b.id)
    expect(ids).not.toContain(otherBuildBug)
    expect((await testerActive.get(`/v1/bugs/${otherBuildBug}`)).status).toBe(404)
  })

  it('still lists, and opens, one on their own build', async () => {
    const list = await testerActive.get(`/v1/bugs?projectId=${world.projectA.id}&limit=100`)
    expect(list.body.data.map((b: { id: string }) => b.id)).toContain(sameBuildBug)
    expect((await testerActive.get(`/v1/bugs/${sameBuildBug}`)).status).toBe(200)
  })
})

// ─── The build brief ────────────────────────────────────────────────────────

describe('an invited tester does not get the build brief', () => {
  let documentId: string

  beforeAll(async () => {
    documentId = (
      await prisma.fileObject.create({
        data: {
          scope: FileScope.PROJECT_MATERIAL,
          storageKey: 'test/r7/test-document',
          driver: 'local',
          originalName: 'spec.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 10,
          uploadedById: world.customerA.id,
          isComplete: true,
        },
        select: { id: true },
      })
    ).id
    await prisma.build.update({
      where: { id: world.projectA.buildId },
      data: {
        instructions: 'CONFIDENTIAL BUILD STEPS',
        appUrl: 'https://unreleased.example.com',
        testDocumentFileId: documentId,
      },
    })
  })

  it('build detail and list come back without instructions, app link or document', async () => {
    const one = await testerInvited.get(
      `/v1/projects/${world.projectA.id}/builds/${world.projectA.buildId}`,
    )
    expect(one.status).toBe(200)
    expect(one.body.data.name).toBe('Original build')
    expect(one.body.data.instructions).toBeNull()
    expect(one.body.data.appUrl).toBeNull()
    expect(one.body.data.testDocument).toBeNull()

    const list = await testerInvited.get(`/v1/projects/${world.projectA.id}/builds`)
    expect(JSON.stringify(list.body.data)).not.toContain('CONFIDENTIAL BUILD STEPS')
  })

  it('and cannot download the test document', async () => {
    expect((await testerInvited.get(`/v1/uploads/${documentId}/download-url`)).status).toBe(403)
  })

  it('an active tester gets all of it', async () => {
    const one = await testerActive.get(
      `/v1/projects/${world.projectA.id}/builds/${world.projectA.buildId}`,
    )
    expect(one.body.data.instructions).toBe('CONFIDENTIAL BUILD STEPS')
    expect(one.body.data.testDocument.id).toBe(documentId)
    expect((await testerActive.get(`/v1/uploads/${documentId}/download-url`)).status).toBe(200)
  })
})

// ─── Test cases and reports ─────────────────────────────────────────────────

describe('test cases show a tester only their own work', () => {
  let caseId: string
  let colleagueId: string
  let colleagueBug: string

  beforeAll(async () => {
    const colleague = await makeTester('tester-case-colleague@test.local')
    colleagueId = colleague.id
    await prisma.projectAssignment.create({
      data: {
        projectId: world.projectA.id,
        buildId: world.projectA.buildId,
        testerId: colleague.id,
        status: AssignmentStatus.ACTIVE,
      },
    })
    colleagueBug = (await makeBug(colleague.id, world.projectA.id, world.projectA.buildId)).id
    caseId = (
      await prisma.testCase.create({
        data: {
          buildId: world.projectA.buildId,
          title: 'Login works',
          description: 'd',
          steps: 's',
          expectedResult: 'e',
          createdById: world.admin.id,
          assignments: {
            create: [{ testerId: world.testerActive.id }, { testerId: colleague.id }],
          },
          reports: {
            create: {
              buildId: world.projectA.buildId,
              testerId: colleague.id,
              result: TestCaseResult.FAIL,
              notes: 'COLLEAGUE NOTES',
              linkedBugId: colleagueBug,
            },
          },
        },
        select: { id: true },
      })
    ).id
  })

  it('another tester’s report, name and email are not in the case', async () => {
    const one = await testerActive.get(`/v1/test-cases/${caseId}`)
    expect(one.status).toBe(200)
    const body = JSON.stringify(one.body.data)
    expect(body).not.toContain('COLLEAGUE NOTES')
    expect(body).not.toContain('tester-case-colleague@test.local')
    expect(one.body.data.assignments.map((a: { tester: { id: string } }) => a.tester.id)).toEqual([
      world.testerActive.id,
    ])

    const list = await testerActive.get('/v1/test-cases')
    expect(JSON.stringify(list.body.data)).not.toContain('COLLEAGUE NOTES')
  })

  it('the customer sees the testers but not their email addresses', async () => {
    const one = await customerA.get(`/v1/test-cases/${caseId}`)
    expect(one.status).toBe(200)
    expect(one.body.data.assignments).toHaveLength(2)
    expect(JSON.stringify(one.body.data)).not.toContain('@test.local')
  })

  it('the admin side still sees everything', async () => {
    const one = await admin.get(`/v1/test-cases/${caseId}`)
    expect(JSON.stringify(one.body.data)).toContain('COLLEAGUE NOTES')
    expect(JSON.stringify(one.body.data)).toContain('tester-case-colleague@test.local')
  })

  it('a tester cannot link another tester’s bug to their report', async () => {
    const res = await testerActive.post(`/v1/test-cases/${caseId}/reports`, {
      result: 'PASS',
      linkedBugId: colleagueBug,
    })
    expect(res.status).toBe(400)
  })

  it('a tester removed from the build can no longer report on its cases', async () => {
    await prisma.projectAssignment.update({
      where: {
        projectId_buildId_testerId: {
          projectId: world.projectA.id,
          buildId: world.projectA.buildId,
          testerId: colleagueId,
        },
      },
      data: { status: AssignmentStatus.REMOVED },
    })
    // Still active on another build of the same project.
    const other = await prisma.build.create({
      data: { projectId: world.projectA.id, name: 'Third build' },
      select: { id: true },
    })
    await prisma.projectAssignment.create({
      data: {
        projectId: world.projectA.id,
        buildId: other.id,
        testerId: colleagueId,
        status: AssignmentStatus.ACTIVE,
      },
    })
    const colleague = await Client.signIn('tester-case-colleague@test.local')
    const res = await colleague.post(`/v1/test-cases/${caseId}/reports`, { result: 'PASS' })
    expect(res.status).toBe(403)
  })

  it('a tester still on the build can report', async () => {
    const res = await testerActive.post(`/v1/test-cases/${caseId}/reports`, { result: 'PASS' })
    expect(res.status).toBe(201)
  })

  it('a review queue does not list work a sub-admin cannot open', async () => {
    await makeSubAdmin('sub-write-no-read@test.local', [PERMISSIONS.PROJECT_WRITE])
    const client = await Client.signIn('sub-write-no-read@test.local')
    const queue = await client.get('/v1/test-reports')
    expect(queue.status).toBe(200)
    expect(queue.body.data).toEqual([])
    const named = await client.get(`/v1/test-reports?projectId=${world.projectA.id}`)
    expect(named.status).toBe(404)

    // With project.read as well, the same queue has the work in it.
    await makeSubAdmin('sub-write-and-read@test.local', [
      PERMISSIONS.PROJECT_WRITE,
      PERMISSIONS.PROJECT_READ,
    ])
    const reviewer = await Client.signIn('sub-write-and-read@test.local')
    expect((await reviewer.get('/v1/test-reports')).body.data.length).toBeGreaterThan(0)
  })
})

// ─── Money ──────────────────────────────────────────────────────────────────

describe('money stays with transaction.read and the right tester', () => {
  it('a payout cannot be pointed at another tester’s payment account', async () => {
    const othersAccount = await prisma.paymentAccount.create({
      data: {
        userId: world.testerOther.id,
        country: PaymentAccountCountry.INDIAN,
        paymentType: PaymentMethod.IND_BANK_ACCOUNT,
        bankName: 'OTHER TESTER BANK',
        secureDetails: Buffer.from('opaque'),
      },
      select: { id: true },
    })
    const tx = await prisma.transaction.create({
      data: {
        reference: 'TXN-R7-0001',
        type: TransactionType.TESTER_PAYOUT,
        amountMinor: 1_000n,
        counterpartyId: world.testerActive.id,
        recordedById: world.admin.id,
        occurredAt: new Date(),
      },
      select: { id: true },
    })
    const res = await admin.patch(`/v1/transactions/${tx.id}`, {
      paymentAccountId: othersAccount.id,
    })
    expect(res.status).toBe(400)
    const row = await prisma.transaction.findUniqueOrThrow({ where: { id: tx.id } })
    expect(row.paymentAccountId).toBeNull()

    const own = await prisma.paymentAccount.create({
      data: {
        userId: world.testerActive.id,
        country: PaymentAccountCountry.INDIAN,
        paymentType: PaymentMethod.IND_BANK_ACCOUNT,
        secureDetails: Buffer.from('opaque'),
      },
      select: { id: true },
    })
    expect(
      (await admin.patch(`/v1/transactions/${tx.id}`, { paymentAccountId: own.id })).status,
    ).toBe(200)
  })

  it('the dashboard leaves out ledger totals without transaction.read', async () => {
    await makeSubAdmin('sub-stats-only@test.local', [PERMISSIONS.STATS_READ])
    const client = await Client.signIn('sub-stats-only@test.local')
    const res = await client.get('/v1/stats/admin')
    expect(res.status).toBe(200)
    expect(res.body.data.finance).toBeNull()
    expect(res.body.data.payouts).toBeNull()
    expect(res.body.data.projects).toBeTruthy()

    const full = await admin.get('/v1/stats/admin')
    expect(full.body.data.finance).not.toBeNull()
    expect(full.body.data.payouts.owed).toBeDefined()
  })
})

// ─── Small leaks ────────────────────────────────────────────────────────────

describe('smaller leaks', () => {
  it('a tester gets no Jira link for their own bug; the customer does', async () => {
    await prisma.bugExternalIssue.create({
      data: {
        bugId: world.bugA.id,
        provider: BugTrackerProvider.JIRA_CLOUD,
        key: 'CUST-42',
        url: 'https://customer.atlassian.net/browse/CUST-42',
        status: ExternalIssueStatus.EXPORTED,
      },
    })
    const tester = await testerActive.get(`/v1/bug-tracker/bugs/${world.bugA.id}`)
    expect(tester.status).toBe(200)
    expect(tester.body.data.issue).toBeNull()
    expect(JSON.stringify(tester.body.data)).not.toContain('atlassian')

    const customer = await customerA.get(`/v1/bug-tracker/bugs/${world.bugA.id}`)
    expect(customer.body.data.issue.key).toBe('CUST-42')
  })

  it('the customer summary carries no counts for a tester', async () => {
    const res = await testerActive.get('/v1/stats/customer')
    expect(res.status).toBe(200)
    expect(res.body.data).toBeNull()
    expect((await customerA.get('/v1/stats/customer')).body.data).not.toBeNull()
  })

  it('a project report answers 404 to someone who cannot see the project', async () => {
    const customerB = await Client.signIn(world.customerB.email)
    expect((await customerB.get(`/v1/reports/by-project/${world.projectA.id}`)).status).toBe(404)
    // A tester on it can see the project, so is refused rather than told it is missing.
    expect((await testerActive.get(`/v1/reports/by-project/${world.projectA.id}`)).status).toBe(403)
    expect((await customerA.get(`/v1/reports/by-project/${world.projectA.id}`)).status).toBe(200)
  })

  it('a test review on a project the caller cannot see answers 404', async () => {
    const customerB = await Client.signIn(world.customerB.email)
    const res = await customerB.post(`/v1/builds/${world.projectA.buildId}/test-reviews`, {
      summary: 'not mine',
    })
    expect(res.status).toBe(404)
  })
})
