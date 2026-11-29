import { beforeAll, describe, expect, it } from 'vitest'
import { Role, UserStatus, type Prisma, type TriageDecisionAction } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { hashPassword } from '../../src/lib/password.js'
import {
  attachReport,
  createIssueForReport,
  withProjectLock,
} from '../../src/modules/triage/triage.service.js'
import { PASSWORD, resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'
import { makeBug, makeManagerOfA, makeRecommendation } from '../helpers/triage-fixtures.js'

/**
 * GET /v1/triage/report (PHASE_4_DESIGN §5): every number against a fixture with distinct counts, the window
 * bounds and cap, project isolation, who may read it, the testcase.read rule and a leak check.
 * Window under test: Mon 5 Jan 2026 00:00 to Sun 25 Jan 2026 23:59 (three Monday weeks).
 */

let world: World
let pm: { id: string; email: string }
const FROM = '2026-01-05T00:00:00.000Z'
const TO = '2026-01-25T23:59:59.000Z'
/** '01-06T10:00:00' is in January 2026; a full date is taken as given. */
const at = (s: string) => new Date(`${/^\d{4}-/.test(s) ? '' : '2026-'}${s}Z`)

/** One project's fixture. Returns the bug ids so the leak check can look for them. */
async function seedProject(project: 'A' | 'B') {
  const pid = project === 'A' ? world.projectA.id : world.projectB.id
  const bug = (when: string) => makeBug(world, { project, createdAt: at(when) })
  const issue = async (
    when: string,
    status: Prisma.TriageIssueUpdateInput['status'],
    extra: Prisma.TriageIssueUpdateInput = {},
  ) => {
    const b = await bug(when)
    const { issueId } = await withProjectLock(pid, (tx) =>
      createIssueForReport(tx, b.id, { source: 'SYSTEM' }),
    )
    await prisma.triageIssue.update({
      where: { id: issueId },
      data: { createdAt: at(when), status, ...extra },
    })
    return { issueId, bugId: b.id }
  }
  const decide = (
    issueId: string,
    action: TriageDecisionAction,
    when: string,
    extra: Partial<Prisma.TriageDecisionUncheckedCreateInput> = {},
  ) =>
    prisma.triageDecision.create({
      data: {
        projectId: pid,
        issueId,
        action,
        source: 'HUMAN',
        actorId: world.admin.id,
        createdAt: at(when),
        ...extra,
      },
    })
  const join = async (issueId: string, when: string, how: 'exact' | 'human') => {
    const b = await bug(when)
    if (how === 'exact') {
      const first = await prisma.triageIssueReport.findFirstOrThrow({
        where: { issueId },
        select: { bugId: true },
      })
      const match = await prisma.triageMatch.create({
        data: {
          projectId: pid,
          bugId: b.id,
          candidateBugId: first.bugId,
          kind: 'EXACT_DUPLICATE',
          method: 'SYSTEM',
          confidence: 100,
          signals: [],
          explanation: 'same',
          state: 'ACCEPTED',
        },
      })
      await withProjectLock(pid, (tx) =>
        attachReport(tx, b.id, issueId, { source: 'SYSTEM', matchId: match.id }),
      )
    } else {
      await withProjectLock(pid, (tx) =>
        attachReport(tx, b.id, issueId, { source: 'HUMAN', actorId: world.admin.id }),
      )
    }
    return b.id
  }
  const testCase = async (title: string) => {
    const buildId = project === 'A' ? world.projectA.buildId : world.projectB.buildId
    return prisma.testCase.create({
      data: {
        buildId,
        title,
        description: 'd',
        steps: 's',
        expectedResult: 'e',
        createdById: world.admin.id,
      },
      select: { id: true },
    })
  }
  const run = (testCaseId: string, result: 'PASS' | 'FAIL', when: string, linkedBugId?: string) =>
    prisma.testReport.create({
      data: {
        testCaseId,
        buildId: project === 'A' ? world.projectA.buildId : world.projectB.buildId,
        testerId: project === 'A' ? world.testerActive.id : world.testerOther.id,
        result,
        linkedBugId: linkedBugId ?? null,
        createdAt: at(when),
      },
    })

  // Before the window: never counted.
  const i0 = await issue('2025-12-20T10:00:00', 'FIXED')
  await decide(i0.issueId, 'MARK_FIXED', '2025-12-21T10:00:00')

  const tc1 = await testCase('Pay with UPI')
  const tc2 = await testCase('Apply coupon')
  const tc3 = await testCase('Change address')

  // I1: confirmed in 4 h, fixed in 3 days, verified a day later; two more reports joined (one automatically).
  const i1 = await issue('01-06T10:00:00', 'VERIFIED')
  const b2 = await join(i1.issueId, '01-07T10:00:00', 'exact')
  const b3 = await join(i1.issueId, '01-08T10:00:00', 'human')
  await decide(i1.issueId, 'CONFIRM', '01-06T14:00:00')
  await decide(i1.issueId, 'MARK_FIXED', '01-09T10:00:00')
  await decide(i1.issueId, 'SEND_RETEST', '01-09T11:00:00', {
    toValue: { status: 'RETESTING', retest: { testCaseIds: [tc1.id] } },
  })
  await decide(i1.issueId, 'VERIFY', '01-10T10:00:00', { source: 'SYSTEM', actorId: null })

  // I2: confirmed in 2 h, fixed in 5 days, retest reopened, came back; P0 / CRITICAL set by a person.
  const i2 = await issue('01-13T10:00:00', 'REOPENED', { priority: 'P0', severity: 'CRITICAL' })
  await decide(i2.issueId, 'CONFIRM', '01-13T12:00:00')
  await decide(i2.issueId, 'SET_SEVERITY', '01-13T12:30:00')
  await decide(i2.issueId, 'SET_PRIORITY', '01-13T12:40:00')
  await decide(i2.issueId, 'SET_PRIORITY', '01-13T12:50:00')
  await decide(i2.issueId, 'MARK_FIXED', '01-18T10:00:00')
  await decide(i2.issueId, 'SEND_RETEST', '01-18T11:00:00', {
    toValue: { status: 'RETESTING', retest: { testCaseIds: [tc1.id] } },
  })
  await decide(i2.issueId, 'REOPEN', '01-19T10:00:00')
  await prisma.triageRecurrence.create({
    data: {
      projectId: pid,
      issueId: i2.issueId,
      bugId: i2.bugId,
      kind: 'RECURRED_AFTER_FIX',
      previousStatus: 'RETESTING',
      createdAt: at('01-19T10:00:00'),
    },
  })

  // I3: not a bug.
  const i3 = await issue('01-20T10:00:00', 'NOT_A_BUG')
  await decide(i3.issueId, 'NOT_A_BUG', '01-20T11:00:00', { note: 'Works as designed' })

  // I4: fixed in 1 day, sent for retesting, nothing yet (pending).
  const i4 = await issue('01-22T10:00:00', 'RETESTING')
  await decide(i4.issueId, 'MARK_FIXED', '01-23T10:00:00')
  await decide(i4.issueId, 'SEND_RETEST', '01-23T11:00:00', {
    toValue: { status: 'RETESTING', retest: { testCaseIds: [] } },
  })

  // I5: new and open, P3 / LOW set by a person.
  const i5 = await issue('01-24T10:00:00', 'NEW', { priority: 'P3', severity: 'LOW' })

  // AI suggestions made in the window: SUMMARY accepted + open, ROOT_CAUSE rejected; one before the window.
  for (const [issueId, kind, state, when] of [
    [i1.issueId, 'SUMMARY', 'ACCEPTED', '01-07T00:00:00'],
    [i5.issueId, 'SUMMARY', 'PROPOSED', '01-24T12:00:00'],
    [i2.issueId, 'ROOT_CAUSE', 'REJECTED', '01-14T00:00:00'],
    [i0.issueId, 'SUMMARY', 'ACCEPTED', '2025-12-20T12:00:00'],
  ] as const) {
    const r = await makeRecommendation(
      issueId,
      pid,
      kind,
      kind === 'SUMMARY' ? { text: 'AI TEXT SECRET' } : { hypothesis: 'AI CAUSE SECRET' },
    )
    await prisma.triageRecommendation.update({
      where: { id: r.id },
      data: { state, createdAt: at(when) },
    })
  }

  // Executions: tc1 fails once inside each of the first two rounds, once between rounds and once after the window; tc2 fails twice on a
  // member report; tc3 fails once (not a repeat catcher); a PASS counts for nothing.
  await run(tc1.id, 'FAIL', '01-09T12:00:00')
  await run(tc1.id, 'FAIL', '01-18T12:00:00')
  await run(tc1.id, 'PASS', '01-18T13:00:00')
  await run(tc1.id, 'FAIL', '01-12T12:00:00') // after round 1 ended (verified), before round 2: neither
  await run(tc1.id, 'FAIL', '01-30T12:00:00')
  await run(tc2.id, 'FAIL', '01-20T12:00:00', i3.bugId)
  await run(tc2.id, 'FAIL', '01-21T12:00:00', i3.bugId)
  await run(tc3.id, 'FAIL', '01-21T12:00:00', i3.bugId)

  // Jira as last checked: I1 done (closed here), I2 done (open here), I4 in progress.
  for (const [bugId, key, remoteCategory] of [
    [i1.bugId, `${project}-1`, 'done'],
    [i2.bugId, `${project}-2`, 'done'],
    [i4.bugId, `${project}-3`, 'indeterminate'],
  ] as const) {
    await prisma.bugExternalIssue.create({
      data: {
        bugId,
        provider: 'JIRA_CLOUD',
        key,
        url: `https://x.atlassian.net/browse/${key}`,
        status: 'EXPORTED',
        remoteCategory,
      } as never,
    })
  }
  return {
    bugIds: [i0.bugId, i1.bugId, b2, b3, i2.bugId, i3.bugId, i4.bugId, i5.bugId],
    tc: [tc1.id, tc2.id],
  }
}

let fixtureA: Awaited<ReturnType<typeof seedProject>>

async function report(
  email: string,
  query = `from=${FROM}&to=${TO}`,
  projectId = world.projectA.id,
) {
  const c = await Client.signIn(email)
  return c.get(`/v1/triage/report?projectId=${projectId}&${query}`)
}

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  pm = await makeManagerOfA(world)
  fixtureA = await seedProject('A')
  // Project B holds an identical fixture: none of it may count for A.
  await seedProject('B')
})

describe('every number', () => {
  it('matches the fixture', async () => {
    const res = await report(world.admin.email)
    expect(res.status).toBe(200)
    const r = res.body.data
    expect(r.window).toEqual({ from: FROM, to: TO })
    expect(r.intake).toEqual({
      reports: 7,
      issues: 5,
      autoAttached: 1,
      duplicateReports: 2,
      duplicateRate: 0.29,
    })
    expect(r.byStatus).toEqual({
      NEW: 1,
      NEEDS_INFO: 0,
      CONFIRMED: 0,
      IN_PROGRESS: 0,
      FIXED: 0,
      RETESTING: 1,
      VERIFIED: 1,
      REOPENED: 1,
      NOT_A_BUG: 1,
      MERGED: 0,
    })
    expect(r.byPriority).toEqual({ P0: 1, P1: 0, P2: 0, P3: 1 })
    expect(r.bySeverity).toMatchObject({ CRITICAL: 1, LOW: 1, HIGH: 0, MEDIUM: 0 })
    expect(r.flow).toEqual({
      medianHoursToConfirm: 3,
      medianDaysToFix: 3,
      medianDaysToVerify: 1,
      reopenRate: 0.33,
      recurredAfterFix: 1,
    })
    expect(r.decisions.severityOverrides).toBe(1)
    expect(r.decisions.priorityOverrides).toBe(2)
    expect(r.decisions.notABug).toBe(1)
    expect(r.decisions.ai).toEqual([
      { kind: 'SUMMARY', accepted: 1, rejected: 0, open: 1 },
      { kind: 'ROOT_CAUSE', accepted: 0, rejected: 1, open: 0 },
    ])
    expect(r.retest).toEqual({
      rounds: 3,
      verified: 1,
      reopened: 1,
      pending: 1,
      failedExecutions: 2,
    })
    expect(r.repeatCatchers).toEqual([
      { testCaseId: fixtureA.tc[1], title: 'Apply coupon', catches: 2 },
      { testCaseId: fixtureA.tc[0], title: 'Pay with UPI', catches: 2 },
    ])
    expect(Array.isArray(r.areas)).toBe(true)
    expect(r.jira).toEqual({ issuesInJira: 3, doneInJira: 2, doneInJiraOpenHere: 1 })
    expect(r.weekly).toEqual([
      { weekStart: '2026-01-05T00:00:00.000Z', reports: 3, issues: 1, fixed: 1 },
      { weekStart: '2026-01-12T00:00:00.000Z', reports: 1, issues: 1, fixed: 1 },
      { weekStart: '2026-01-19T00:00:00.000Z', reports: 3, issues: 3, fixed: 1 },
    ])
  })
})

describe('the window', () => {
  it('a narrower window counts only what falls inside it', async () => {
    const r = (await report(world.admin.email, `from=${FROM}&to=2026-01-11T23:59:59.000Z`)).body
      .data
    expect(r.intake).toMatchObject({ reports: 3, issues: 1, duplicateReports: 2 })
    expect(r.retest).toMatchObject({ rounds: 1, verified: 1 })
    expect(r.weekly).toHaveLength(1)
  })

  it('defaults to the last 90 days (the January fixture is outside it)', async () => {
    const res = await report(world.admin.email, '')
    expect(res.status).toBe(200)
    const { from, to } = res.body.data.window
    expect(Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000)).toBe(90)
    expect(res.body.data.intake.reports).toBe(0)
  })

  it('366 days is allowed; 367 days and a reversed window are 422', async () => {
    expect(
      (await report(world.admin.email, 'from=2025-01-01T00:00:00.000Z&to=2026-01-02T00:00:00.000Z'))
        .status,
    ).toBe(200)
    expect(
      (await report(world.admin.email, 'from=2025-01-01T00:00:00.000Z&to=2026-01-03T00:00:00.000Z'))
        .status,
    ).toBe(422)
    expect((await report(world.admin.email, `from=${TO}&to=${FROM}`)).status).toBe(422)
  })
})

describe('who reads it', () => {
  it('admin, the PM and the organisation customers read it; testers, a USER and another customer get 404', async () => {
    for (const email of [
      world.admin.email,
      pm.email,
      world.customerA.email,
      world.customerAMember.email,
    ]) {
      expect((await report(email)).status, email).toBe(200)
    }
    const user = await prisma.user.create({
      data: {
        email: `user-${Date.now()}@test.local`,
        role: Role.USER,
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
        passwordHash: await hashPassword(PASSWORD),
      },
    })
    for (const email of [
      world.testerActive.email,
      world.testerOther.email,
      world.customerB.email,
      user.email,
    ]) {
      expect((await report(email)).status, email).toBe(404)
    }
  })

  it('repeat catchers are empty without testcase.read', async () => {
    const narrow = await prisma.user.create({
      data: {
        email: `narrow-${Date.now()}@test.local`,
        role: Role.SUB_ADMIN,
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
        passwordHash: await hashPassword(PASSWORD),
      },
    })
    const perm = await prisma.permission.findUniqueOrThrow({ where: { code: 'bug.read' } })
    await prisma.userPermission.create({ data: { userId: narrow.id, permissionId: perm.id } })
    const res = await report(narrow.email)
    expect(res.status).toBe(200)
    expect(res.body.data.repeatCatchers).toEqual([])
    expect(res.body.data.retest.rounds).toBe(3)
  })

  it('leak check: no emails, names, report text, AI text or ids of reports', async () => {
    const people = await prisma.user.findMany({
      select: { id: true, email: true, firstName: true, lastName: true },
    })
    const bugs = await prisma.bug.findMany({
      select: { id: true, reference: true, title: true, description: true },
    })
    for (const email of [world.admin.email, world.customerA.email]) {
      const json = JSON.stringify((await report(email)).body)
      for (const p of people) {
        for (const s of [p.id, p.email, p.firstName, p.lastName])
          if (s) expect(json, s).not.toContain(s)
      }
      for (const b of bugs)
        for (const s of [b.id, b.reference, b.title, b.description])
          expect(json, s).not.toContain(s)
      expect(json).not.toContain('AI TEXT SECRET')
      expect(json).not.toContain('AI CAUSE SECRET')
      expect(json).not.toContain('Works as designed')
    }
    expect(fixtureA.bugIds).toHaveLength(8)
  })
})
