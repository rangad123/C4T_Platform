import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as TriageAi from '../../src/modules/triage/ai/index.js'
import {
  BugStatus,
  Role,
  TriageIssueStatus,
  TriageRunKind,
  TriageRunStatus,
  type Prisma,
} from '@prisma/client'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'
import { Client } from '../helpers/client.js'

/**
 * BT5 lifecycle: submission runs triage in the background (deterministic
 * placement, then AI analysis on the project manager's key), triage failures
 * never touch bug submission, and issue decisions move member bugs only
 * through the existing bug matrix.
 *
 * BT2's ingestion and BT4's placement are scripted here (their own lanes test
 * them); the AI is the scripted fake via setTriageAiForTests.
 */

const fakes = vi.hoisted(() => ({
  ingestFails: false,
  /** Every placed report goes to this issue when set (to force one shared issue). */
  sharedIssue: false,
  analyseCalls: [] as { issueId: string; userId: string }[],
  activeAnalyses: 0,
  maxActiveAnalyses: 0,
  stored: [] as string[],
  aiReply: 'ok',
}))

vi.mock('../../src/modules/triage/ingest/trigger.js', async () => {
  const { prisma: db } = await import('../../src/lib/prisma.js')
  return {
    // BT2's contract: the project's manager, earliest first; none → a reason.
    analysisRequesterFor: () => Promise.resolve({ userId: null, reason: 'unused' }),
    ingestReport: async (bugId: string) => {
      if (fakes.ingestFails) throw new Error('normaliser exploded at /secret/path.ts:12')
      const bug = await db.bug.findUniqueOrThrow({
        where: { id: bugId },
        select: { projectId: true },
      })
      const manager = await db.managerAssignment.findFirst({
        where: { projectId: bug.projectId },
        orderBy: { assignedAt: 'asc' },
        select: { managerId: true },
      })
      return {
        facts: {},
        requester: manager
          ? { userId: manager.managerId }
          : {
              userId: null,
              reason: 'This project has no project manager, so AI analysis was not started.',
            },
      }
    },
  }
})

vi.mock('../../src/modules/triage/ingest/index.js', async () => {
  const { prisma: db } = await import('../../src/lib/prisma.js')
  return {
    normaliseReport: () => Promise.resolve({}),
    buildAnalysisInput: async (issueId: string) => {
      const reports = await db.triageIssueReport.findMany({
        where: { issueId },
        select: { bugId: true },
      })
      return { issueId, reports: reports.map((r) => r.bugId).sort() }
    },
  }
})

vi.mock('../../src/modules/triage/match/index.js', async () => {
  const { withProjectLock } = await import('../../src/modules/triage/triage.service.js')
  return {
    // Same shape as BT4's: under the project lock, skip members, else place.
    placeReport: async (bugId: string) =>
      withProjectLock(
        (
          await (
            await import('../../src/lib/prisma.js')
          ).prisma.bug.findUniqueOrThrow({ where: { id: bugId } })
        ).projectId,
        async (tx: Prisma.TransactionClient) => {
          const bug = await tx.bug.findUniqueOrThrow({ where: { id: bugId } })
          const member = await tx.triageIssueReport.findUnique({ where: { bugId } })
          if (member) return { issueId: member.issueId, created: false }
          let issue = fakes.sharedIssue
            ? await tx.triageIssue.findFirst({ where: { projectId: bug.projectId } })
            : null
          const created = !issue
          issue ??= await tx.triageIssue.create({
            data: {
              reference: `TRI-T-${bugId}`,
              projectId: bug.projectId,
              title: bug.title,
              firstReportedAt: bug.createdAt,
              lastReportedAt: bug.createdAt,
            },
          })
          await tx.triageIssueReport.create({
            data: { issueId: issue.id, bugId, projectId: bug.projectId, source: 'SYSTEM' },
          })
          return { issueId: issue.id, created }
        },
      ),
    findCandidates: () => Promise.resolve([]),
    classifyWithAi: () => Promise.resolve([]),
    recordMatches: () => Promise.resolve(undefined),
  }
})

vi.mock('../../src/modules/triage/ai/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof TriageAi>()
  return {
    ...actual,
    storeRecommendations: (runId: string) => {
      fakes.stored.push(runId)
      return Promise.resolve(1)
    },
  }
})

const { setTriageAiForTests } = await import('../../src/modules/triage/ai/index.js')
const { scheduleRun } = await import('../../src/modules/triage/lifecycle/runs.js')
const { onIssueStatusChanged } = await import('../../src/modules/triage/lifecycle/propagate.js')

let world: World
let tester: Client
let customer: Client

const unhandled: unknown[] = []
const onUnhandled = (reason: unknown) => unhandled.push(reason)

beforeAll(async () => {
  process.on('unhandledRejection', onUnhandled)
  await resetDatabase()
  world = await seedWorld()
  ;[tester, customer] = await Promise.all([
    Client.signIn(world.testerActive.email),
    Client.signIn(world.customerA.email),
  ])
  setTriageAiForTests({
    analyse: async (input, ctx) => {
      const issueId = (input as unknown as { issueId: string }).issueId
      fakes.analyseCalls.push({ issueId, userId: ctx.userId })
      fakes.activeAnalyses++
      fakes.maxActiveAnalyses = Math.max(fakes.maxActiveAnalyses, fakes.activeAnalyses)
      await new Promise((r) => setTimeout(r, 200)) // long enough for the next report to arrive mid-run
      fakes.activeAnalyses--
      if (fakes.aiReply === 'NO_KEY') {
        return {
          ok: false,
          reason: 'NO_KEY',
          message: 'Add an AI key in AI Studio settings first.',
        }
      }
      return {
        ok: true,
        model: 'fake/scripted',
        promptVersion: 'triage-analyse/1',
        output: {},
      }
    },
    compare: () => Promise.resolve({ ok: false, reason: 'AI_OFF', message: 'off' }),
  })
}, 60_000)

afterAll(async () => {
  setTriageAiForTests(null)
  process.off('unhandledRejection', onUnhandled)
  await prisma.$disconnect()
})

beforeEach(async () => {
  fakes.ingestFails = false
  fakes.sharedIssue = false
  fakes.aiReply = 'ok'
  fakes.analyseCalls.length = 0
  fakes.stored.length = 0
  fakes.maxActiveAnalyses = 0
  await prisma.managerAssignment.deleteMany({ where: { projectId: world.projectA.id } })
  await prisma.managerAssignment.create({
    data: { projectId: world.projectA.id, managerId: world.subAdminFull.id },
  })
})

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

async function submit(title: string) {
  const res = await tester
    .post('/v1/bugs', {
      projectId: world.projectA.id,
      title,
      description: 'Checkout total is wrong after applying a coupon',
      stepsToReproduce: '1. Add item 2. Apply coupon 3. See total',
      expectedResult: 'Total minus the coupon',
      actualResult: 'Total is unchanged',
      severity: 'MEDIUM',
    })
    .expect(201)
  return res.body.data.id as string
}

const terminal: TriageRunStatus[] = [
  TriageRunStatus.DONE,
  TriageRunStatus.FAILED,
  TriageRunStatus.BLOCKED,
]
async function settledRuns(bugId: string, kinds: TriageRunKind[]) {
  return waitFor(`runs for ${bugId}`, async () => {
    const runs = await prisma.triageRun.findMany({
      where: { bugId },
      orderBy: { createdAt: 'asc' },
    })
    const done = kinds.every((k) => runs.some((r) => r.kind === k && terminal.includes(r.status)))
    const busy = runs.some((r) => !terminal.includes(r.status))
    return done && !busy ? runs : null
  })
}

describe('submission trigger', () => {
  it('a submitted report is placed, then analysed on the project manager key, and both runs are recorded', async () => {
    const bugId = await submit('Coupon total wrong')
    const runs = await settledRuns(bugId, [TriageRunKind.INGEST, TriageRunKind.ANALYSE])

    const ingest = runs.find((r) => r.kind === TriageRunKind.INGEST)!
    const analyse = runs.find((r) => r.kind === TriageRunKind.ANALYSE)!
    expect(ingest.status).toBe(TriageRunStatus.DONE)
    expect(analyse.status).toBe(TriageRunStatus.DONE)
    expect(analyse.payerId).toBe(world.subAdminFull.id) // the manager pays, never the tester
    expect(analyse.requestedById).toBe(world.testerActive.id)
    expect(analyse.model).toBe('fake/scripted')
    expect(fakes.analyseCalls.map((c) => c.userId)).toEqual([world.subAdminFull.id])
    expect(fakes.stored).toEqual([analyse.id])
    const member = await prisma.triageIssueReport.findUnique({ where: { bugId } })
    expect(member?.issueId).toBe(analyse.issueId)
  })

  it('with no project manager only deterministic triage runs, and the reason is recorded', async () => {
    await prisma.managerAssignment.deleteMany({ where: { projectId: world.projectA.id } })
    const bugId = await submit('No manager here')
    const runs = await settledRuns(bugId, [TriageRunKind.INGEST, TriageRunKind.ANALYSE])

    const analyse = runs.find((r) => r.kind === TriageRunKind.ANALYSE)!
    expect(analyse.status).toBe(TriageRunStatus.BLOCKED)
    expect(analyse.payerId).toBeNull()
    expect(analyse.message).toBe(
      'This project has no project manager, so AI analysis was not started.',
    )
    expect(fakes.analyseCalls).toHaveLength(0)
    expect(await prisma.triageIssueReport.findUnique({ where: { bugId } })).not.toBeNull()
  })

  it('an AI Studio refusal (no key) ends the analysis BLOCKED with its own sentence', async () => {
    fakes.aiReply = 'NO_KEY'
    const bugId = await submit('Manager has no key')
    const runs = await settledRuns(bugId, [TriageRunKind.INGEST, TriageRunKind.ANALYSE])
    const analyse = runs.find((r) => r.kind === TriageRunKind.ANALYSE)!
    expect(analyse.status).toBe(TriageRunStatus.BLOCKED)
    expect(analyse.message).toBe('Add an AI key in AI Studio settings first.')
    expect(fakes.stored).toHaveLength(0)
  })

  it('a triage failure leaves bug submission exactly as it was and the API running', async () => {
    fakes.ingestFails = true
    const bugId = await submit('Triage will fail on this one')
    const runs = await settledRuns(bugId, [TriageRunKind.INGEST])

    expect(runs[0]!.status).toBe(TriageRunStatus.FAILED)
    expect(runs[0]!.message).not.toMatch(/secret|\.ts|exploded/) // a sentence, never the stack
    const bug = await prisma.bug.findUniqueOrThrow({
      where: { id: bugId },
      include: { statusHistory: true },
    })
    expect(bug.status).toBe(BugStatus.NEW)
    expect(bug.statusHistory).toHaveLength(1)
    expect(unhandled).toEqual([])
    // The next submission still works.
    fakes.ingestFails = false
    await submit('After the failure')
  })

  it('a report that failed triage is ingested again on its next change', async () => {
    fakes.ingestFails = true
    const bugId = await submit('Retry me')
    await settledRuns(bugId, [TriageRunKind.INGEST])
    fakes.ingestFails = false

    await customer.post(`/v1/bugs/${bugId}/status`, { status: 'CONFIRMED' }).expect(200)
    await waitFor('retried placement', () =>
      prisma.triageIssueReport.findUnique({ where: { bugId } }),
    )
    const ingests = (await settledRuns(bugId, [TriageRunKind.INGEST])).filter(
      (r) => r.kind === TriageRunKind.INGEST,
    )
    expect(ingests.map((r) => r.status).sort()).toEqual([
      TriageRunStatus.DONE,
      TriageRunStatus.FAILED,
    ])
  })

  it('concurrent submissions each get one placement, and one issue is never analysed twice at once', async () => {
    fakes.sharedIssue = true
    await prisma.triageIssue.deleteMany({ where: { projectId: world.projectA.id } })
    const ids = await Promise.all([1, 2, 3, 4, 5].map((n) => submit(`Concurrent ${n}`)))
    for (const id of ids) await settledRuns(id, [TriageRunKind.INGEST])
    await waitFor('analyses to settle', async () => {
      const open = await prisma.triageRun.count({
        where: {
          projectId: world.projectA.id,
          status: { in: [TriageRunStatus.QUEUED, TriageRunStatus.RUNNING] },
        },
      })
      return open === 0
    })

    const members = await prisma.triageIssueReport.findMany({ where: { bugId: { in: ids } } })
    expect(members).toHaveLength(5)
    expect(new Set(members.map((m) => m.issueId)).size).toBe(1)
    for (const id of ids) {
      expect(
        await prisma.triageRun.count({ where: { bugId: id, kind: TriageRunKind.INGEST } }),
      ).toBe(1)
    }
    expect(fakes.maxActiveAnalyses).toBe(1)
    // The last analysis saw all five reports.
    const issueId = members[0]!.issueId
    const lastDone = await prisma.triageRun.findFirst({
      where: { issueId, kind: TriageRunKind.ANALYSE, status: TriageRunStatus.DONE, message: null },
      orderBy: { finishedAt: 'desc' },
    })
    expect(lastDone).not.toBeNull()
    expect(fakes.analyseCalls.length).toBeGreaterThanOrEqual(1)
    expect(fakes.analyseCalls.length).toBeLessThanOrEqual(5)
  })
})

describe('restart recovery', () => {
  it('a run a restart cut off is failed on the next touch and retried once', async () => {
    const bug = await prisma.bug.findUniqueOrThrow({ where: { id: world.bugA.id } })
    const stale = await prisma.triageRun.create({
      data: {
        projectId: bug.projectId,
        kind: TriageRunKind.INGEST,
        bugId: bug.id,
        status: TriageRunStatus.RUNNING,
        startedAt: new Date(Date.now() - 11 * 60_000),
        updatedAt: new Date(Date.now() - 11 * 60_000),
      },
    })
    // The touch is any later scheduling, here for a different report.
    const other = await prisma.bug.create({
      data: {
        reference: 'BUG-TOUCH-1',
        projectId: bug.projectId,
        buildId: bug.buildId,
        reportedById: bug.reportedById,
        title: 'Another report',
        description: 'd',
        stepsToReproduce: 's',
        severity: 'LOW',
      },
    })
    await scheduleRun(TriageRunKind.INGEST, { projectId: bug.projectId, bugId: other.id })
    const settled = await prisma.triageRun.findUniqueOrThrow({ where: { id: stale.id } })
    expect(settled.status).toBe(TriageRunStatus.FAILED)
    expect(settled.message).toBe('Interrupted by a restart.')
    await waitFor('retry placed the report', () =>
      prisma.triageIssueReport.findUnique({ where: { bugId: bug.id } }),
    )
  })

  it('a long run that is still active is left alone, and so is the run queued behind it', async () => {
    const base = await prisma.bug.findUniqueOrThrow({ where: { id: world.bugA.id } })
    const bug = await prisma.bug.create({
      data: {
        reference: 'BUG-LONG-1',
        projectId: base.projectId,
        buildId: base.buildId,
        reportedById: base.reportedById,
        title: 'A report with a long triage run',
        description: 'd',
        stepsToReproduce: 's',
        severity: 'LOW',
      },
    })
    const old = new Date(Date.now() - 30 * 60_000)
    // Started 30 min ago, last activity 1 min ago: still working.
    const running = await prisma.triageRun.create({
      data: {
        projectId: bug.projectId,
        kind: TriageRunKind.INGEST,
        bugId: bug.id,
        status: TriageRunStatus.RUNNING,
        startedAt: old,
        createdAt: old,
        updatedAt: new Date(Date.now() - 60_000),
      },
    })
    // Queued 20 min ago behind it: the running one starts it when it ends.
    const waiting = await prisma.triageRun.create({
      data: {
        projectId: bug.projectId,
        kind: TriageRunKind.INGEST,
        bugId: bug.id,
        status: TriageRunStatus.QUEUED,
        createdAt: new Date(Date.now() - 20 * 60_000),
      },
    })
    const other = await prisma.bug.create({
      data: {
        reference: 'BUG-TOUCH-2',
        projectId: bug.projectId,
        buildId: bug.buildId,
        reportedById: bug.reportedById,
        title: 'Yet another report',
        description: 'd',
        stepsToReproduce: 's',
        severity: 'LOW',
      },
    })
    await scheduleRun(TriageRunKind.INGEST, { projectId: bug.projectId, bugId: other.id })
    await new Promise((r) => setTimeout(r, 300)) // a wrongly started run would claim the row by now
    expect((await prisma.triageRun.findUniqueOrThrow({ where: { id: running.id } })).status).toBe(
      TriageRunStatus.RUNNING,
    )
    expect((await prisma.triageRun.findUniqueOrThrow({ where: { id: waiting.id } })).status).toBe(
      TriageRunStatus.QUEUED,
    )
    await prisma.triageRun.deleteMany({ where: { id: { in: [running.id, waiting.id] } } })
  })
})

// ─── Issue status → member bugs, and back ────────────────────────────────────

async function issueWith(status: TriageIssueStatus, bugStatuses: BugStatus[]) {
  const issue = await prisma.triageIssue.create({
    data: {
      reference: `TRI-X-${Math.random().toString(36).slice(2)}`,
      projectId: world.projectA.id,
      title: 'Shared cause',
      status,
      firstReportedAt: new Date(),
      lastReportedAt: new Date(),
    },
  })
  const bugIds: string[] = []
  for (const s of bugStatuses) {
    const bug = await prisma.bug.create({
      data: {
        reference: `BUG-X-${Math.random().toString(36).slice(2)}`,
        projectId: world.projectA.id,
        buildId: world.projectA.buildId,
        reportedById: world.testerActive.id,
        title: 'Member',
        description: 'd',
        stepsToReproduce: 's',
        severity: 'MEDIUM',
        status: s,
      },
    })
    await prisma.triageIssueReport.create({
      data: { issueId: issue.id, bugId: bug.id, projectId: world.projectA.id, source: 'SYSTEM' },
    })
    bugIds.push(bug.id)
  }
  return { issueId: issue.id, bugIds }
}

const asCustomer = () => ({ id: world.customerA.id, role: Role.CUSTOMER, permissions: [] })
const asAdmin = () => ({ id: world.admin.id, role: Role.ADMIN, permissions: [] })

describe('decision propagation', () => {
  it('CONFIRM moves new member bugs through the matrix, with history and a reporter notification', async () => {
    const { issueId, bugIds } = await issueWith(TriageIssueStatus.NEW, [
      BugStatus.NEW,
      BugStatus.FIXED,
    ])
    const result = await prisma.$transaction((tx) =>
      onIssueStatusChanged(
        tx,
        issueId,
        TriageIssueStatus.NEW,
        TriageIssueStatus.CONFIRMED,
        asCustomer(),
      ),
    )
    expect(result.moved).toEqual([
      { bugId: bugIds[0], from: BugStatus.NEW, to: BugStatus.CONFIRMED },
    ])
    expect(result.skipped).toEqual([]) // a FIXED report is past confirmation, left alone
    const bug = await prisma.bug.findUniqueOrThrow({
      where: { id: bugIds[0]! },
      include: { statusHistory: true },
    })
    expect(bug.status).toBe(BugStatus.CONFIRMED)
    expect(bug.triagedAt).not.toBeNull()
    expect(bug.statusHistory.map((h) => [h.fromStatus, h.toStatus, h.changedById])).toEqual([
      [BugStatus.NEW, BugStatus.CONFIRMED, world.customerA.id],
    ])
    await waitFor('reporter notification', () =>
      prisma.notification.findFirst({
        where: {
          userId: world.testerActive.id,
          type: 'BUG_STATUS_CHANGED',
          link: `/app/bugs/${bugIds[0]}`,
        },
      }),
    )
  })

  it('a customer decision never makes a move the customer matrix refuses: VERIFY is skipped and reported', async () => {
    const { issueId, bugIds } = await issueWith(TriageIssueStatus.RETESTING, [BugStatus.FIXED])
    const result = await prisma.$transaction((tx) =>
      onIssueStatusChanged(
        tx,
        issueId,
        TriageIssueStatus.RETESTING,
        TriageIssueStatus.VERIFIED,
        asCustomer(),
      ),
    )
    expect(result.moved).toEqual([])
    expect(result.skipped).toEqual([
      {
        bugId: bugIds[0],
        status: BugStatus.FIXED,
        reason: expect.stringContaining('FIXED to VERIFIED'),
      },
    ])
    expect((await prisma.bug.findUniqueOrThrow({ where: { id: bugIds[0]! } })).status).toBe(
      BugStatus.FIXED,
    )

    const admin = await prisma.$transaction((tx) =>
      onIssueStatusChanged(
        tx,
        issueId,
        TriageIssueStatus.RETESTING,
        TriageIssueStatus.VERIFIED,
        asAdmin(),
      ),
    )
    expect(admin.moved).toHaveLength(1)
  })

  it('a SYSTEM move (no person) moves no bug', async () => {
    const { issueId, bugIds } = await issueWith(TriageIssueStatus.NEW, [BugStatus.NEW])
    const result = await prisma.$transaction((tx) =>
      onIssueStatusChanged(tx, issueId, TriageIssueStatus.NEW, TriageIssueStatus.CONFIRMED, null),
    )
    expect(result.moved).toEqual([])
    expect((await prisma.bug.findUniqueOrThrow({ where: { id: bugIds[0]! } })).status).toBe(
      BugStatus.NEW,
    )
  })

  it('a decision that rolls back leaves the bugs and sends no notification', async () => {
    const { issueId, bugIds } = await issueWith(TriageIssueStatus.RETESTING, [BugStatus.CONFIRMED])
    await prisma.triageIssue.update({
      where: { id: issueId },
      data: { status: TriageIssueStatus.FIXED },
    })
    await expect(
      prisma.$transaction(async (tx) => {
        await onIssueStatusChanged(
          tx,
          issueId,
          TriageIssueStatus.FIXED,
          TriageIssueStatus.RETESTING,
          asAdmin(),
        )
        throw new Error('decision failed later')
      }),
    ).rejects.toThrow('decision failed later')
    await new Promise((r) => setTimeout(r, 300))
    const bug = await prisma.bug.findUniqueOrThrow({
      where: { id: bugIds[0]! },
      include: { statusHistory: true },
    })
    expect(bug.status).toBe(BugStatus.CONFIRMED)
    expect(bug.statusHistory).toHaveLength(0)
    expect(
      await prisma.notification.count({
        where: { link: `/app/bugs/${bugIds[0]}`, type: 'BUG_STATUS_CHANGED' },
      }),
    ).toBe(0)
  })

  it('SEND_RETEST marks member bugs FIXED and tells the reporter it needs verification', async () => {
    const { issueId, bugIds } = await issueWith(TriageIssueStatus.FIXED, [BugStatus.IN_PROGRESS])
    await prisma.$transaction((tx) =>
      onIssueStatusChanged(
        tx,
        issueId,
        TriageIssueStatus.FIXED,
        TriageIssueStatus.RETESTING,
        asAdmin(),
      ),
    )
    const note = await waitFor('needs-verification notice', () =>
      prisma.notification.findFirst({
        where: { userId: world.testerActive.id, link: `/app/bugs/${bugIds[0]}` },
      }),
    )
    expect(note.metadata).toMatchObject({
      to: 'FIXED',
      needsVerification: true,
      triageIssueId: issueId,
    })
  })
})

describe('recurrence and verification', () => {
  it('a reporter reopening a fixed member bug reopens the issue and records the recurrence', async () => {
    const { issueId, bugIds } = await issueWith(TriageIssueStatus.RETESTING, [BugStatus.FIXED])
    await tester
      .post(`/v1/bugs/${bugIds[0]}/status`, { status: 'REOPENED', note: 'Still broken' })
      .expect(200)

    const recurrence = await waitFor('recurrence', () =>
      prisma.triageRecurrence.findFirst({ where: { issueId } }),
    )
    expect(recurrence).toMatchObject({
      bugId: bugIds[0],
      kind: 'REOPENED',
      previousStatus: 'RETESTING',
    })
    expect((await prisma.triageIssue.findUniqueOrThrow({ where: { id: issueId } })).status).toBe(
      'REOPENED',
    )
    const decision = await prisma.triageDecision.findFirst({ where: { issueId, action: 'REOPEN' } })
    expect(decision).toMatchObject({ source: 'SYSTEM', actorId: null, bugId: bugIds[0] })
  })

  it('reopening a member of an issue that was never fixed records no recurrence', async () => {
    const { issueId, bugIds } = await issueWith(TriageIssueStatus.CONFIRMED, [BugStatus.FIXED])
    await tester.post(`/v1/bugs/${bugIds[0]}/status`, { status: 'REOPENED' }).expect(200)
    await new Promise((r) => setTimeout(r, 400))
    expect(await prisma.triageRecurrence.count({ where: { issueId } })).toBe(0)
    expect((await prisma.triageIssue.findUniqueOrThrow({ where: { id: issueId } })).status).toBe(
      'CONFIRMED',
    )
  })

  it('a person reopening a fixed issue records a recurrence on the reports it reopened', async () => {
    const { issueId, bugIds } = await issueWith(TriageIssueStatus.VERIFIED, [BugStatus.VERIFIED])
    const result = await prisma.$transaction((tx) =>
      onIssueStatusChanged(
        tx,
        issueId,
        TriageIssueStatus.VERIFIED,
        TriageIssueStatus.REOPENED,
        asCustomer(),
      ),
    )
    expect(result.moved).toEqual([
      { bugId: bugIds[0], from: BugStatus.VERIFIED, to: BugStatus.REOPENED },
    ])
    expect(await prisma.triageRecurrence.findFirst({ where: { issueId } })).toMatchObject({
      bugId: bugIds[0],
      previousStatus: 'VERIFIED',
    })
  })

  it('the issue is verified only when every live report is verified', async () => {
    const { issueId, bugIds } = await issueWith(TriageIssueStatus.RETESTING, [
      BugStatus.FIXED,
      BugStatus.FIXED,
    ])
    await tester.post(`/v1/bugs/${bugIds[0]}/status`, { status: 'VERIFIED' }).expect(200)
    await new Promise((r) => setTimeout(r, 400))
    expect((await prisma.triageIssue.findUniqueOrThrow({ where: { id: issueId } })).status).toBe(
      'RETESTING',
    )

    await tester.post(`/v1/bugs/${bugIds[1]}/status`, { status: 'VERIFIED' }).expect(200)
    await waitFor(
      'issue verified',
      async () =>
        (await prisma.triageIssue.findUniqueOrThrow({ where: { id: issueId } })).status ===
        'VERIFIED',
    )
    expect(
      await prisma.triageDecision.findFirst({
        where: { issueId, action: 'VERIFY', source: 'SYSTEM' },
      }),
    ).not.toBeNull()
  })
})
