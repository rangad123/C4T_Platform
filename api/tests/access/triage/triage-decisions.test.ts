import { beforeAll, describe, expect, it } from 'vitest'
import { Prisma } from '@prisma/client'
import { prisma } from '../../../src/lib/prisma.js'
import {
  attachReport,
  createIssueForReport,
  withProjectLock,
} from '../../../src/modules/triage/triage.service.js'
import { resetDatabase, seedWorld, type World } from '../../helpers/fixtures.js'
import { Client } from '../../helpers/client.js'
import {
  makeBug,
  makeIssue,
  makeManagerOfA,
  makeRecommendation,
} from '../../helpers/triage-fixtures.js'

/**
 * Triage decisions: membership rules, persisted history, traceable
 * recommendations, recurrence, and that the original reports stay intact.
 */

let world: World
let manager: Client
let customer: Client

const decide = (c: Client, issueId: string, body: object) =>
  c.post(`/v1/triage/issues/${issueId}/decisions`, body)

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  manager = await Client.signIn((await makeManagerOfA(world)).email)
  customer = await Client.signIn('customer-a@test.local')
})

describe('a report is in at most one issue', () => {
  it('linking a report that is in another issue moves it; it is never in both', async () => {
    const one = await makeIssue(world)
    const two = await makeIssue(world)
    const res = await decide(manager, one.issueId, { action: 'LINK_REPORT', bugId: two.bug.id })
    expect(res.status).toBe(200)
    expect(res.body.data.reports.map((r: { bugId: string }) => r.bugId).sort()).toEqual(
      [one.bug.id, two.bug.id].sort(),
    )
    const rows = await prisma.triageIssueReport.findMany({ where: { bugId: two.bug.id } })
    expect(rows).toHaveLength(1)
    expect(rows[0]!.issueId).toBe(one.issueId)
    // The emptied issue is closed as merged into where its report went, with a reason.
    const old = await prisma.triageIssue.findUniqueOrThrow({ where: { id: two.issueId } })
    expect(old).toMatchObject({ status: 'MERGED', mergedIntoId: one.issueId })
  })

  it('the database refuses a second membership row for the same report', async () => {
    const one = await makeIssue(world)
    const two = await makeIssue(world)
    await expect(
      prisma.triageIssueReport.create({
        data: {
          issueId: two.issueId,
          bugId: one.bug.id,
          projectId: world.projectA.id,
          source: 'SYSTEM',
        },
      }),
    ).rejects.toSatisfy(
      (e) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002',
    )
  })

  it('two concurrent placements of one report leave exactly one membership', async () => {
    const bug = await makeBug(world)
    const settled = await Promise.allSettled([
      withProjectLock(bug.projectId, (tx) =>
        createIssueForReport(tx, bug.id, { source: 'SYSTEM' }),
      ),
      withProjectLock(bug.projectId, (tx) =>
        createIssueForReport(tx, bug.id, { source: 'SYSTEM' }),
      ),
    ])
    expect(settled.every((s) => s.status === 'fulfilled')).toBe(true)
    expect(await prisma.triageIssueReport.count({ where: { bugId: bug.id } })).toBe(1)
  })

  it("linking a report already in this issue is 409; another project's report is 409", async () => {
    const one = await makeIssue(world)
    const same = await decide(manager, one.issueId, { action: 'LINK_REPORT', bugId: one.bug.id })
    expect(same.status).toBe(409)
    expect(same.body.error.message).toMatch(/already in this issue/)

    const foreign = await makeBug(world, { project: 'B' })
    const cross = await decide(manager, one.issueId, { action: 'LINK_REPORT', bugId: foreign.id })
    expect(cross.status).toBe(409)
    expect(await prisma.triageIssueReport.count({ where: { bugId: foreign.id } })).toBe(0)

    // The system helper enforces the same rule.
    await expect(
      withProjectLock(world.projectA.id, (tx) =>
        attachReport(tx, foreign.id, one.issueId, { source: 'SYSTEM' }),
      ),
    ).rejects.toMatchObject({ statusCode: 409 })
  })
})

describe('separating a report', () => {
  it('moves it to a new issue, needs a reason, and marks the pair REJECTED so it is never re-proposed', async () => {
    const one = await makeIssue(world)
    const older = one.bug
    const newer = await makeBug(world)
    await withProjectLock(world.projectA.id, (tx) =>
      attachReport(tx, newer.id, one.issueId, { source: 'SYSTEM', note: 'exact match' }),
    )

    const noReason = await decide(manager, one.issueId, {
      action: 'SEPARATE_REPORT',
      bugId: newer.id,
    })
    expect(noReason.status).toBe(422)

    const res = await decide(manager, one.issueId, {
      action: 'SEPARATE_REPORT',
      bugId: newer.id,
      note: 'Different screen',
    })
    expect(res.status).toBe(200)
    expect(res.body.data.reports.map((r: { bugId: string }) => r.bugId)).toEqual([older.id])

    const moved = await prisma.triageIssueReport.findUniqueOrThrow({ where: { bugId: newer.id } })
    expect(moved.issueId).not.toBe(one.issueId)
    const pair = await prisma.triageMatch.findUniqueOrThrow({
      where: { bugId_candidateBugId: { bugId: newer.id, candidateBugId: older.id } },
    })
    expect(pair.state).toBe('REJECTED')
    expect(
      await prisma.triageMatch.count({ where: { bugId: older.id, candidateBugId: newer.id } }),
    ).toBe(0)

    const history = await prisma.triageDecision.findMany({
      where: { issueId: one.issueId },
      orderBy: { createdAt: 'asc' },
    })
    expect(history.map((h) => h.action)).toEqual(['CREATE_ISSUE', 'LINK_REPORT', 'SEPARATE_REPORT'])
    expect(history[1]).toMatchObject({ source: 'SYSTEM', actorId: null, note: 'exact match' })
    expect(history[2]).toMatchObject({
      source: 'HUMAN',
      actorId: manager.userId,
      note: 'Different screen',
    })
  })

  it('separating the only report is 409', async () => {
    const one = await makeIssue(world)
    const res = await decide(manager, one.issueId, {
      action: 'SEPARATE_REPORT',
      bugId: one.bug.id,
      note: 'x',
    })
    expect(res.status).toBe(409)
  })
})

describe('recommendations are traceable and only a person applies them', () => {
  it('accepting a severity recommendation copies it, records who and which row; a second accept is 409', async () => {
    const { issueId } = await makeIssue(world)
    const rec = await makeRecommendation(issueId, world.projectA.id, 'SEVERITY', {
      severity: 'CRITICAL',
    })
    // Stored but not applied.
    expect(
      (await prisma.triageIssue.findUniqueOrThrow({ where: { id: issueId } })).severity,
    ).toBeNull()

    const byCustomer = await decide(customer, issueId, {
      action: 'ACCEPT_RECOMMENDATION',
      recommendationId: rec.id,
    })
    expect(byCustomer.status).toBe(403)

    const ok = await decide(manager, issueId, {
      action: 'ACCEPT_RECOMMENDATION',
      recommendationId: rec.id,
    })
    expect(ok.status).toBe(200)
    expect(ok.body.data.issue.severity).toBe('CRITICAL')
    const latest = ok.body.data.recommendations.latest[0]
    expect(latest).toMatchObject({
      id: rec.id,
      state: 'ACCEPTED',
      model: 'fake/model',
      decidedById: manager.userId,
    })
    expect(latest.runId).toBe(rec.runId)
    const decision = await prisma.triageDecision.findFirstOrThrow({
      where: { issueId, action: 'ACCEPT_RECOMMENDATION' },
    })
    expect(decision).toMatchObject({
      recommendationId: rec.id,
      actorId: manager.userId,
      source: 'HUMAN',
    })

    const again = await decide(manager, issueId, {
      action: 'ACCEPT_RECOMMENDATION',
      recommendationId: rec.id,
    })
    expect(again.status).toBe(409)
  })

  it('a manager accepts a root cause; rejecting leaves the issue unchanged', async () => {
    const { issueId } = await makeIssue(world)
    const cause = await makeRecommendation(issueId, world.projectA.id, 'ROOT_CAUSE', {
      hypothesis: 'Token expiry',
    })
    const summary = await makeRecommendation(issueId, world.projectA.id, 'SUMMARY', {
      text: 'AI summary',
    })
    expect(
      (
        await decide(manager, issueId, {
          action: 'ACCEPT_RECOMMENDATION',
          recommendationId: cause.id,
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await decide(manager, issueId, {
          action: 'REJECT_RECOMMENDATION',
          recommendationId: summary.id,
        })
      ).status,
    ).toBe(200)
    const issue = await prisma.triageIssue.findUniqueOrThrow({ where: { id: issueId } })
    expect(issue.rootCause).toBe('Token expiry')
    expect(issue.summary).toBeNull()
  })

  it("another issue's recommendation cannot be accepted here", async () => {
    const a = await makeIssue(world)
    const b = await makeIssue(world)
    const rec = await makeRecommendation(b.issueId, world.projectA.id, 'SUMMARY', { text: 'x' })
    const res = await decide(manager, a.issueId, {
      action: 'ACCEPT_RECOMMENDATION',
      recommendationId: rec.id,
    })
    expect(res.status).toBe(404)
  })
})

describe('status lifecycle', () => {
  it('illegal transitions are 409 with the moves that are possible', async () => {
    const { issueId } = await makeIssue(world)
    const res = await decide(customer, issueId, { action: 'SEND_RETEST' })
    expect(res.status).toBe(409)
    expect(res.body.error.message).toMatch(/NEW.*RETESTING.*CONFIRMED/)
  })

  it('NOT_A_BUG needs a reason; REOPEN after fix records a recurrence', async () => {
    const { issueId, bug } = await makeIssue(world)
    expect((await decide(customer, issueId, { action: 'NOT_A_BUG' })).status).toBe(422)
    for (const action of ['CONFIRM', 'MARK_FIXED', 'REOPEN']) {
      expect((await decide(customer, issueId, { action })).status, action).toBe(200)
    }
    const rec = await prisma.triageRecurrence.findMany({ where: { issueId } })
    expect(rec).toMatchObject([{ bugId: bug.id, kind: 'REOPENED', previousStatus: 'FIXED' }])
  })

  it('assigning a confirmed issue starts it; an outsider cannot be assigned', async () => {
    const { issueId } = await makeIssue(world)
    await decide(customer, issueId, { action: 'CONFIRM' })
    const outsider = await decide(manager, issueId, {
      action: 'ASSIGN',
      assigneeId: world.customerB.id,
    })
    expect(outsider.status).toBe(422)
    const ok = await decide(manager, issueId, {
      action: 'ASSIGN',
      assigneeId: world.customerAMember.id,
    })
    expect(ok.status).toBe(200)
    expect(ok.body.data.issue.status).toBe('IN_PROGRESS')
    expect(ok.body.data.issue.assignee.id).toBe(world.customerAMember.id)
  })

  it('merging moves every report and closes the source', async () => {
    const a = await makeIssue(world)
    const b = await makeIssue(world)
    const res = await decide(manager, b.issueId, { action: 'MERGE_ISSUE', intoIssueId: a.issueId })
    expect(res.status).toBe(200)
    expect(res.body.data.issue).toMatchObject({ status: 'MERGED', mergedIntoId: a.issueId })
    expect(
      (await prisma.triageIssueReport.findUniqueOrThrow({ where: { bugId: b.bug.id } })).issueId,
    ).toBe(a.issueId)
    expect((await decide(manager, b.issueId, { action: 'CONFIRM' })).status).toBe(409)
  })
})

describe('original reports stay intact', () => {
  it('request-info posts a normal comment to the reporter and the bug itself is unchanged', async () => {
    const { issueId, bug } = await makeIssue(world)
    const before = await prisma.bug.findUniqueOrThrow({ where: { id: bug.id } })
    const res = await decide(manager, issueId, {
      action: 'REQUEST_INFO',
      note: 'Which browser was it?',
    })
    expect(res.status).toBe(200)
    expect(res.body.data.issue.status).toBe('NEEDS_INFO')
    const comments = await prisma.bugComment.findMany({ where: { bugId: bug.id } })
    expect(comments).toMatchObject([{ body: 'Which browser was it?', isInternal: false }])
    await decide(manager, issueId, { action: 'EDIT', title: 'Renamed issue', summary: 'Mine' })
    const after = await prisma.bug.findUniqueOrThrow({ where: { id: bug.id } })
    expect({ ...after, updatedAt: null }).toEqual({ ...before, updatedAt: null })
    // The reporter reads the comment through the existing bug API.
    const reporter = await Client.signIn('tester-active@test.local')
    const page = await reporter.get(`/v1/bugs/${bug.id}`)
    expect(page.status).toBe(200)
    expect(page.body.data.title).toBe(before.title)
  })

  it('link as duplicate moves the bug through the bug workflow (history kept)', async () => {
    const one = await makeIssue(world)
    const dup = await makeBug(world)
    const res = await decide(manager, one.issueId, {
      action: 'LINK_REPORT',
      bugId: dup.id,
      markDuplicate: true,
    })
    expect(res.status).toBe(200)
    const bug = await prisma.bug.findUniqueOrThrow({
      where: { id: dup.id },
      include: { statusHistory: true },
    })
    expect(bug).toMatchObject({ status: 'DUPLICATE', duplicateOfId: one.bug.id, title: dup.title })
    expect(bug.statusHistory.map((h) => h.toStatus)).toContain('DUPLICATE')
  })

  it('a report older than every member is marked a duplicate of a member, never of itself', async () => {
    const one = await makeIssue(world)
    const older = await makeBug(world, { createdAt: new Date(Date.now() - 30 * 86_400_000) })
    const res = await decide(manager, one.issueId, {
      action: 'LINK_REPORT',
      bugId: older.id,
      markDuplicate: true,
    })
    expect(res.status).toBe(200)
    const bug = await prisma.bug.findUniqueOrThrow({ where: { id: older.id } })
    expect(bug).toMatchObject({ status: 'DUPLICATE', duplicateOfId: one.bug.id })
    const decision = await prisma.triageDecision.findFirstOrThrow({
      where: { issueId: one.issueId, action: 'LINK_REPORT', bugId: older.id },
    })
    expect(decision).toMatchObject({ source: 'HUMAN', actorId: manager.userId })
  })

  it('link as duplicate is one step: when the link is refused the bug does not move', async () => {
    const one = await makeIssue(world)
    const other = await makeIssue(world)
    const dup = await makeBug(world)
    // The issue was merged away after the caller loaded it: the link is refused inside the transaction.
    await prisma.triageIssue.update({
      where: { id: one.issueId },
      data: { status: 'MERGED', mergedIntoId: other.issueId },
    })
    const res = await decide(manager, one.issueId, {
      action: 'LINK_REPORT',
      bugId: dup.id,
      markDuplicate: true,
    })
    expect(res.status).toBe(409)
    const bug = await prisma.bug.findUniqueOrThrow({
      where: { id: dup.id },
      include: { statusHistory: true },
    })
    expect(bug.status).toBe('NEW')
    expect(bug.duplicateOfId).toBeNull()
    expect(bug.statusHistory).toHaveLength(0)
    expect(await prisma.triageIssueReport.findUnique({ where: { bugId: dup.id } })).toBeNull()
  })

  it('marking a report already in this issue as a duplicate is refused before the bug moves', async () => {
    const one = await makeIssue(world)
    const second = await makeBug(world)
    await withProjectLock(world.projectA.id, (tx) =>
      attachReport(tx, second.id, one.issueId, { source: 'SYSTEM' }),
    )
    const res = await decide(manager, one.issueId, {
      action: 'LINK_REPORT',
      bugId: second.id,
      markDuplicate: true,
    })
    expect(res.status).toBe(409)
    expect((await prisma.bug.findUniqueOrThrow({ where: { id: second.id } })).status).toBe('NEW')
  })

  it('a deleted report drops out of the issue view and counts', async () => {
    const one = await makeIssue(world)
    const extra = await makeBug(world)
    await withProjectLock(world.projectA.id, (tx) =>
      attachReport(tx, extra.id, one.issueId, { source: 'SYSTEM' }),
    )
    await prisma.bug.update({ where: { id: extra.id }, data: { deletedAt: new Date() } })
    const res = await customer.get(`/v1/triage/issues/${one.issueId}`)
    expect(res.body.data.reports.map((r: { bugId: string }) => r.bugId)).toEqual([one.bug.id])
    expect(res.body.data.issue.reportCount).toBe(1)
  })
})
