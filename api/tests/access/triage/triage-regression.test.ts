import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { AssignmentStatus, Role, UserStatus } from '@prisma/client'
import { prisma } from '../../../src/lib/prisma.js'
import { hashPassword } from '../../../src/lib/password.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../../helpers/fixtures.js'
import { Client } from '../../helpers/client.js'
import { makeBug, makeIssue, makeManagerOfA } from '../../helpers/triage-fixtures.js'
import {
  handleTestReportCreated,
  loadRegression,
  retestSetFor,
} from '../../../src/modules/triage/regression/index.js'
import { attachReport, withProjectLock } from '../../../src/modules/triage/triage.service.js'
import { placeReport } from '../../../src/modules/triage/match/index.js'

/**
 * Regression intelligence (PHASE_4_DESIGN §3.3) on the embedded Postgres. The
 * TRIAGE notifier is P4N's real one; each event is recorded on its way through,
 * so the test sees exactly which events P4R raises, and the delivered
 * notifications are read back from the database. Nothing in P4R may move a status.
 */

const mailed = vi.hoisted(() => [] as { to: string; subject: string }[])
vi.mock('../../../src/lib/mailer.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sendMail: vi.fn((m: { to: string; subject: string }) => {
    mailed.push({ to: m.to, subject: m.subject })
    return Promise.resolve()
  }),
}))
const notified = vi.hoisted(() => [] as unknown[])
vi.mock('../../../src/modules/triage/notify/index.js', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>()
  return {
    ...real,
    notifyTriage: (e: unknown) => {
      notified.push(e)
      return (real.notifyTriage as (e: unknown) => unknown)(e)
    },
  }
})

let w: World
let pm: Client
let tester: Client
let n = 0

const decide = (issueId: string, body: object) =>
  pm.post(`/v1/triage/issues/${issueId}/decisions`, body)

async function waitFor<T>(
  what: string,
  fn: () => Promise<T | null | undefined | false>,
): Promise<T> {
  const deadline = Date.now() + 15_000
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}
const settle = () => new Promise((r) => setTimeout(r, 400))

async function testCase(title: string, o: { project?: 'A' | 'B'; deleted?: boolean } = {}) {
  return prisma.testCase.create({
    data: {
      buildId: o.project === 'B' ? w.projectB.buildId : w.projectA.buildId,
      title,
      description: 'd',
      steps: 's',
      expectedResult: 'e',
      createdById: w.admin.id,
      deletedAt: o.deleted ? new Date() : null,
    },
  })
}
async function run(
  testCaseId: string,
  result: 'PASS' | 'FAIL',
  o: { bugId?: string; project?: 'A' | 'B'; at?: Date } = {},
) {
  return prisma.testReport.create({
    data: {
      testCaseId,
      buildId: o.project === 'B' ? w.projectB.buildId : w.projectA.buildId,
      testerId: o.project === 'B' ? w.testerOther.id : w.testerActive.id,
      result,
      linkedBugId: o.bugId ?? null,
      ...(o.at ? { createdAt: o.at } : {}),
    },
  })
}

/** An issue with `linked` cases linked to its report (PASS runs), taken to RETESTING through the API. */
async function issueInRetest(linked = 2) {
  const { issueId, bug } = await makeIssue(w)
  const cases: Awaited<ReturnType<typeof testCase>>[] = []
  for (let i = 0; i < linked; i++) {
    const c = await testCase(`Case ${++n}`)
    await run(c.id, 'PASS', { bugId: bug.id })
    cases.push(c)
  }
  for (const action of ['CONFIRM', 'MARK_FIXED', 'SEND_RETEST']) {
    const res = await decide(issueId, { action })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
  }
  return { issueId, bug, cases }
}

const statusOf = async (issueId: string) =>
  (await prisma.triageIssue.findUniqueOrThrow({ where: { id: issueId } })).status
const bugStatusOf = async (bugId: string) =>
  (await prisma.bug.findUniqueOrThrow({ where: { id: bugId } })).status
const lastSend = (issueId: string) =>
  prisma.triageDecision.findFirstOrThrow({
    where: { issueId, action: 'SEND_RETEST' },
    orderBy: { createdAt: 'desc' },
  })

beforeAll(async () => {
  await resetDatabase()
  w = await seedWorld()
  pm = await Client.signIn((await makeManagerOfA(w)).email)
  tester = await Client.signIn(w.testerActive.email)
}, 60_000)
afterAll(async () => {
  await prisma.$disconnect()
})
beforeEach(() => {
  notified.length = 0
})

describe('the retest set', () => {
  it('stores at most 10 live cases in the plan order; a deleted case and a client-sent id are not used', async () => {
    const { issueId, bug } = await makeIssue(w)
    const linked: string[] = []
    for (let i = 0; i < 11; i++) {
      const c = await testCase(`Linked ${i}`)
      await run(c.id, 'PASS', { bugId: bug.id })
      linked.push(c.id)
    }
    const gone = await testCase('Deleted', { deleted: true })
    await run(gone.id, 'PASS', { bugId: bug.id })
    // A profile case ranks after linked ones, so it falls outside the 10.
    const viaProfile = await testCase('From the profile')
    await prisma.triageReportProfile.create({
      data: {
        bugId: bug.id,
        projectId: w.projectA.id,
        version: 1,
        contentHash: `h${++n}`,
        testCaseId: viaProfile.id,
        environment: {},
        evidence: [],
        missingInfo: [],
      },
    })

    await decide(issueId, { action: 'CONFIRM' }).expect(200)
    await decide(issueId, { action: 'MARK_FIXED' }).expect(200)
    const plan = (await pm.get(`/v1/triage/issues/${issueId}`).expect(200)).body.data.plan.retest
      .testCaseIds as string[]
    // The client cannot pick the cases: SEND_RETEST is strict, so a sent testCaseIds is refused.
    const picked = await decide(issueId, { action: 'SEND_RETEST', testCaseIds: [viaProfile.id] })
    expect(picked.status).toBe(422)
    expect(await prisma.triageDecision.count({ where: { issueId, action: 'SEND_RETEST' } })).toBe(0)
    await decide(issueId, { action: 'SEND_RETEST' }).expect(200)

    const stored = (await lastSend(issueId)).toValue as {
      status: string
      retest: { testCaseIds: string[] }
    }
    expect(stored.status).toBe('RETESTING')
    expect(stored.retest.testCaseIds).toHaveLength(10)
    expect(stored.retest.testCaseIds).toEqual(plan.filter((id) => id !== gone.id).slice(0, 10))
    expect(stored.retest.testCaseIds.every((id) => linked.includes(id))).toBe(true)
    expect(stored.retest.testCaseIds).not.toContain(gone.id)
    expect(stored.retest.testCaseIds).not.toContain(viaProfile.id)
  })

  it('never reads another project: a mismatched project gives an empty set', async () => {
    const { issueId, bug } = await makeIssue(w)
    const c = await testCase('A case')
    await run(c.id, 'PASS', { bugId: bug.id })
    expect(
      (await withProjectLock(w.projectA.id, (tx) => retestSetFor(tx, w.projectA.id, issueId)))
        .testCaseIds,
    ).toEqual([c.id])
    expect(
      (await withProjectLock(w.projectB.id, (tx) => retestSetFor(tx, w.projectB.id, issueId)))
        .testCaseIds,
    ).toEqual([])
  })
})

describe('asking testers', () => {
  it('eligible assigned testers get PROJECT_ASSIGNED; invited or removed testers get nothing; nobody gets TRIAGE; no assignment is created', async () => {
    const { issueId, bug } = await makeIssue(w)
    const c = await testCase('UPI pay')
    await run(c.id, 'PASS', { bugId: bug.id })
    await prisma.projectAssignment.create({
      data: {
        projectId: w.projectA.id,
        buildId: w.projectA.buildId,
        testerId: w.testerUnassigned.id,
        status: AssignmentStatus.REMOVED,
        removedAt: new Date(),
      },
    })
    await prisma.testCaseAssignment.createMany({
      data: [w.testerActive.id, w.testerInvited.id, w.testerUnassigned.id].map((testerId) => ({
        testCaseId: c.id,
        testerId,
      })),
    })
    const assignmentsBefore = await prisma.testCaseAssignment.count()
    const since = new Date()

    for (const action of ['CONFIRM', 'MARK_FIXED', 'SEND_RETEST'])
      await decide(issueId, { action }).expect(200)

    const note = await waitFor('retest ask', () =>
      prisma.notification.findFirst({
        where: {
          userId: w.testerActive.id,
          title: 'Retest after a fix: UPI pay',
          createdAt: { gte: since },
        },
      }),
    )
    expect(note).toMatchObject({
      type: 'PROJECT_ASSIGNED',
      link: `/app/tester/projects/${w.projectA.id}?buildId=${w.projectA.buildId}&section=testing`,
    })
    expect(note.body).toBe(
      'A bug was fixed in Project A. Please run these test cases again: UPI pay.',
    )
    await settle()
    for (const other of [w.testerInvited.id, w.testerUnassigned.id]) {
      expect(
        await prisma.notification.count({
          where: { userId: other, title: { startsWith: 'Retest after a fix' } },
        }),
      ).toBe(0)
    }
    const testers = [w.testerActive.id, w.testerInvited.id, w.testerUnassigned.id, w.testerOther.id]
    expect(
      await prisma.notification.count({
        where: { userId: { in: testers }, type: 'TRIAGE' as never },
      }),
    ).toBe(0)
    expect(await prisma.testCaseAssignment.count()).toBe(assignmentsBefore)

    // The round lists the case as covered; a case with nobody eligible is listed as unassigned.
    const reg = await loadRegression(issueId, { testCases: true })
    expect(reg.rounds[0]!.unassignedCaseIds).toEqual([])
  })

  it('one ask per tester names the first case and how many more', async () => {
    const { issueId, bug } = await makeIssue(w)
    const cases = [await testCase('Card pay'), await testCase('Wallet pay')]
    for (const c of cases) await run(c.id, 'PASS', { bugId: bug.id })
    await prisma.testCaseAssignment.createMany({
      data: cases.map((c) => ({ testCaseId: c.id, testerId: w.testerActive.id })),
    })
    const since = new Date()
    for (const action of ['CONFIRM', 'MARK_FIXED', 'SEND_RETEST'])
      await decide(issueId, { action }).expect(200)
    const note = await waitFor('retest ask', () =>
      prisma.notification.findFirst({
        where: { userId: w.testerActive.id, type: 'PROJECT_ASSIGNED', createdAt: { gte: since } },
      }),
    )
    expect(note.title).toMatch(/^Retest after a fix: (Card|Wallet) pay and 1 more$/)
    expect(note.body).toMatch(/^A bug was fixed in Project A\. Please run these test cases again: /)
  })

  it('invitations off in the app: the retest ask still shows in the app; email follows the email choice', async () => {
    const asked = async (title: string) => {
      const { issueId, bug } = await makeIssue(w)
      const c = await testCase(title)
      await run(c.id, 'PASS', { bugId: bug.id })
      await prisma.testCaseAssignment.create({
        data: { testCaseId: c.id, testerId: w.testerActive.id },
      })
      mailed.length = 0
      for (const action of ['CONFIRM', 'MARK_FIXED', 'SEND_RETEST'])
        await decide(issueId, { action }).expect(200)
      await waitFor('retest ask', () =>
        prisma.notification.findFirst({
          where: { userId: w.testerActive.id, title: `Retest after a fix: ${title}` },
        }),
      )
      await settle()
      return mailed
        .filter((m) => m.to === w.testerActive.email && m.subject.startsWith('Retest after a fix'))
        .map((m) => m.subject)
    }
    const pref = { userId: w.testerActive.id, type: 'PROJECT_ASSIGNED' as const }
    await prisma.notificationPreference.upsert({
      where: { userId_type: pref },
      create: { ...pref, inApp: false, email: true },
      update: { inApp: false, email: true },
    })
    try {
      expect(await asked('Muted in app')).toEqual(['Retest after a fix: Muted in app'])

      // Read, so the email throttle is out of the picture: no mail now means the email choice held.
      await prisma.notification.updateMany({
        where: { userId: w.testerActive.id },
        data: { readAt: new Date() },
      })
      await prisma.notificationPreference.update({
        where: { userId_type: pref },
        data: { email: false },
      })
      expect(await asked('Muted everywhere')).toEqual([])
    } finally {
      await prisma.notificationPreference.delete({ where: { userId_type: pref } })
    }
  })

  it('a deleted tester still on the roster gets no ask, and the case counts as unassigned', async () => {
    const { issueId, bug } = await makeIssue(w)
    const c = await testCase('Deleted tester case')
    await run(c.id, 'PASS', { bugId: bug.id })
    const gone = await prisma.user.create({
      data: {
        email: `gone-${++n}@test.local`,
        role: Role.TESTER,
        status: UserStatus.ACTIVE,
        firstName: 'Gone',
        lastName: 'Test',
        countryCode: 'IN',
        passwordHash: await hashPassword(PASSWORD),
        deletedAt: new Date(),
      },
    })
    await prisma.projectAssignment.create({
      data: {
        projectId: w.projectA.id,
        buildId: w.projectA.buildId,
        testerId: gone.id,
        status: AssignmentStatus.ACTIVE,
      },
    })
    await prisma.testCaseAssignment.create({ data: { testCaseId: c.id, testerId: gone.id } })
    for (const action of ['CONFIRM', 'MARK_FIXED', 'SEND_RETEST'])
      await decide(issueId, { action }).expect(200)
    await settle()
    expect(await prisma.notification.count({ where: { userId: gone.id } })).toBe(0)
    expect(
      (await loadRegression(issueId, { testCases: true })).rounds[0]!.unassignedCaseIds,
    ).toEqual([c.id])
  })

  it('a case with no eligible tester is listed as unassigned', async () => {
    const { issueId, cases } = await issueInRetest(1)
    const reg = await loadRegression(issueId, { testCases: true })
    expect(reg.rounds[0]!.unassignedCaseIds).toEqual([cases[0]!.id])
  })
})

describe('fix-verification rounds', () => {
  it('every report verified gives VERIFIED', async () => {
    const { issueId, bug } = await issueInRetest()
    await tester.post(`/v1/bugs/${bug.id}/status`, { status: 'VERIFIED' }).expect(200)
    await waitFor('issue verified', async () => (await statusOf(issueId)) === 'VERIFIED')
    const [round] = (await loadRegression(issueId, { testCases: true })).rounds
    expect(round).toMatchObject({ round: 1, outcome: 'VERIFIED', sentById: pm.userId })
    expect(round!.reports).toEqual([{ bugId: bug.id, outcome: 'VERIFIED', at: expect.any(Date) }])
  })

  it('a reporter reopening gives REOPENED', async () => {
    const { issueId, bug } = await issueInRetest()
    await tester
      .post(`/v1/bugs/${bug.id}/status`, { status: 'REOPENED', note: 'Still broken' })
      .expect(200)
    await waitFor('issue reopened', async () => (await statusOf(issueId)) === 'REOPENED')
    const [round] = (await loadRegression(issueId, { testCases: true })).rounds
    expect(round).toMatchObject({ outcome: 'REOPENED' })
    expect(round!.reports[0]).toMatchObject({ bugId: bug.id, outcome: 'REOPENED' })
  })

  it('a second round supersedes the first; executions count only inside their window', async () => {
    const { issueId, bug, cases } = await issueInRetest(1)
    const caseId = cases[0]!.id
    const inFirst = await run(caseId, 'FAIL')
    // Back to fixed through a reporter reopen and a person's fix, then a second SEND_RETEST.
    await tester.post(`/v1/bugs/${bug.id}/status`, { status: 'REOPENED' }).expect(200)
    await waitFor('issue reopened', async () => (await statusOf(issueId)) === 'REOPENED')
    await decide(issueId, { action: 'MARK_FIXED' }).expect(200)
    await decide(issueId, { action: 'SEND_RETEST' }).expect(200)
    const inSecond = await run(caseId, 'PASS')

    const reg = await loadRegression(issueId, { testCases: true })
    expect(reg.rounds.map((r) => [r.round, r.outcome])).toEqual([
      [2, 'PENDING'],
      [1, 'REOPENED'],
    ])
    expect(reg.rounds[1]!.executions.map((x) => x.testReportId)).toEqual([inFirst.id])
    expect(reg.rounds[1]!.failedExecutions).toBe(1)
    expect(reg.rounds[0]!.executions.map((x) => x.testReportId)).toEqual([inSecond.id])
    expect(reg.rounds[0]!.failedExecutions).toBe(0)
    expect(reg.rounds[0]!.reports[0]).toMatchObject({ outcome: 'PENDING', at: null })
  })

  it('a SEND_RETEST right after another marks the first SUPERSEDED', async () => {
    const { issueId } = await issueInRetest(1)
    // RETESTING -> FIXED is not a human move; a reopen + fix gives the second round.
    await decide(issueId, { action: 'REOPEN' }).expect(200)
    await decide(issueId, { action: 'MARK_FIXED' }).expect(200)
    const firstEnd = (await loadRegression(issueId, { testCases: true })).rounds[0]!.outcome
    expect(firstEnd).toBe('REOPENED')
    // Forge a back-to-back pair: two SEND_RETEST decisions with no VERIFY/REOPEN between.
    const send = await lastSend(issueId)
    await prisma.triageDecision.create({
      data: {
        projectId: w.projectA.id,
        issueId,
        action: 'SEND_RETEST',
        source: 'HUMAN',
        actorId: pm.userId,
        toValue: send.toValue as never,
      },
    })
    await prisma.triageDecision.create({
      data: {
        projectId: w.projectA.id,
        issueId,
        action: 'SEND_RETEST',
        source: 'HUMAN',
        actorId: pm.userId,
        toValue: send.toValue as never,
      },
    })
    const reg = await loadRegression(issueId, { testCases: true })
    expect(reg.rounds.map((r) => r.outcome)).toEqual(['PENDING', 'SUPERSEDED', 'REOPENED'])
  })
})

describe('a test run is reported', () => {
  it('a FAIL on a retest case during RETESTING raises one failed-retest event and changes no status', async () => {
    const { issueId, bug, cases } = await issueInRetest(1)
    await prisma.testCaseAssignment.create({
      data: { testCaseId: cases[0]!.id, testerId: w.testerActive.id },
    })
    const before = [await statusOf(issueId), await bugStatusOf(bug.id)]

    // Through the real route: createTestReport's hook runs it detached.
    const res = await tester.post(`/v1/test-cases/${cases[0]!.id}/reports`, {
      result: 'FAIL',
      notes: 'still fails',
    })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    await waitFor('event', () => Promise.resolve(notified.length > 0))
    await settle()
    expect(notified).toEqual([
      {
        kind: 'retestFailed',
        issueId,
        via: 'execution',
        testCaseId: cases[0]!.id,
        actorId: w.testerActive.id,
      },
    ])
    expect([await statusOf(issueId), await bugStatusOf(bug.id)]).toEqual(before)
    expect(before).toEqual(['RETESTING', 'FIXED'])
    // The real notifier delivered it: the project's manager gets one TRIAGE notice, the tester who ran the case none.
    const triage = (userId: string) =>
      prisma.notification.findMany({
        where: { userId, type: 'TRIAGE', metadata: { path: ['triageIssueId'], equals: issueId } },
      })
    const toPm = await waitFor('PM notice', async () => {
      const rows = await triage(pm.userId)
      return rows.length > 0 ? rows : null
    })
    expect(toPm.map((r) => r.title)).toEqual([expect.stringMatching(/^A retest failed on /)])
    expect(await triage(w.testerActive.id)).toEqual([])
  })

  it('during RETESTING only the latest round counts: a case only in an earlier set raises nothing', async () => {
    const { issueId, cases } = await issueInRetest(1)
    const first = await lastSend(issueId)
    // A later round whose set no longer holds the case.
    await prisma.triageDecision.create({
      data: {
        projectId: w.projectA.id,
        issueId,
        action: 'SEND_RETEST',
        source: 'HUMAN',
        actorId: pm.userId,
        createdAt: new Date(first.createdAt.getTime() + 1000),
        toValue: { status: 'RETESTING', retest: { testCaseIds: [] } },
      },
    })
    expect(await handleTestReportCreated((await run(cases[0]!.id, 'FAIL')).id)).toEqual([])
    expect(notified).toEqual([])
  })

  it('a FAIL linked to a triaged bug raises nothing, and a PASS raises nothing', async () => {
    const { bug, cases } = await issueInRetest(1)
    expect(
      await handleTestReportCreated((await run(cases[0]!.id, 'FAIL', { bugId: bug.id })).id),
    ).toEqual([])
    expect(await handleTestReportCreated((await run(cases[0]!.id, 'PASS')).id)).toEqual([])
    expect(notified).toEqual([])
  })

  it('a FAIL linked to a bug nobody has triaged still counts as a failed retest', async () => {
    const { issueId, cases } = await issueInRetest(1)
    const other = await makeBug(w)
    expect(
      await handleTestReportCreated((await run(cases[0]!.id, 'FAIL', { bugId: other.id })).id),
    ).toEqual([{ issueId, reason: 'failedRetest' }])
  })

  it('a FAIL after VERIFIED is a suspected regression, notified, and the status stays VERIFIED', async () => {
    const { issueId, bug, cases } = await issueInRetest(1)
    await tester.post(`/v1/bugs/${bug.id}/status`, { status: 'VERIFIED' }).expect(200)
    await waitFor('issue verified', async () => (await statusOf(issueId)) === 'VERIFIED')
    const before = await run(cases[0]!.id, 'FAIL', {
      at: new Date(Date.now() - 3_600_000 * 24 * 30),
    })
    const fail = await run(cases[0]!.id, 'FAIL')

    expect(await handleTestReportCreated(fail.id)).toEqual([
      { issueId, reason: 'suspectedRegression' },
    ])
    expect(notified).toHaveLength(1)
    expect(await statusOf(issueId)).toBe('VERIFIED')
    expect(await bugStatusOf(bug.id)).toBe('VERIFIED')
    const reg = await loadRegression(issueId, { testCases: true })
    expect(reg.suspectedRegressions.map((s) => [s.testReportId, s.reason])).toEqual([
      [fail.id, 'retestCase'],
    ])
    expect(reg.suspectedRegressions.map((s) => s.testReportId)).not.toContain(before.id)
  })

  it('an exact duplicate reopening a VERIFIED issue ends the verified window: a later FAIL is no suspected regression', async () => {
    const { issueId, bug, cases } = await issueInRetest(1)
    await tester.post(`/v1/bugs/${bug.id}/status`, { status: 'VERIFIED' }).expect(200)
    await waitFor('issue verified', async () => (await statusOf(issueId)) === 'VERIFIED')
    const profile = (bugId: string) =>
      prisma.triageReportProfile.create({
        data: {
          bugId,
          projectId: w.projectA.id,
          version: 1,
          contentHash: `h-${bugId}`,
          errorSignature: 'TypeError: x is undefined',
          endpoints: ['POST /api/pay'],
          urls: [],
          stackFrames: [],
          components: [],
          environment: {},
          evidence: [],
          missingInfo: [],
        },
      })
    await profile(bug.id)
    const again = await makeBug(w, { createdAt: new Date() }) // filed after the fix
    await profile(again.id)
    expect(await placeReport(again.id)).toMatchObject({ issueId, attached: true, reopened: true })
    await new Promise((r) => setTimeout(r, 20))

    const fail = await run(cases[0]!.id, 'FAIL')
    const reg = await loadRegression(issueId, { testCases: true })
    expect(reg.suspectedRegressions.map((s) => s.testReportId)).not.toContain(fail.id)
  })

  it('a retest case failed through "Failed — file a bug" is a failed retest too', async () => {
    const { issueId, cases } = await issueInRetest(1)
    await prisma.testCaseAssignment.create({
      data: { testCaseId: cases[0]!.id, testerId: w.testerActive.id },
    })
    const res = await tester.post('/v1/bugs', {
      projectId: w.projectA.id,
      buildId: w.projectA.buildId,
      testCaseId: cases[0]!.id,
      title: 'The retest still fails',
      description: 'The fix did not hold on this build',
      stepsToReproduce: '1. Run the case 2. Watch it fail',
      expectedResult: 'The case passes',
      actualResult: 'The case fails',
      severity: 'HIGH',
    })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    await waitFor('the failed retest event', () =>
      Promise.resolve(
        notified.some(
          (e) =>
            (e as { kind?: string; issueId?: string }).kind === 'retestFailed' &&
            (e as { issueId?: string }).issueId === issueId,
        ),
      ),
    )
  })

  it("another project's issue holding the same case id in its set is never told", async () => {
    const a = await issueInRetest(1)
    const b = await makeIssue(w, { project: 'B' })
    await prisma.triageIssue.update({ where: { id: b.issueId }, data: { status: 'RETESTING' } })
    await prisma.triageDecision.create({
      data: {
        projectId: w.projectB.id,
        issueId: b.issueId,
        action: 'SEND_RETEST',
        source: 'HUMAN',
        toValue: { status: 'RETESTING', retest: { testCaseIds: [a.cases[0]!.id] } },
      },
    })
    const events = await handleTestReportCreated((await run(a.cases[0]!.id, 'FAIL')).id)
    expect(events).toEqual([{ issueId: a.issueId, reason: 'failedRetest' }])
  })
})

describe('a person reopens a fixed issue', () => {
  it('one reopen is one recurrence, even when a member report is a duplicate that does not move', async () => {
    const { issueId, bug: dup } = await makeIssue(w)
    const fixed = await makeBug(w)
    await withProjectLock(w.projectA.id, (tx) =>
      attachReport(tx, fixed.id, issueId, { source: 'SYSTEM' }),
    )
    await prisma.bug.update({
      where: { id: dup.id },
      data: { status: 'DUPLICATE', duplicateOfId: fixed.id },
    })
    await prisma.bug.update({ where: { id: fixed.id }, data: { status: 'VERIFIED' } })
    await prisma.triageIssue.update({ where: { id: issueId }, data: { status: 'VERIFIED' } })

    const res = await decide(issueId, { action: 'REOPEN', note: 'Seen again on staging.' })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(
      await prisma.triageRecurrence.findMany({ where: { issueId }, select: { bugId: true } }),
    ).toEqual([{ bugId: fixed.id }])
  })
})

describe('repeat catchers', () => {
  it('2 FAILs list the case, 1 does not, and a FAIL in another project is never counted', async () => {
    const { issueId, bug, cases } = await issueInRetest(2)
    const [twice, once] = [cases[0]!, cases[1]!]
    await run(twice.id, 'FAIL')
    await run(twice.id, 'FAIL', { bugId: bug.id })
    await run(once.id, 'FAIL')
    // Inconsistent row on project B's build pointing at this issue's case and report.
    await run(once.id, 'FAIL', { project: 'B', bugId: bug.id })

    const reg = await loadRegression(issueId, { testCases: true })
    expect(reg.repeatCatchers.map((c) => [c.testCaseId, c.title, c.catches])).toEqual([
      [twice.id, twice.title, 2],
    ])
  })
})

describe('test-case data follows testcase.read', () => {
  it('a sub-admin with bug.read only sees rounds but no case ids, executions or catchers', async () => {
    const { issueId, cases } = await issueInRetest(2)
    await run(cases[0]!.id, 'FAIL')
    await run(cases[0]!.id, 'FAIL')
    const user = await prisma.user.create({
      data: {
        email: `triager-r-${Date.now()}@test.local`,
        role: Role.SUB_ADMIN,
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
        firstName: 'Triager',
        passwordHash: await hashPassword(PASSWORD),
      },
    })
    const perms = await prisma.permission.findMany({
      where: { code: { in: ['bug.read', 'bug.triage'] } },
    })
    await prisma.userPermission.createMany({
      data: perms.map((p) => ({ userId: user.id, permissionId: p.id })),
    })
    const triager = await Client.signIn(user.email)

    const full = (await pm.get(`/v1/triage/issues/${issueId}`).expect(200)).body.data.regression
    expect(full.rounds[0].testCaseIds).toHaveLength(2)
    expect(full.repeatCatchers).toHaveLength(1)

    const res = await triager.get(`/v1/triage/issues/${issueId}`).expect(200)
    const reg = res.body.data.regression
    expect(reg.rounds).toHaveLength(1)
    expect(reg.rounds[0]).toMatchObject({
      testCaseIds: [],
      executions: [],
      unassignedCaseIds: [],
      failedExecutions: 2,
    })
    expect(reg.suspectedRegressions).toEqual([])
    expect(reg.repeatCatchers).toEqual([])
    const text = JSON.stringify(reg)
    for (const c of cases) expect(text).not.toContain(c.id)
  })

  it('testers and other organisations get 404 on the issue', async () => {
    const { issueId } = await issueInRetest(1)
    await tester.get(`/v1/triage/issues/${issueId}`).expect(404)
    const customerB = await Client.signIn('customer-b@test.local')
    await customerB.get(`/v1/triage/issues/${issueId}`).expect(404)
  })
})
