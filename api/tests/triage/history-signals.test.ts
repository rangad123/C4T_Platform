import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { BugStatus } from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import {
  historyContextFor,
  historySignals,
  loadHistory,
  projectHistory,
} from '../../src/modules/triage/history/index.js'
import {
  DAY,
  acceptedRootCause,
  bugHistory,
  daysAgo,
  decision,
  issue,
  match,
  recurrence,
  report,
  wipeTriage,
} from './history-helpers.js'

/**
 * Historical intelligence (PHASE_2_DESIGN.md §2, acceptance points 4 and 5):
 * each signal from the rows that support it, the thresholds at their edges,
 * and history that only ever adds and never writes.
 */

let world: World

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
}, 60_000)
afterAll(async () => {
  await prisma.$disconnect()
})
beforeEach(wipeTriage)

describe('recurring, reopened, returned after fix', () => {
  it('counts recurrences per kind with the latest date', async () => {
    const a = await report(world)
    const b = await report(world)
    const i = await issue(world, [a, b])
    await recurrence(i, a.id, 'RECURRED_AFTER_FIX', daysAgo(20))
    await recurrence(i, b.id, 'RECURRED_AFTER_FIX', daysAgo(10))
    const h = await loadHistory(i.id)
    expect(h.recurrences).toEqual([
      { kind: 'RECURRED_AFTER_FIX', count: 2, lastAt: daysAgoClose(h.recurrences[0]!.lastAt!, 10) },
    ])
  })

  it('counts a human REOPEN and a reopen from before triage existed as two events', async () => {
    const a = await report(world, { createdAt: daysAgo(400) })
    const i = await issue(world, [a])
    // Pre-triage: the bug's own workflow a year ago.
    await bugHistory(a.id, world.admin.id, BugStatus.FIXED, BugStatus.REOPENED, daysAgo(380))
    await decision(i, 'REOPEN', { actorId: world.subAdminFull.id, createdAt: daysAgo(2) })
    const h = await loadHistory(i.id)
    expect(h.reopened.map((r) => [r.via, r.byId])).toEqual([
      ['bugHistory', world.admin.id],
      ['decision', world.subAdminFull.id],
    ])
  })

  it('counts the rows one reopen writes (decision, recurrence, bug history) once', async () => {
    const a = await report(world)
    const i = await issue(world, [a])
    const t = daysAgo(3)
    await decision(i, 'REOPEN', { actorId: world.subAdminFull.id, createdAt: t })
    await recurrence(i, a.id, 'REOPENED', new Date(t.getTime() + 1000))
    await bugHistory(
      a.id,
      world.subAdminFull.id,
      BugStatus.FIXED,
      BugStatus.REOPENED,
      new Date(t.getTime() + 2000),
    )
    const h = await loadHistory(i.id)
    expect(h.reopened).toHaveLength(1)
    expect(h.reopened[0]).toMatchObject({
      via: 'decision',
      byId: world.subAdminFull.id,
      bugId: a.id,
    })
    expect((await historySignals(i.projectId, [i.id])).get(i.id)).toEqual({
      recurrenceCount: 1,
      reopenedCount: 1,
      returnedAfterFixCount: 1,
    })
  })

  it('a bug fixed and reopened 12 days later returned after fix, with daysToReturn', async () => {
    const a = await report(world, { createdAt: daysAgo(60) })
    const i = await issue(world, [a])
    await bugHistory(a.id, world.admin.id, BugStatus.IN_PROGRESS, BugStatus.FIXED, daysAgo(40))
    await bugHistory(a.id, world.admin.id, BugStatus.FIXED, BugStatus.VERIFIED, daysAgo(35))
    await bugHistory(
      a.id,
      world.testerActive.id,
      BugStatus.VERIFIED,
      BugStatus.REOPENED,
      daysAgo(28),
    )
    const h = await loadHistory(i.id)
    expect(h.returnedAfterFix).toHaveLength(1)
    expect(h.returnedAfterFix[0]).toMatchObject({ bugId: a.id, daysToReturn: 12 })
  })

  it('a reopen that did not follow a fix is not a return after fix', async () => {
    const a = await report(world)
    const i = await issue(world, [a])
    await bugHistory(a.id, world.admin.id, BugStatus.FIXED, BugStatus.CONFIRMED, daysAgo(5))
    await bugHistory(a.id, world.admin.id, BugStatus.CONFIRMED, BugStatus.REOPENED, daysAgo(4))
    const h = await loadHistory(i.id)
    expect(h.returnedAfterFix).toEqual([])
    expect(h.reopened).toHaveLength(1)
  })

  it('a new report recurring after MARK_FIXED returns with the days since that fix', async () => {
    const a = await report(world)
    const back = await report(world)
    const i = await issue(world, [a, back])
    await decision(i, 'MARK_FIXED', { actorId: world.subAdminFull.id, createdAt: daysAgo(9) })
    await recurrence(i, back.id, 'RECURRED_AFTER_FIX', daysAgo(4))
    const h = await loadHistory(i.id)
    expect(h.returnedAfterFix).toEqual([
      expect.objectContaining({ bugId: back.id, daysToReturn: 5 }),
    ])
  })

  it('a deleted member bug is excluded from every count', async () => {
    const a = await report(world)
    const gone = await report(world)
    const i = await issue(world, [a, gone])
    await recurrence(i, gone.id, 'RECURRED_AFTER_FIX')
    await bugHistory(gone.id, world.admin.id, BugStatus.FIXED, BugStatus.REOPENED, daysAgo(1))
    await prisma.bug.update({ where: { id: gone.id }, data: { deletedAt: new Date() } })
    const h = await loadHistory(i.id)
    expect(h.recurrences).toEqual([])
    expect(h.reopened).toEqual([])
    expect(h.returnedAfterFix).toEqual([])
  })

  it('a deleted report does not count towards an area', async () => {
    const a = await report(world, { components: ['Wallet'] })
    const i = await issue(world, [a])
    const gone = await report(world, { components: ['Wallet'] })
    await issue(world, [gone])
    await prisma.bug.update({ where: { id: gone.id }, data: { deletedAt: new Date() } })
    expect((await projectHistory(i.projectId)).areas).toEqual([])
  })
})

describe('previously reported and similar root causes', () => {
  it('via duplicateOfId to a report in another issue', async () => {
    const old = await report(world, { createdAt: daysAgo(200) })
    const oldIssue = await issue(world, [old], { status: 'CONFIRMED' })
    const dup = await report(world, { duplicateOfId: old.id })
    const i = await issue(world, [dup])
    const h = await loadHistory(i.id)
    expect(h.previouslyReported).toEqual([
      {
        issueId: oldIssue.id,
        reference: oldIssue.reference,
        status: 'CONFIRMED',
        via: 'duplicateOf',
        note: null,
      },
    ])
  })

  it('via a match to a VERIFIED or NOT_A_BUG issue, with the decision note; not to an open issue or by a rejected match', async () => {
    const verified = await report(world)
    const vIssue = await issue(world, [verified], { status: 'VERIFIED' })
    await decision(vIssue, 'VERIFY', { actorId: world.admin.id, note: 'Fixed in 2.3' })
    const notBug = await report(world)
    const nIssue = await issue(world, [notBug], { status: 'NOT_A_BUG' })
    await decision(nIssue, 'NOT_A_BUG', { actorId: world.admin.id, note: 'Works as designed' })
    const open = await report(world)
    await issue(world, [open], { status: 'NEW' })
    const rejected = await report(world)
    await issue(world, [rejected], { status: 'VERIFIED' })

    const mine = await report(world)
    const i = await issue(world, [mine])
    await match(i.projectId, mine.id, verified.id)
    await match(i.projectId, mine.id, notBug.id, { kind: 'LIKELY_DUPLICATE' })
    await match(i.projectId, mine.id, open.id)
    await match(i.projectId, mine.id, rejected.id, { state: 'REJECTED' })

    const h = await loadHistory(i.id)
    expect(h.previouslyReported.map((p) => [p.issueId, p.status, p.via, p.note]).sort()).toEqual(
      [
        [vIssue.id, 'VERIFIED', 'match', 'Fixed in 2.3'],
        [nIssue.id, 'NOT_A_BUG', 'match', 'Works as designed'],
      ].sort(),
    )
  })

  it('a match to a deleted report is not "reported before"', async () => {
    const v = await report(world)
    await issue(world, [v], { status: 'VERIFIED' })
    const mine = await report(world)
    const i = await issue(world, [mine])
    await match(i.projectId, mine.id, v.id)
    await prisma.bug.update({ where: { id: v.id }, data: { deletedAt: new Date() } })
    expect((await loadHistory(i.id)).previouslyReported).toEqual([])
  })

  it('an INDEPENDENT match is not "reported before"', async () => {
    const v = await report(world)
    await issue(world, [v], { status: 'VERIFIED' })
    const mine = await report(world)
    const i = await issue(world, [mine])
    await match(i.projectId, mine.id, v.id, { kind: 'INDEPENDENT' })
    expect((await loadHistory(i.id)).previouslyReported).toEqual([])
  })

  it("similar root cause by an accepted component equal to one of this issue's components", async () => {
    const old = await report(world, { createdAt: daysAgo(300) })
    const oldIssue = await issue(world, [old], {
      status: 'VERIFIED',
      lastReportedAt: daysAgo(300),
      rootCause: 'The cache is stale.',
    })
    await acceptedRootCause(oldIssue, 'Checkout Cache', world.subAdminFull.id)
    const other = await report(world)
    const otherIssue = await issue(world, [other], { rootCause: 'A timeout.' })
    await acceptedRootCause(otherIssue, 'Search', world.subAdminFull.id, 'A timeout.')

    const mine = await report(world, { components: ['  checkout cache '] })
    const i = await issue(world, [mine])
    const h = await loadHistory(i.id)
    expect(h.similarRootCauses).toEqual([
      expect.objectContaining({
        issueId: oldIssue.id,
        rootCause: 'The cache is stale.',
        component: 'Checkout Cache',
        acceptedById: world.subAdminFull.id,
      }),
    ])
  })

  it('similar root cause by a shared error signature, for a typed human root cause', async () => {
    const old = await report(world, { errorSignature: 'TypeError@cart.js' })
    const oldIssue = await issue(world, [old], { rootCause: 'Null cart id.' })
    await decision(oldIssue, 'EDIT', {
      actorId: world.admin.id,
      toValue: { rootCause: 'Null cart id.' },
    })
    const mine = await report(world, { errorSignature: 'TypeError@cart.js' })
    const i = await issue(world, [mine])
    expect((await loadHistory(i.id)).similarRootCauses).toEqual([
      expect.objectContaining({
        issueId: oldIssue.id,
        rootCause: 'Null cart id.',
        component: null,
        acceptedById: world.admin.id,
      }),
    ])
  })
})

describe('frequently affected areas and repeated environments', () => {
  it('an area is hot at 2 issues and not at 1', async () => {
    const one = await report(world, { feature: 'hist Payments' })
    const i1 = await issue(world, [one])
    const lonely = await report(world, { components: ['Profile'] })
    await issue(world, [lonely])
    expect((await projectHistory(i1.projectId)).areas).toEqual([])
    expect((await loadHistory(i1.id)).areas).toEqual([])

    const two = await report(world, { components: [' HIST payments'] })
    await issue(world, [two])
    const p = await projectHistory(i1.projectId)
    expect(p.areas).toEqual([
      { area: 'hist Payments', issueCount: 2, reportCount: 2, reopenedCount: 0 },
    ])
    expect(p.windowDays).toBe(90)
    expect((await loadHistory(i1.id)).areas).toEqual([
      { area: 'hist Payments', issueCount: 2, reopenedCount: 0 },
    ])
  })

  it('a browser repeats at 3 issues and not at 2', async () => {
    const issues = []
    for (let n = 0; n < 2; n++)
      issues.push(await issue(world, [await report(world, { browser: 'Safari' })]))
    expect((await projectHistory(issues[0]!.projectId)).environments).toEqual([])
    expect((await loadHistory(issues[0]!.id)).environments).toEqual([])

    issues.push(await issue(world, [await report(world, { browser: 'safari' })]))
    expect((await projectHistory(issues[0]!.projectId)).environments).toEqual([
      { dimension: 'browser', value: 'Safari', issueCount: 3, reportCount: 3 },
    ])
    expect((await loadHistory(issues[0]!.id)).environments).toEqual([
      { dimension: 'browser', value: 'Safari', otherIssueCount: 2 },
    ])
  })

  it('issues last reported more than 90 days ago are not counted', async () => {
    const issues = []
    for (let n = 0; n < 3; n++) {
      const old = n === 2
      const b = await report(world, {
        browser: 'Firefox',
        components: ['Login'],
        createdAt: old ? daysAgo(120) : daysAgo(1),
      })
      issues.push(await issue(world, [b], { lastReportedAt: old ? daysAgo(91) : daysAgo(1) }))
    }
    const p = await projectHistory(issues[0]!.projectId)
    expect(p.environments).toEqual([])
    expect(p.areas).toEqual([{ area: 'Login', issueCount: 2, reportCount: 2, reopenedCount: 0 }])
  })

  it("reopenedCount counts the area's issues that were reopened", async () => {
    const a = await report(world, { components: ['Cart'] })
    const i1 = await issue(world, [a])
    await issue(world, [await report(world, { components: ['Cart'] })])
    await decision(i1, 'REOPEN', { actorId: world.admin.id })
    expect((await projectHistory(i1.projectId)).areas).toEqual([
      { area: 'Cart', issueCount: 2, reportCount: 2, reopenedCount: 1 },
    ])
  })
})

describe('previous human decisions as context', () => {
  it('a NOT_A_BUG note on an issue sharing a component is context; on an unrelated issue it is not', async () => {
    const rel = await report(world, { components: ['Invoices'] })
    const relIssue = await issue(world, [rel], { status: 'NOT_A_BUG' })
    const d = await decision(relIssue, 'NOT_A_BUG', {
      actorId: world.admin.id,
      note: 'Rounding is by design.',
    })
    const far = await report(world, { components: ['Chat'] })
    const farIssue = await issue(world, [far], { status: 'NOT_A_BUG' })
    await decision(farIssue, 'NOT_A_BUG', { actorId: world.admin.id, note: 'Unrelated.' })
    // A system decision is not a human one, and an issue with only system decisions is not context.
    await decision(relIssue, 'SET_PRIORITY', { source: 'SYSTEM' })
    const sys = await issue(world, [await report(world, { components: ['Invoices'] })])
    await decision(sys, 'SET_PRIORITY', { source: 'SYSTEM' })

    const mine = await report(world, { components: ['invoices'] })
    const i = await issue(world, [mine])
    const h = await loadHistory(i.id)
    expect(h.priorDecisions).toEqual([
      {
        decisionId: d.id,
        issueId: relIssue.id,
        action: 'NOT_A_BUG',
        note: 'Rounding is by design.',
        at: d.createdAt,
      },
    ])
    const ctx = await historyContextFor(i.id)
    expect(ctx.decisions.map((x) => [x.id, x.note])).toEqual([[d.id, 'Rounding is by design.']])
    expect(ctx.issues.map((x) => x.id)).toEqual([relIssue.id])
    expect(ctx.issues[0]).toMatchObject({ status: 'NOT_A_BUG', reference: relIssue.reference })
  })

  it('caps each context list at 10', async () => {
    const mine = await report(world, { errorSignature: 'E1' })
    const i = await issue(world, [mine])
    for (let n = 0; n < 12; n++) {
      const r = await report(world, { errorSignature: 'E1' })
      const x = await issue(world, [r], { status: 'NOT_A_BUG' })
      await decision(x, 'NOT_A_BUG', { actorId: world.admin.id, note: `n${n}` })
    }
    const ctx = await historyContextFor(i.id)
    expect(ctx.issues).toHaveLength(10)
    expect(ctx.decisions).toHaveLength(10)
  })
})

describe('history never closes, downgrades or writes', () => {
  it('an issue similar to a NOT_A_BUG issue keeps its status, severity and priority, and nothing is written', async () => {
    const nb = await report(world, { components: ['Search'], errorSignature: 'S1' })
    const nbIssue = await issue(world, [nb], { status: 'NOT_A_BUG' })
    await decision(nbIssue, 'NOT_A_BUG', { actorId: world.admin.id, note: 'Expected.' })
    await decision(nbIssue, 'SET_SEVERITY', {
      actorId: world.admin.id,
      toValue: { severity: 'LOW' },
    })
    const mine = await report(world, { components: ['Search'], errorSignature: 'S1' })
    const i = await issue(world, [mine])
    await prisma.triageIssue.update({
      where: { id: i.id },
      data: { severity: 'HIGH', priority: 'P1', status: 'CONFIRMED' },
    })
    await match(i.projectId, mine.id, nb.id, { kind: 'LIKELY_DUPLICATE' })

    const before = await snapshot()
    const h = await loadHistory(i.id)
    await historyContextFor(i.id)
    await projectHistory(i.projectId)
    await historySignals(i.projectId, [i.id, nbIssue.id])
    expect(h.previouslyReported).toHaveLength(1)
    expect(h.priorDecisions.length).toBe(2)
    expect(await snapshot()).toEqual(before)
    expect(
      await prisma.triageIssue.findUnique({
        where: { id: i.id },
        select: { status: true, severity: true, priority: true },
      }),
    ).toEqual({ status: 'CONFIRMED', severity: 'HIGH', priority: 'P1' })
  })

  it('adding any history fact never lowers a signal (seeded random sequence)', async () => {
    const a = await report(world)
    const b = await report(world)
    const i = await issue(world, [a, b])
    let rng = 7
    const next = () => (rng = (rng * 48271) % 2147483647) / 2147483647
    const adders: (() => Promise<unknown>)[] = [
      () => decision(i, 'REOPEN', { actorId: world.admin.id, createdAt: daysAgo(next() * 300) }),
      () =>
        decision(i, 'MARK_FIXED', { actorId: world.admin.id, createdAt: daysAgo(next() * 300) }),
      () =>
        decision(i, 'NOT_A_BUG', {
          actorId: world.admin.id,
          note: 'not',
          createdAt: daysAgo(next() * 300),
        }),
      () => decision(i, 'VERIFY', { actorId: world.admin.id, createdAt: daysAgo(next() * 300) }),
      () =>
        bugHistory(
          next() < 0.5 ? a.id : b.id,
          world.admin.id,
          [null, BugStatus.FIXED, BugStatus.VERIFIED, BugStatus.CONFIRMED][Math.floor(next() * 4)]!,
          [
            BugStatus.FIXED,
            BugStatus.VERIFIED,
            BugStatus.REOPENED,
            BugStatus.CONFIRMED,
            BugStatus.REJECTED,
          ][Math.floor(next() * 5)]!,
          daysAgo(next() * 300),
        ),
      () =>
        recurrence(
          i,
          next() < 0.5 ? a.id : b.id,
          next() < 0.5 ? 'REOPENED' : 'RECURRED_AFTER_FIX',
          daysAgo(next() * 300),
        ).catch(() => undefined), // unique (issue, bug, kind): an existing row is simply not added
    ]
    let prev = (await historySignals(i.projectId, [i.id])).get(i.id)!
    for (let step = 0; step < 40; step++) {
      await adders[Math.floor(next() * adders.length)]!()
      const cur = (await historySignals(i.projectId, [i.id])).get(i.id)!
      expect(cur.recurrenceCount).toBeGreaterThanOrEqual(prev.recurrenceCount)
      expect(cur.reopenedCount).toBeGreaterThanOrEqual(prev.reopenedCount)
      expect(cur.returnedAfterFixCount).toBeGreaterThanOrEqual(prev.returnedAfterFixCount)
      prev = cur
    }
    // The sequence exercised every signal.
    expect(prev.recurrenceCount * prev.reopenedCount * prev.returnedAfterFixCount).toBeGreaterThan(
      0,
    )
  })
})

/** Every row history could conceivably touch. */
async function snapshot() {
  const [issues, bugs, counts] = await Promise.all([
    prisma.triageIssue.findMany({ orderBy: { id: 'asc' } }),
    prisma.bug.findMany({
      orderBy: { id: 'asc' },
      select: { id: true, status: true, severity: true, duplicateOfId: true, updatedAt: true },
    }),
    Promise.all([
      prisma.triageDecision.count(),
      prisma.triageRecurrence.count(),
      prisma.triageMatch.findMany({ orderBy: { id: 'asc' }, select: { id: true, state: true } }),
      prisma.triageRecommendation.findMany({
        orderBy: { id: 'asc' },
        select: { id: true, state: true },
      }),
      prisma.triageIssueReport.findMany({
        orderBy: { bugId: 'asc' },
        select: { bugId: true, issueId: true },
      }),
      prisma.bugStatusHistory.count(),
      prisma.triageRun.count(),
    ]),
  ])
  return { issues, bugs, counts }
}

function daysAgoClose(actual: Date, n: number): Date {
  // The row was written at daysAgo(n) a moment before the assertion; accept that exact value.
  expect(Math.abs(Date.now() - n * DAY - actual.getTime())).toBeLessThan(60_000)
  return actual
}
