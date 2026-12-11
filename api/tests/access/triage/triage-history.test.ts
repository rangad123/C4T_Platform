import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { BugStatus } from '@prisma/client'
import { prisma } from '../../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../../helpers/fixtures.js'
import {
  historyContextFor,
  historySignals,
  loadHistory,
  projectHistory,
} from '../../../src/modules/triage/history/index.js'
import {
  acceptedRootCause,
  bugHistory,
  daysAgo,
  decision,
  issue,
  match,
  recurrence,
  report,
  wipeTriage,
} from '../../triage/history-helpers.js'

/**
 * Project isolation for history: project B carries the same components, error
 * signature, browser, root cause and NOT_A_BUG notes as project A, and none of
 * it may reach A's history, A's AI context, or A's project view (and back).
 * Route-level role checks (testers and USER get 404) are P2D's tests.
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

const same = { components: ['Checkout'], errorSignature: 'TypeError@pay.js', browser: 'Safari' }

async function projectWithHistory(project: 'A' | 'B') {
  const issues = []
  for (let n = 0; n < 3; n++) {
    const b = await report(world, { project, ...same })
    const i = await issue(world, [b], {
      status: n === 0 ? 'NOT_A_BUG' : 'VERIFIED',
      rootCause: `Cause in ${project}`,
    })
    await decision(i, 'NOT_A_BUG', { actorId: world.admin.id, note: `Note in ${project}` })
    await acceptedRootCause(i, 'Checkout', world.admin.id, `Cause in ${project}`)
    await recurrence(i, b.id, 'RECURRED_AFTER_FIX')
    await bugHistory(b.id, world.admin.id, BugStatus.FIXED, BugStatus.REOPENED, daysAgo(2))
    issues.push({ issue: i, bug: b })
  }
  return issues
}

describe('history stays inside one project', () => {
  it('an issue in A sees only A, even with identical signatures, components and browsers in B', async () => {
    const a = await projectWithHistory('A')
    const b = await projectWithHistory('B')
    const bIssueIds = new Set(b.map((x) => x.issue.id))
    const bBugIds = new Set(b.map((x) => x.bug.id))

    const mine = await report(world, { project: 'A', ...same })
    const i = await issue(world, [mine])
    // A cross-project match row should never exist; if one did, history must still ignore it.
    await prisma.triageMatch.create({
      data: {
        projectId: world.projectB.id,
        bugId: mine.id,
        candidateBugId: b[0]!.bug.id,
        kind: 'RELATED',
        method: 'SYSTEM',
        confidence: 60,
        signals: [],
        explanation: 'x',
      },
    })
    await match(world.projectA.id, mine.id, a[1]!.bug.id)

    const h = await loadHistory(i.id)
    const ids = JSON.stringify(h)
    for (const id of [...bIssueIds, ...bBugIds]) expect(ids).not.toContain(id)
    expect(ids).not.toContain('in B')
    // A's own history is there.
    expect(h.similarRootCauses.length).toBeGreaterThan(0)
    expect(h.priorDecisions.length).toBeGreaterThan(0)
    expect(h.previouslyReported.map((p) => p.issueId)).toEqual([a[1]!.issue.id])
    expect(h.environments).toEqual([{ dimension: 'browser', value: 'Safari', otherIssueCount: 3 }])

    const ctx = JSON.stringify(await historyContextFor(i.id))
    for (const id of bIssueIds) expect(ctx).not.toContain(id)
    expect(ctx).not.toContain('in B')
    expect(ctx).toContain('Note in A')
  })

  it('project views and signals count one project only', async () => {
    const a = await projectWithHistory('A')
    const b = await projectWithHistory('B')

    const pa = await projectHistory(world.projectA.id)
    expect(pa.areas).toEqual([
      { area: 'Checkout', issueCount: 3, reportCount: 3, reopenedCount: 3 },
    ])
    expect(pa.environments).toEqual([
      { dimension: 'browser', value: 'Safari', issueCount: 3, reportCount: 3 },
    ])
    expect(pa.recurring.map((r) => r.issueId).sort()).toEqual(a.map((x) => x.issue.id).sort())

    const pb = await projectHistory(world.projectB.id)
    expect(pb.recurring.map((r) => r.issueId).sort()).toEqual(b.map((x) => x.issue.id).sort())

    // Asking for B's issues under A's project gives nothing.
    const s = await historySignals(
      world.projectA.id,
      [...a, ...b].map((x) => x.issue.id),
    )
    expect([...s.keys()].sort()).toEqual(a.map((x) => x.issue.id).sort())
  })
})
