import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as NotificationsService from '../../../src/modules/notifications/notifications.service.js'

const sent = vi.hoisted(() => [] as { to: string; subject: string; text: string }[])
vi.mock('../../../src/lib/mailer.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sendMail: vi.fn((message: { to: string; subject: string; text: string }) => {
    sent.push({ to: message.to, subject: message.subject, text: message.text })
    return Promise.resolve()
  }),
}))
// A switch to make the notification write fail (R6: the decision must still commit).
const failing = vi.hoisted(() => ({ on: false }))
vi.mock('../../../src/modules/notifications/notifications.service.js', async (importOriginal) => {
  const real = await importOriginal<typeof NotificationsService>()
  return {
    ...real,
    createNotifications: vi.fn((...args: Parameters<typeof real.createNotifications>) =>
      failing.on
        ? Promise.reject(new Error('forced notification failure'))
        : real.createNotifications(...args),
    ),
  }
})

import { BugStatus, NotificationType } from '@prisma/client'
import { prisma } from '../../../src/lib/prisma.js'
import { deliverTriage, runEvents } from '../../../src/modules/triage/notify/index.js'
import { handleBugStatusChanged } from '../../../src/modules/triage/lifecycle/hooks.js'
import { scheduleRun } from '../../../src/modules/triage/lifecycle/runs.js'
import { attachReport, withProjectLock } from '../../../src/modules/triage/triage.service.js'
import { resetDatabase, seedWorld, type World } from '../../helpers/fixtures.js'
import { Client } from '../../helpers/client.js'
import { makeBug, makeIssue, makeManagerOfA } from '../../helpers/triage-fixtures.js'

/**
 * Triage notifications (PHASE_4_DESIGN §4.4): the exact recipients of every
 * event, rules R1–R5, testers never, the information request as a comment
 * notification, 6a vs 7, and a failing notifier never undoing a decision.
 * Cast on project A: the PM, the org owner (customerA), an org member
 * (customerAMember), the assignee (a platform sub-admin with bug.read and bug.triage, not scoped to assigned
 * projects, so they can read the project's triage) and two testers.
 */

let w: World
let pm: { id: string; email: string }
let pmC: Client
let assignee: string

const decide = (c: Client, issueId: string, body: object) =>
  c.post(`/v1/triage/issues/${issueId}/decisions`, body)

async function eventually<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 5000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (ok(v) || Date.now() > end) return v
    await new Promise((r) => setTimeout(r, 50))
  }
}
/** Lets detached work started by the last call finish before asserting that nothing more arrived. */
const settle = () => new Promise((r) => setTimeout(r, 600))

const triageRows = (where: object = {}) =>
  prisma.notification.findMany({
    where: { type: NotificationType.TRIAGE, ...where },
    orderBy: { createdAt: 'asc' },
  })
const recipients = async (where: object = {}) =>
  (await triageRows(where)).map((n) => n.userId).sort()

async function issueWithAssignee(
  over: { severity?: 'CRITICAL'; status?: 'FIXED' | 'RETESTING' | 'CONFIRMED' } = {},
) {
  const { issueId, bug } = await makeIssue(w)
  await prisma.triageIssue.update({
    where: { id: issueId },
    data: { assigneeId: assignee, ...over },
  })
  return { issueId, bug }
}

beforeAll(async () => {
  await resetDatabase()
  w = await seedWorld()
  pm = await makeManagerOfA(w)
  pmC = await Client.signIn(pm.email)
  // Not w.subAdminFull: that one holds project.scope_to_assigned and is not on project A, so it cannot read A's triage
  // and (rightly) gets no TRIAGE notices about it; see "a recipient who cannot read …" below.
  const triager = await prisma.user.create({
    data: {
      email: 'subadmin-triager@test.local',
      role: 'SUB_ADMIN',
      status: 'ACTIVE',
      firstName: 'Tri',
      lastName: 'Test',
      countryCode: 'IN',
      passwordHash: 'x',
    },
  })
  const codes = await prisma.permission.findMany({
    where: { code: { in: ['bug.read', 'bug.triage'] } },
  })
  expect(codes).toHaveLength(2)
  await prisma.userPermission.createMany({
    data: codes.map((c) => ({ userId: triager.id, permissionId: c.id })),
  })
  assignee = triager.id
})

beforeEach(async () => {
  failing.on = false
  sent.length = 0
  await prisma.notification.deleteMany()
  await prisma.notificationPreference.deleteMany()
})

describe("each event reaches exactly the table's recipients; testers never", () => {
  it('1 critical: managers, org owners and the assignee (not the org member, not testers)', async () => {
    const { issueId } = await issueWithAssignee({ severity: 'CRITICAL' })
    const r = await deliverTriage({ kind: 'critical', issueId })
    expect(r.sent.sort()).toEqual([pm.id, w.customerA.id, assignee].sort())
    const rows = await triageRows()
    expect(rows.map((n) => n.userId).sort()).toEqual([pm.id, w.customerA.id, assignee].sort())
    expect(rows[0]!.link).toBe(`/app/triage/${issueId}`)
    expect(rows[0]!.metadata).toMatchObject({
      triageIssueId: issueId,
      projectId: w.projectA.id,
      event: 'critical',
      key: `critical:${issueId}:0`,
    })
  })

  it('1 critical: nothing while the effective severity and priority are not critical', async () => {
    const { issueId } = await issueWithAssignee()
    await prisma.triageIssue.update({
      where: { id: issueId },
      data: { severity: 'LOW', priority: 'P3' },
    })
    expect(await deliverTriage({ kind: 'critical', issueId })).toEqual({ sent: [], skipped: [] })
    await prisma.triageIssue.update({ where: { id: issueId }, data: { priority: 'P0' } })
    expect((await deliverTriage({ kind: 'critical', issueId })).sent).toContain(pm.id)
  })

  it('2 duplicates and 3 awaiting review: managers only', async () => {
    const { issueId } = await issueWithAssignee()
    expect(
      (await deliverTriage({ kind: 'duplicates', issueId, attached: 2, proposed: 0 })).sent,
    ).toEqual([pm.id])
    expect((await deliverTriage({ kind: 'awaitingReview', issueId })).sent).toEqual([pm.id])
    const review = (await triageRows({ userId: pm.id })).find(
      (n) => (n.metadata as { event: string }).event === 'awaitingReview',
    )!
    expect(review.link).toBe(`/app/triage?projectId=${w.projectA.id}`)
    expect(review.title).toMatch(/^Issues need a decision in /)
    expect(await deliverTriage({ kind: 'duplicates', issueId, attached: 0, proposed: 0 })).toEqual({
      sent: [],
      skipped: [],
    })
  })

  it('5 assigned: the assignee only', async () => {
    const { issueId } = await issueWithAssignee()
    const r = await deliverTriage({
      kind: 'assigned',
      issueId,
      assigneeId: w.customerAMember.id,
      actorId: pm.id,
    })
    expect(r.sent).toEqual([w.customerAMember.id])
    expect(await recipients()).toEqual([w.customerAMember.id])
  })

  it('6 retest failed: by report the assignee; by execution the assignee and managers', async () => {
    const a = await issueWithAssignee()
    expect(
      (await deliverTriage({ kind: 'retestFailed', issueId: a.issueId, via: 'report' })).sent,
    ).toEqual([assignee])
    const b = await issueWithAssignee()
    expect(
      (
        await deliverTriage({ kind: 'retestFailed', issueId: b.issueId, via: 'execution' })
      ).sent.sort(),
    ).toEqual([assignee, pm.id].sort())
  })

  it('7 reopened: by decision the assignee; by a new report the assignee and managers', async () => {
    const a = await issueWithAssignee()
    expect(
      (await deliverTriage({ kind: 'reopened', issueId: a.issueId, via: 'decision' })).sent,
    ).toEqual([assignee])
    const b = await issueWithAssignee()
    expect(
      (await deliverTriage({ kind: 'reopened', issueId: b.issueId, via: 'newReport' })).sent.sort(),
    ).toEqual([assignee, pm.id].sort())
  })

  it("a recipient who cannot read the project's triage gets nothing (another customer, a sub-admin without permissions)", async () => {
    const bare = await prisma.user.create({
      data: {
        email: 'subadmin-bare@test.local',
        role: 'SUB_ADMIN',
        status: 'ACTIVE',
        firstName: 'Bare',
        lastName: 'Test',
        countryCode: 'IN',
        passwordHash: 'x',
      },
    })
    for (const outsider of [w.customerB.id, bare.id]) {
      const { issueId } = await makeIssue(w)
      await prisma.triageIssue.update({
        where: { id: issueId },
        data: { assigneeId: outsider, severity: 'CRITICAL' },
      })
      const assigned = await deliverTriage({
        kind: 'assigned',
        issueId,
        assigneeId: outsider,
        actorId: pm.id,
      })
      expect(assigned).toEqual({ sent: [], skipped: [{ userId: outsider, rule: 'access' }] })
      const critical = await deliverTriage({ kind: 'critical', issueId })
      expect(critical.sent.sort()).toEqual([pm.id, w.customerA.id].sort())
      expect(critical.skipped).toContainEqual({ userId: outsider, rule: 'access' })
    }
    expect(await triageRows({ userId: { in: [w.customerB.id, bare.id] } })).toEqual([])
  })

  it('a tester in a recipient slot (assignee, or listed as a manager) gets nothing', async () => {
    const { issueId } = await makeIssue(w)
    await prisma.triageIssue.update({
      where: { id: issueId },
      data: { assigneeId: w.testerActive.id, severity: 'CRITICAL' },
    })
    await prisma.managerAssignment.create({
      data: { managerId: w.testerInvited.id, projectId: w.projectA.id },
    })
    try {
      const r = await deliverTriage({ kind: 'critical', issueId })
      expect(r.skipped).toEqual(
        expect.arrayContaining([
          { userId: w.testerActive.id, rule: 'role' },
          { userId: w.testerInvited.id, rule: 'role' },
        ]),
      )
      await deliverTriage({
        kind: 'assigned',
        issueId,
        assigneeId: w.testerActive.id,
        actorId: pm.id,
      })
      await deliverTriage({ kind: 'reopened', issueId, via: 'newReport' })
      expect(await recipients({ userId: { in: [w.testerActive.id, w.testerInvited.id] } })).toEqual(
        [],
      )
      expect(await recipients()).toEqual(expect.arrayContaining([pm.id, w.customerA.id]))
    } finally {
      await prisma.managerAssignment.deleteMany({ where: { managerId: w.testerInvited.id } })
    }
  })
})

describe('rules', () => {
  it('R1: the actor is never told about their own act', async () => {
    const { issueId } = await issueWithAssignee({ severity: 'CRITICAL' })
    const r = await deliverTriage({ kind: 'critical', issueId, actorId: pm.id })
    expect(r.skipped).toEqual([{ userId: pm.id, rule: 'R1' }])
    expect(await recipients()).toEqual([w.customerA.id, assignee].sort())
  })

  it('R2: a second duplicate while unread gives no row; after reading it, one more', async () => {
    const { issueId } = await issueWithAssignee()
    await deliverTriage({ kind: 'duplicates', issueId, attached: 1, proposed: 0 })
    const again = await deliverTriage({ kind: 'duplicates', issueId, attached: 1, proposed: 0 })
    expect(again.skipped).toEqual([{ userId: pm.id, rule: 'R2' }])
    expect(await triageRows()).toHaveLength(1)
    const [row] = await triageRows()
    expect((await pmC.post(`/v1/notifications/${row!.id}/read`)).status).toBe(200)
    expect(
      (await deliverTriage({ kind: 'duplicates', issueId, attached: 1, proposed: 0 })).sent,
    ).toEqual([pm.id])
    expect(await triageRows()).toHaveLength(2)
  })

  it('R3: critical is once per issue even after reading; after the issue came back, once more', async () => {
    const { issueId, bug } = await issueWithAssignee({ severity: 'CRITICAL' })
    await deliverTriage({ kind: 'critical', issueId })
    await prisma.notification.updateMany({ data: { readAt: new Date() } })
    const again = await deliverTriage({ kind: 'critical', issueId })
    expect(again.sent).toEqual([])
    expect(again.skipped.map((s) => s.rule)).toEqual(['R3', 'R3', 'R3'])
    expect(await triageRows({ userId: pm.id })).toHaveLength(1)

    await prisma.triageRecurrence.create({
      data: {
        projectId: w.projectA.id,
        issueId,
        bugId: bug.id,
        kind: 'RECURRED_AFTER_FIX',
        previousStatus: 'VERIFIED',
      },
    })
    expect((await deliverTriage({ kind: 'critical', issueId })).sent).toContain(pm.id)
    expect(await triageRows({ userId: pm.id })).toHaveLength(2)
  })

  it('R4: at 10 unread on the project the 11th is skipped; critical and assigned still arrive; other projects do not count', async () => {
    const filler = (projectId: string, i: number) => ({
      userId: pm.id,
      type: NotificationType.TRIAGE,
      title: `filler ${i}`,
      metadata: {
        triageIssueId: `x${i}`,
        projectId,
        event: 'duplicates',
        key: `dup:x${i}:${projectId}`,
      },
    })
    await prisma.notification.createMany({
      data: Array.from({ length: 10 }, (_, i) => filler(w.projectB.id, i)),
    })
    const { issueId } = await issueWithAssignee({ severity: 'CRITICAL' })
    expect(
      (await deliverTriage({ kind: 'duplicates', issueId, attached: 1, proposed: 0 })).sent,
    ).toEqual([pm.id])

    await prisma.notification.deleteMany()
    await prisma.notification.createMany({
      data: Array.from({ length: 10 }, (_, i) => filler(w.projectA.id, i)),
    })
    const capped = await deliverTriage({ kind: 'duplicates', issueId, attached: 1, proposed: 0 })
    expect(capped.skipped).toEqual([{ userId: pm.id, rule: 'R4' }])
    expect(
      (await deliverTriage({ kind: 'reopened', issueId, via: 'newReport' })).skipped,
    ).toContainEqual({ userId: pm.id, rule: 'R4' })
    expect((await deliverTriage({ kind: 'critical', issueId })).sent).toContain(pm.id)
    expect(
      (await deliverTriage({ kind: 'assigned', issueId, assigneeId: pm.id, actorId: assignee }))
        .sent,
    ).toEqual([pm.id])
    expect(await triageRows({ userId: pm.id })).toHaveLength(12)
  })

  it('email: the button names where the link goes (bug triage for a review, else the issue)', async () => {
    const { issueId } = await issueWithAssignee()
    sent.length = 0
    await deliverTriage({ kind: 'awaitingReview', issueId })
    await eventually(
      () => Promise.resolve(sent.length),
      (n) => n > 0,
    )
    expect(sent[0]!.subject).toBe('Issues need a decision in Project A')
    expect(sent[0]!.text).toContain('Open bug triage')
    expect(sent[0]!.text).not.toContain('Open the issue')

    sent.length = 0
    await deliverTriage({ kind: 'duplicates', issueId, attached: 1, proposed: 0 })
    await eventually(
      () => Promise.resolve(sent.length),
      (n) => n > 0,
    )
    expect(sent[0]!.text).toContain('Open the issue')
  })

  it('R5: in-app off writes no row (email follows its own choice); email off writes a row and sends no mail', async () => {
    const { issueId } = await issueWithAssignee()
    await deliverTriage({ kind: 'duplicates', issueId, attached: 1, proposed: 0 })
    await eventually(
      () => Promise.resolve(sent.length),
      (n) => n > 0,
    )
    expect(sent.map((m) => m.to)).toEqual([pm.email])

    await prisma.notification.deleteMany()
    sent.length = 0
    await prisma.notificationPreference.create({
      data: { userId: pm.id, type: NotificationType.TRIAGE, inApp: false, email: true },
    })
    await deliverTriage({ kind: 'duplicates', issueId, attached: 1, proposed: 0 })
    expect(await triageRows()).toHaveLength(0)
    await eventually(
      () => Promise.resolve(sent.length),
      (n) => n > 0,
    )
    expect(sent.map((m) => m.to)).toEqual([pm.email])

    await prisma.notificationPreference.update({
      where: { userId_type: { userId: pm.id, type: NotificationType.TRIAGE } },
      data: { inApp: true, email: false },
    })
    sent.length = 0
    await deliverTriage({ kind: 'duplicates', issueId, attached: 1, proposed: 0 })
    expect(await triageRows()).toHaveLength(1)
    await settle()
    expect(sent).toEqual([])
  })

  it('the TRIAGE type is in the existing preferences list and can be muted there', async () => {
    const prefs = await pmC.get('/v1/notifications/preferences')
    expect(prefs.body.data.types).toContainEqual({
      type: 'TRIAGE',
      essential: false,
      inApp: true,
      email: true,
    })
    const res = await pmC.patch('/v1/notifications/preferences', {
      types: [{ type: 'TRIAGE', inApp: false, email: false }],
    })
    expect(res.status).toBe(200)
    expect(
      await prisma.notificationPreference.findFirst({ where: { userId: pm.id, type: 'TRIAGE' } }),
    ).toMatchObject({ inApp: false, email: false })
  })
})

describe('call sites', () => {
  it('ASSIGN to a new person tells them; assigning the same person again does not', async () => {
    const { issueId } = await makeIssue(w)
    expect((await decide(pmC, issueId, { action: 'ASSIGN', assigneeId: assignee })).status).toBe(
      200,
    )
    const rows = await eventually(
      () => triageRows({ userId: assignee }),
      (r) => r.length > 0,
    )
    expect(rows.map((n) => (n.metadata as { key: string }).key)).toEqual([
      `assigned:${issueId}:${assignee}`,
    ])
    await prisma.notification.updateMany({ data: { readAt: new Date() } })
    expect((await decide(pmC, issueId, { action: 'ASSIGN', assigneeId: assignee })).status).toBe(
      200,
    )
    expect((await decide(pmC, issueId, { action: 'ASSIGN', assigneeId: null })).status).toBe(200)
    await settle()
    expect(await triageRows({ userId: assignee })).toHaveLength(1)
  })

  it('SET_SEVERITY CRITICAL tells owners and the assignee, not the PM who set it', async () => {
    const { issueId } = await issueWithAssignee()
    expect(
      (await decide(pmC, issueId, { action: 'SET_SEVERITY', severity: 'CRITICAL' })).status,
    ).toBe(200)
    expect(
      await eventually(
        () => recipients(),
        (r) => r.length >= 2,
      ),
    ).toEqual([w.customerA.id, assignee].sort())
    await settle()
    expect(await recipients()).toEqual([w.customerA.id, assignee].sort())
  })

  it("event 4: REQUEST_INFO is the reporter's comment notification with a clearer title, and no TRIAGE", async () => {
    const { issueId, bug } = await makeIssue(w)
    const res = await decide(pmC, issueId, {
      action: 'REQUEST_INFO',
      note: 'Which browser was it?',
    })
    expect(res.status).toBe(200)
    const msgs = await prisma.notification.findMany({
      where: { type: NotificationType.MESSAGE_RECEIVED, userId: w.testerActive.id },
    })
    expect(msgs.map((m) => m.title)).toEqual([`More information requested on ${bug.reference}`])
    expect(msgs[0]!.link).toBe(`/app/bugs/${bug.id}`)
    await settle()
    expect(await triageRows()).toHaveLength(0)

    // A plain comment keeps the old title.
    await prisma.notification.deleteMany()
    expect(
      (await pmC.post(`/v1/bugs/${bug.id}/comments`, { body: 'Thanks', isInternal: false })).status,
    ).toBe(201)
    const plain = await prisma.notification.findMany({
      where: { type: NotificationType.MESSAGE_RECEIVED, userId: w.testerActive.id },
    })
    expect(plain.map((m) => m.title)).toEqual([`New comment on ${bug.reference}`])
  })

  it('6a vs 7: a reporter reopening during RETESTING sends exactly one TRIAGE (retest failed) to the assignee', async () => {
    const { issueId, bug } = await issueWithAssignee({ status: 'RETESTING' })
    await prisma.bug.update({ where: { id: bug.id }, data: { status: BugStatus.REOPENED } })
    await handleBugStatusChanged(bug.id, BugStatus.FIXED, BugStatus.REOPENED, w.testerActive.id)
    await eventually(
      () => triageRows(),
      (r) => r.length > 0,
    )
    await settle()
    const rows = await triageRows()
    expect(rows.map((n) => [n.userId, (n.metadata as { event: string }).event])).toEqual([
      [assignee, 'retestFailed'],
    ])
    expect((await prisma.triageIssue.findUniqueOrThrow({ where: { id: issueId } })).status).toBe(
      'REOPENED',
    )
  })

  it('a report reopened after VERIFIED is event 7 for the assignee', async () => {
    const { bug } = await issueWithAssignee()
    await prisma.triageIssue.updateMany({
      where: { reports: { some: { bugId: bug.id } } },
      data: { status: 'VERIFIED' },
    })
    await handleBugStatusChanged(bug.id, BugStatus.VERIFIED, BugStatus.REOPENED, w.testerActive.id)
    await eventually(
      () => triageRows(),
      (r) => r.length > 0,
    )
    await settle()
    expect(
      (await triageRows()).map((n) => [n.userId, (n.metadata as { event: string }).event]),
    ).toEqual([[assignee, 'reopened']])
  })

  it('a human REOPEN sends exactly one TRIAGE (reopened) to the assignee', async () => {
    const { issueId } = await issueWithAssignee({ status: 'FIXED' })
    expect((await decide(pmC, issueId, { action: 'REOPEN', note: 'Still broken' })).status).toBe(
      200,
    )
    await eventually(
      () => triageRows(),
      (r) => r.length > 0,
    )
    await settle()
    expect(
      (await triageRows()).map((n) => [n.userId, (n.metadata as { event: string }).event]),
    ).toEqual([[assignee, 'reopened']])
  })

  it('a failing notification write leaves the decision committed', async () => {
    failing.on = true
    const { issueId } = await makeIssue(w)
    const res = await decide(pmC, issueId, { action: 'ASSIGN', assigneeId: assignee })
    expect(res.status).toBe(200)
    await settle()
    expect(
      (await prisma.triageIssue.findUniqueOrThrow({ where: { id: issueId } })).assigneeId,
    ).toBe(assignee)
    expect(await prisma.triageDecision.count({ where: { issueId, action: 'ASSIGN' } })).toBe(1)
    expect(await triageRows()).toHaveLength(0)
  })
})

describe('what a finished run sends (events 1, 2, 3, 7)', () => {
  const run = (
    issueId: string,
    kind: 'INGEST' | 'ANALYSE',
    status: 'DONE' | 'BLOCKED' | 'FAILED' = 'DONE',
    startedAt = new Date(),
  ) =>
    prisma.triageRun.create({
      data: { projectId: w.projectA.id, kind, issueId, status, startedAt, finishedAt: new Date() },
    })
  const kinds = (events: { kind: string }[]) => events.map((e) => e.kind).sort()

  it('the first finished analysis of a pipeline issue asks for review; later ones do not', async () => {
    const { issueId } = await makeIssue(w)
    const first = await run(issueId, 'ANALYSE', 'BLOCKED')
    expect(kinds(await runEvents(first.id))).toEqual(['awaitingReview', 'critical'])
    const second = await run(issueId, 'ANALYSE')
    expect(kinds(await runEvents(second.id))).toEqual(['critical'])
  })

  it('wired into the pipeline: a new report, once placed and analysed, asks the PM for review', async () => {
    const bug = await makeBug(w, { title: 'Pipeline report' })
    await scheduleRun('INGEST', {
      projectId: w.projectA.id,
      bugId: bug.id,
      requestedById: w.testerActive.id,
    })
    const rows = await eventually(
      () => triageRows({ userId: pm.id }),
      (r) => r.some((n) => (n.metadata as { event: string }).event === 'awaitingReview'),
      10_000,
    )
    expect(
      rows.find((n) => (n.metadata as { event: string }).event === 'awaitingReview')!.link,
    ).toBe(`/app/triage?projectId=${w.projectA.id}`)
    expect(await triageRows({ userId: w.testerActive.id })).toHaveLength(0)
  })

  it('a failed run sends nothing; an issue a person created is not "awaiting review"', async () => {
    const { issueId } = await makeIssue(w)
    expect(await runEvents((await run(issueId, 'ANALYSE', 'FAILED')).id)).toEqual([])
    await prisma.triageIssue.update({ where: { id: issueId }, data: { createdById: pm.id } })
    expect(kinds(await runEvents((await run(issueId, 'ANALYSE')).id))).toEqual(['critical'])
  })

  it('an INGEST that attached an exact duplicate and reopened the issue: duplicates + reopened by a new report', async () => {
    const { issueId } = await makeIssue(w)
    const r = await run(issueId, 'INGEST')
    const events = await runEvents(r.id, {
      issueId,
      created: false,
      attached: true,
      reopened: true,
    })
    expect(events).toContainEqual({ kind: 'duplicates', issueId, attached: 1, proposed: 0 })
    expect(events).toContainEqual({ kind: 'reopened', issueId, via: 'newReport' })
    expect(events.some((e) => e.kind === 'awaitingReview')).toBe(false)
  })

  it('the person who ran triage is not told about their own run; reports the AI merged in are announced on the issue they joined', async () => {
    const { issueId, bug } = await makeIssue(w)
    await prisma.triageIssue.update({ where: { id: issueId }, data: { severity: 'CRITICAL' } })
    const startedAt = new Date(Date.now() - 1000)
    // During the run the AI merged another lone report (its issue becomes MERGED) into this issue.
    const other = await makeIssue(w)
    const match = await prisma.triageMatch.create({
      data: {
        projectId: w.projectA.id,
        bugId: other.bug.id,
        candidateBugId: bug.id,
        kind: 'LIKELY_DUPLICATE',
        method: 'AI',
        confidence: 90,
        signals: [],
        explanation: 'Same defect.',
        state: 'ACCEPTED',
        decidedAt: new Date(),
      },
    })
    await withProjectLock(w.projectA.id, (tx) =>
      attachReport(tx, other.bug.id, issueId, { source: 'SYSTEM', matchId: match.id }),
    )
    for (const runIssue of [issueId, other.issueId]) {
      const r = await prisma.triageRun.create({
        data: {
          projectId: w.projectA.id,
          kind: 'ANALYSE',
          issueId: runIssue,
          status: 'DONE',
          startedAt,
          finishedAt: new Date(),
          requestedById: pm.id,
        },
      })
      const events = await runEvents(r.id)
      expect(events).toContainEqual({
        kind: 'duplicates',
        issueId,
        attached: 1,
        proposed: 0,
        actorId: pm.id,
      })
      const critical = events.find((e) => e.kind === 'critical')!
      expect(critical).toEqual({ kind: 'critical', issueId, actorId: pm.id })
    }
    const d = await deliverTriage({ kind: 'critical', issueId, actorId: pm.id })
    expect(d.skipped).toContainEqual({ userId: pm.id, rule: 'R1' })
    expect(d.sent).toContain(w.customerA.id)
  })

  it('new PROPOSED likely duplicates since the run started count; older or decided ones do not', async () => {
    const { issueId, bug } = await makeIssue(w)
    const other = await makeBug(w)
    const older = await makeBug(w)
    const startedAt = new Date()
    await prisma.triageMatch.create({
      data: {
        projectId: w.projectA.id,
        bugId: older.id,
        candidateBugId: bug.id,
        kind: 'LIKELY_DUPLICATE',
        method: 'SYSTEM',
        confidence: 70,
        signals: [],
        explanation: 'old',
        createdAt: new Date(startedAt.getTime() - 60_000),
      },
    })
    await prisma.triageMatch.create({
      data: {
        projectId: w.projectA.id,
        bugId: other.id,
        candidateBugId: bug.id,
        kind: 'LIKELY_DUPLICATE',
        method: 'AI',
        confidence: 70,
        signals: [],
        explanation: 'new',
      },
    })
    const r = await run(issueId, 'ANALYSE', 'DONE', startedAt)
    expect(await runEvents(r.id)).toContainEqual({
      kind: 'duplicates',
      issueId,
      attached: 0,
      proposed: 1,
    })
    await prisma.triageMatch.updateMany({ where: { bugId: other.id }, data: { state: 'REJECTED' } })
    expect((await runEvents(r.id)).some((e) => e.kind === 'duplicates')).toBe(false)
  })
})
