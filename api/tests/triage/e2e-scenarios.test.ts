import http from 'node:http'
import { afterAll, beforeAll, beforeEach, describe, expect } from 'vitest'
import { prisma } from '../../src/lib/prisma.js'
import { setOutboundCheckForTests } from '../../src/lib/outbound.js'
import { resetDatabase } from '../helpers/fixtures.js'
import {
  FABRICATED_IMPACT,
  INCOMPLETE,
  INTEGRATED,
  ScriptedAi,
  UPI_500,
  UPI_LOOKALIKE,
  issueOf,
  itInt,
  seedTriageWorld,
  setScriptedAi,
  settleBug,
  settleRun,
  signInAll,
  submitBug,
  type BugBody,
  type Clients,
  type TriageWorld,
} from './e2e-helpers.js'

/**
 * Phase 5 (PROGRAMME.md): the 12 end-to-end scenarios, through the real HTTP
 * routes and pipeline with the scripted AI. Each scenario uses its own
 * endpoint (`tagged`) so the scenarios never match each other's reports.
 *
 * Phase 5 (BT-P4-INT+P5): each scenario also checks what Phases 2-4 added on
 * the same path: the recommendation and points, the impact, the history, the
 * retest set and fix-verification rounds, the TRIAGE notifications (real
 * notifier, read back from the database), cross-project isolation, the
 * project report and Jira (a local fake on 127.0.0.1:4696, never a real one).
 * The last test is the brief's final acceptance chain end to end.
 */

let w: TriageWorld
let c: Clients
const ai = new ScriptedAi()

beforeAll(async () => {
  await resetDatabase()
  w = await seedTriageWorld()
  c = await signInAll(w)
  if (INTEGRATED) await setScriptedAi(ai)
}, 120_000)

beforeEach(async () => {
  ai.reset()
  // Every scenario starts with nothing unread, so R2 (no repeat while unread) and R4 (10 unread per project) of
  // the notifier never carry over from an earlier scenario; each one sees only its own notices.
  await prisma.notification.updateMany({ where: { readAt: null }, data: { readAt: new Date() } })
})

afterAll(async () => {
  if (INTEGRATED) await setScriptedAi(null)
  await prisma.$disconnect()
})

/** The same report on a scenario-private endpoint (`/api/payments/upi` -> `/api/<tag>/upi`). */
function tagged(body: BugBody, tag: string): BugBody {
  const swap = (t: string) => t.replace(/\/api\/payments\//g, `/api/${tag}/`)
  return { ...body, actualResult: swap(body.actualResult), description: swap(body.description) }
}

async function detail(issueId: string, as = c.pm) {
  return (await as.get(`/v1/triage/issues/${issueId}`).expect(200)).body.data
}

async function decide(issueId: string, body: Record<string, unknown>, as = c.pm) {
  return as.post(`/v1/triage/issues/${issueId}/decisions`, body)
}

async function bugStatus(bugId: string) {
  return (await prisma.bug.findUniqueOrThrow({ where: { id: bugId }, select: { status: true } }))
    .status
}

/** TRIAGE notices (real notifier) for one person, optionally on one issue, oldest first. */
async function triageNotices(userId: string, issueId?: string) {
  return prisma.notification.findMany({
    where: {
      userId,
      type: 'TRIAGE',
      ...(issueId ? { metadata: { path: ['triageIssueId'], equals: issueId } } : {}),
    },
    orderBy: { createdAt: 'asc' },
  })
}
const eventsOf = (rows: { metadata: unknown }[]) =>
  rows.map((r) => (r.metadata as { event: string }).event)

/** Polls until `fn` is truthy (the notifier and the regression hook run detached, after the commit). */
async function eventually<T>(
  what: string,
  fn: () => Promise<T | null | undefined | false>,
  ms = 15_000,
): Promise<T> {
  const until = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

/** A test case on a project's build, assigned to the given testers (so they can run it and be asked to re-run it). */
async function testCaseFor(projectBuildId: string, title: string, testerIds: string[]) {
  const tc = await prisma.testCase.create({
    data: {
      buildId: projectBuildId,
      title,
      description: 'd',
      steps: 's',
      expectedResult: 'e',
      createdById: w.admin.id,
    },
  })
  if (testerIds.length)
    await prisma.testCaseAssignment.createMany({
      data: testerIds.map((testerId) => ({ testCaseId: tc.id, testerId })),
    })
  return tc
}

async function analyseRunOf(issueId: string) {
  return prisma.triageRun.findFirstOrThrow({
    where: { issueId, kind: 'ANALYSE' },
    orderBy: { createdAt: 'desc' },
  })
}

describe('Phase 5 scenarios', () => {
  itInt('1. a tester submits a completely new bug', async () => {
    const bugId = await submitBug(c.tester, w.projectA.id, tagged(UPI_500.first, 's1'))
    const { issueId } = await settleBug(bugId)
    const d = await detail(issueId)
    expect(d.issue.status).toBe('NEW')
    expect(d.reports).toHaveLength(1)
    expect((await analyseRunOf(issueId)).status).toBe('DONE')
    expect(d.recommendations.latest.length).toBeGreaterThan(0)
    expect(d.matches.filter((m: { kind: string }) => m.kind === 'EXACT_DUPLICATE')).toHaveLength(0)

    // Phase 2: an explained recommendation; severity, priority and confidence kept apart; the invented impact dropped.
    const kinds = d.recommendations.latest.map((r: { kind: string }) => r.kind)
    expect(kinds).toEqual(
      expect.arrayContaining(['SUMMARY', 'SEVERITY', 'PRIORITY', 'ROOT_CAUSE', 'INVESTIGATION']),
    )
    expect(JSON.stringify(d.recommendations)).not.toContain(FABRICATED_IMPACT)
    expect(d.assessment.recommended.severity).toBe('CRITICAL') // the AI may raise severity (HIGH reported → CRITICAL)
    expect(d.assessment.factors.reduce((t: number, f: { points: number }) => t + f.points, 0)).toBe(
      d.assessment.recommended.score,
    )
    expect(typeof d.assessment.confidence.value).toBe('number')
    expect(d.assessment.effective.source).toBe('engine')
    expect(JSON.stringify(d.impact.endpoints)).toContain('/api/s1/upi')
    expect(d.plan).toBeTruthy()

    // Phase 4: the project manager is told it awaits review (and that it is critical); the tester never gets TRIAGE.
    const pmNotices = await eventually('PM notices', async () => {
      const rows = await triageNotices(w.pm.id)
      return eventsOf(rows).includes('awaitingReview') && eventsOf(rows).includes('critical')
        ? rows
        : null
    })
    expect(pmNotices.find((n) => eventsOf([n])[0] === 'critical')!.link).toBe(
      `/app/triage/${issueId}`,
    )
    expect(await triageNotices(w.testerActive.id)).toEqual([])
  })

  itInt('2. multiple testers submit the same bug with different descriptions', async () => {
    const a = await submitBug(c.tester, w.projectA.id, tagged(UPI_500.first, 's2'))
    const { issueId } = await settleBug(a)
    const b = await submitBug(c.tester2, w.projectA.id, tagged(UPI_500.sameDifferentWords, 's2'))
    expect((await settleBug(b)).issueId).toBe(issueId)
    // Attached automatically as an exact duplicate (visible): the PM hears about the new duplicate once.
    const exact = await prisma.triageMatch.findFirstOrThrow({
      where: { bugId: b, candidateBugId: a },
    })
    expect(exact.kind).toBe('EXACT_DUPLICATE')
    const dup = await eventually('duplicates notice', async () =>
      eventsOf(await triageNotices(w.pm.id, issueId)).includes('duplicates')
        ? triageNotices(w.pm.id, issueId)
        : null,
    )
    expect(eventsOf(dup).filter((e) => e === 'duplicates')).toHaveLength(1)
    expect((await detail(issueId)).assessment.factors.length).toBeGreaterThan(0)

    // No technical facts at all: only the AI can relate it, and that is a proposal, never an attach.
    ai.compareScript = (_report, candidates) =>
      candidates
        .filter((x) => x.reports[0]!.bugId === a)
        .map((x) => ({
          candidateBugId: a,
          kind: 'LIKELY_DUPLICATE' as const,
          confidence: 70,
          explanation: 'Both describe a UPI payment that errors at checkout.',
          evidence: [{ type: 'bug' as const, id: x.reports[0]!.bugId, field: 'title' }],
        }))
    const v = await submitBug(c.tester2, w.projectA.id, UPI_500.vague)
    const vIssue = (await settleBug(v)).issueId
    expect(vIssue).not.toBe(issueId)
    // The AI must be asked even when no deterministic candidate exists (INTEGRATION.md, known gap G2).
    const aiMatch = await prisma.triageMatch.findFirst({
      where: { bugId: v, candidateBugId: a, method: 'AI' },
    })
    expect(aiMatch?.kind).toBe('LIKELY_DUPLICATE')
    expect(aiMatch?.state).toBe('PROPOSED')
    const d = await detail(issueId)
    expect(d.issue.reportCount).toBe(2)
  })

  itInt(
    '3. similar-looking reports that are different defects stay apart; a wrong group can be split',
    async () => {
      const a = await submitBug(c.tester, w.projectA.id, tagged(UPI_500.first, 's3'))
      const l = await submitBug(c.tester2, w.projectA.id, tagged(UPI_LOOKALIKE, 's3'))
      const ia = (await settleBug(a)).issueId
      const il = (await settleBug(l)).issueId
      expect(il).not.toBe(ia)

      // Wrongly grouped: same failure text, but the PM knows it is another defect.
      const b = await submitBug(c.tester2, w.projectA.id, tagged(UPI_500.sameDifferentWords, 's3'))
      expect((await settleBug(b)).issueId).toBe(ia)
      await decide(ia, { action: 'SEPARATE_REPORT', bugId: b }).then((r) =>
        expect(r.status).toBe(422),
      ) // note required
      await decide(ia, {
        action: 'SEPARATE_REPORT',
        bugId: b,
        note: 'Different gateway; separate defect.',
      }).then((r) => expect(r.status).toBe(200))
      const nb = await issueOf(b)
      expect(nb).not.toBe(ia)
      expect(nb).not.toBeNull()

      // Re-analysis must not put it back.
      const run = await c.pm.post(`/v1/triage/issues/${ia}/analyse`, {}).expect(202)
      await settleRun(run.body.data.id)
      expect(await issueOf(b)).toBe(nb)
    },
  )

  itInt(
    '4. several executions report symptoms of one issue; the AI proposes, the PM groups',
    async () => {
      // Two testers' failing executions of the same test case, each linked to their own report.
      const tc = await testCaseFor(w.projectA.buildId, 'S4 pay with UPI', [
        w.testerActive.id,
        w.tester2.id,
      ])
      const ui = await submitBug(c.tester, w.projectA.id, {
        ...tagged(UPI_500.first, 's4'),
        title: 'Pay button spins forever',
        actualResult: 'The Pay button keeps spinning and no confirmation ever appears.',
      })
      const iu = (await settleBug(ui)).issueId
      await c.tester
        .post(`/v1/test-cases/${tc.id}/reports`, { result: 'FAIL', linkedBugId: ui })
        .expect(201)
      ai.compareScript = (_r, candidates) =>
        candidates
          .filter((x) => x.reports[0]!.bugId === ui)
          .map(() => ({
            candidateBugId: ui,
            kind: 'LIKELY_DUPLICATE' as const,
            confidence: 65,
            explanation: 'The spinner is the UI side of the 500 on the payment call.',
            evidence: [{ type: 'bug' as const, id: ui, field: 'actualResult' }],
          }))
      const api = await submitBug(c.tester2, w.projectA.id, tagged(UPI_500.first, 's4'))
      const ia = (await settleBug(api)).issueId
      expect(ia).not.toBe(iu) // a proposal never attaches by itself
      await c.tester2
        .post(`/v1/test-cases/${tc.id}/reports`, { result: 'FAIL', linkedBugId: api })
        .expect(201)

      const match = await prisma.triageMatch.findFirstOrThrow({
        where: { bugId: api, candidateBugId: ui, method: 'AI' },
      })
      expect(match.state).toBe('PROPOSED')
      // ACCEPT_MATCH posted on the newer report's issue: both reports are alone, so the candidate's report joins it.
      await decide(ia, { action: 'ACCEPT_MATCH', matchId: match.id }).then((r) =>
        expect(r.status).toBe(200),
      )
      expect(await issueOf(api)).toBe(await issueOf(ui))

      // One issue now carries both executions; the case that caught it twice is a repeat catcher and a retest case.
      const d = await detail((await issueOf(ui))!)
      expect(d.impact.testCases).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: tc.id, relation: 'linked' })]),
      )
      expect(
        d.impact.executions.filter(
          (e: { testCaseId: string; linked: boolean }) => e.testCaseId === tc.id && e.linked,
        ),
      ).toHaveLength(2)
      expect(d.regression.repeatCatchers).toEqual([
        expect.objectContaining({ testCaseId: tc.id, catches: 2 }),
      ])
    },
  )

  itInt('5. an issue is manually marked Not a bug', async () => {
    const bugId = await submitBug(c.tester, w.projectA.id, tagged(UPI_500.first, 's5'))
    const { issueId } = await settleBug(bugId)
    await decide(issueId, { action: 'NOT_A_BUG', note: '' }).then((r) => expect(r.status).toBe(422))
    const reason = 'UPI is disabled for this merchant by design.'
    await decide(issueId, { action: 'NOT_A_BUG', note: reason }).then((r) =>
      expect(r.status).toBe(200),
    )
    expect((await detail(issueId)).issue.status).toBe('NOT_A_BUG')
    expect(await bugStatus(bugId)).toBe('REJECTED')
    const d = await prisma.triageDecision.findFirstOrThrow({
      where: { issueId, action: 'NOT_A_BUG' },
    })
    expect(d.note).toBe(reason)
    expect(d.actorId).toBe(w.pm.id)
    // The reason reaches the original report's own history (applyDecision passes d.note to propagation).
    const h = await prisma.bugStatusHistory.findFirstOrThrow({
      where: { bugId, toStatus: 'REJECTED' },
    })
    expect(h.note).toContain(reason)
    // The project report counts it, with no names or text.
    const report = (await c.pm.get(`/v1/triage/report?projectId=${w.projectA.id}`).expect(200)).body
      .data
    expect(report.decisions.notABug).toBeGreaterThanOrEqual(1)
    expect(report.byStatus.NOT_A_BUG).toBeGreaterThanOrEqual(1)
    expect(JSON.stringify(report)).not.toContain(reason)
  })

  itInt(
    '6. a project manager overrides AI severity and priority; AI never changes it back',
    async () => {
      const bugId = await submitBug(c.tester, w.projectA.id, tagged(UPI_500.first, 's6'))
      const { issueId } = await settleBug(bugId)
      // The scripted AI says CRITICAL / P0; the PM decides LOW / P3.
      await decide(issueId, {
        action: 'SET_SEVERITY',
        severity: 'LOW',
        note: 'Only a test merchant',
      }).then((r) => expect(r.status).toBe(200))
      await decide(issueId, { action: 'SET_PRIORITY', priority: 'P3' }).then((r) =>
        expect(r.status).toBe(200),
      )
      // Customers cannot set severity/priority (platform-side only).
      await decide(issueId, { action: 'SET_SEVERITY', severity: 'CRITICAL' }, c.customerA).then(
        (r) => expect(r.status).toBe(403),
      )

      const sev = await prisma.triageDecision.findFirstOrThrow({
        where: { issueId, action: 'SET_SEVERITY' },
      })
      // Phase 2: the decision also records the engine's recommendation the PM saw (server side).
      expect(sev.toValue).toEqual({
        severity: 'LOW',
        recommended: {
          severity: expect.any(String),
          priority: expect.any(String),
          score: expect.any(Number),
          factorCodes: expect.any(Array),
        },
      })
      expect(sev.source).toBe('HUMAN')

      const run = await c.pm.post(`/v1/triage/issues/${issueId}/analyse`, {}).expect(202)
      await settleRun(run.body.data.id)
      const after = await detail(issueId)
      expect(after.issue.severity).toBe('LOW')
      expect(after.issue.priority).toBe('P3')
      // The engine's recommendation stays visible beside the person's decision, which wins.
      expect(after.assessment.effective).toEqual({
        severity: 'LOW',
        priority: 'P3',
        source: 'human',
      })
      expect(after.assessment.recommended.severity).toBe('CRITICAL')
      // Overriding is counted in the project report.
      const report = (await c.pm.get(`/v1/triage/report?projectId=${w.projectA.id}`).expect(200))
        .body.data
      expect(report.decisions.severityOverrides).toBeGreaterThanOrEqual(1)
      expect(report.decisions.priorityOverrides).toBeGreaterThanOrEqual(1)
    },
  )

  let verifiedIssue = ''
  let verifiedTag = ''
  itInt('7. a bug is assigned, fixed and sent for retesting; the retest verifies it', async () => {
    verifiedTag = 's7'
    const tc = await testCaseFor(w.projectA.buildId, 'S7 pay with UPI', [w.testerActive.id])
    const a = await submitBug(c.tester, w.projectA.id, tagged(UPI_500.first, verifiedTag))
    const { issueId } = await settleBug(a)
    await c.tester
      .post(`/v1/test-cases/${tc.id}/reports`, { result: 'FAIL', linkedBugId: a })
      .expect(201)
    const b = await submitBug(
      c.tester2,
      w.projectA.id,
      tagged(UPI_500.sameDifferentWords, verifiedTag),
    )
    expect((await settleBug(b)).issueId).toBe(issueId)

    await decide(issueId, { action: 'CONFIRM' }).then((r) => expect(r.status).toBe(200))
    expect([await bugStatus(a), await bugStatus(b)]).toEqual(['CONFIRMED', 'CONFIRMED'])

    await decide(issueId, { action: 'ASSIGN', assigneeId: w.customerA.id }).then((r) =>
      expect(r.status).toBe(200),
    )
    let d = await detail(issueId)
    expect(d.issue.status).toBe('IN_PROGRESS')
    expect(d.issue.assignee.id).toBe(w.customerA.id)
    const assigned = await eventually('assigned notice', async () => {
      const rows = (await triageNotices(w.customerA.id, issueId)).filter(
        (n) => eventsOf([n])[0] === 'assigned',
      )
      return rows.length ? rows : null
    })
    expect(assigned).toHaveLength(1)
    // An assignee outside the project's organisation is refused.
    await decide(issueId, { action: 'ASSIGN', assigneeId: w.customerB.id }).then((r) =>
      expect(r.status).toBe(422),
    )

    await decide(issueId, { action: 'MARK_FIXED', note: 'Released 2.4.1' }, c.customerA).then((r) =>
      expect(r.status).toBe(200),
    )
    const askedSince = new Date()
    await decide(issueId, { action: 'SEND_RETEST' }).then((r) => expect(r.status).toBe(200))
    d = await detail(issueId)
    expect(d.issue.status).toBe('RETESTING')
    expect([await bugStatus(a), await bugStatus(b)]).toEqual(['FIXED', 'FIXED'])

    // The retest set is picked on the server (the linked case first) and the tester on it is asked; nobody is assigned.
    const send = await prisma.triageDecision.findFirstOrThrow({
      where: { issueId, action: 'SEND_RETEST' },
    })
    expect((send.toValue as { retest: { testCaseIds: string[] } }).retest.testCaseIds[0]).toBe(
      tc.id,
    )
    const ask = await eventually('retest ask', () =>
      prisma.notification.findFirst({
        where: {
          userId: w.testerActive.id,
          title: { startsWith: 'Retest after a fix: ' },
          createdAt: { gte: askedSince },
        },
      }),
    )
    expect(ask.body).toContain('S7 pay with UPI')
    expect(ask.type).toBe('PROJECT_ASSIGNED')

    // The first re-run still fails: the assignee and the PM are told, nothing moves.
    await c.tester
      .post(`/v1/test-cases/${tc.id}/reports`, { result: 'FAIL', notes: 'still 500' })
      .expect(201)
    await eventually('retest failed notice', async () =>
      eventsOf(await triageNotices(w.pm.id, issueId)).includes('retestFailed') ? true : null,
    )
    expect(eventsOf(await triageNotices(w.customerA.id, issueId))).toContain('retestFailed')
    expect((await detail(issueId)).issue.status).toBe('RETESTING')
    // The next run passes.
    await c.tester.post(`/v1/test-cases/${tc.id}/reports`, { result: 'PASS' }).expect(201)

    // Each reporter re-tests through the existing bug route.
    await c.tester.post(`/v1/bugs/${a}/status`, { status: 'VERIFIED' }).expect(200)
    await c.tester2.post(`/v1/bugs/${b}/status`, { status: 'VERIFIED' }).expect(200)
    await settleBug(b)
    const until = Date.now() + 10_000
    while ((await detail(issueId)).issue.status !== 'VERIFIED' && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 100))
    }
    d = await detail(issueId)
    expect(d.issue.status).toBe('VERIFIED')
    // Fix verification history: one round, both reports verified, one failed execution inside it.
    expect(d.regression.rounds).toHaveLength(1)
    expect(d.regression.rounds[0].outcome).toBe('VERIFIED')
    expect(d.regression.rounds[0].failedExecutions).toBe(1)
    expect(d.regression.rounds[0].reports.map((r: { outcome: string }) => r.outcome)).toEqual([
      'VERIFIED',
      'VERIFIED',
    ])
    verifiedIssue = issueId
  })

  itInt('8. a previously fixed issue appears again', async () => {
    expect(verifiedIssue).not.toBe('')
    const again = await submitBug(c.tester, w.projectA.id, tagged(UPI_500.first, verifiedTag))
    expect((await settleBug(again)).issueId).toBe(verifiedIssue)
    const d = await detail(verifiedIssue)
    expect(d.issue.status).toBe('REOPENED')
    const rec = d.recurrences as { bugId: string; kind: string; previousStatus: string }[]
    expect(rec).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          bugId: again,
          kind: 'RECURRED_AFTER_FIX',
          previousStatus: 'VERIFIED',
        }),
      ]),
    )
    // Phase 2 history: it came back after the fix.
    expect(d.history.returnedAfterFix.map((r: { bugId: string }) => r.bugId)).toContain(again)
    // Phase 4: the assignee and the PM are told it was reopened by a new report.
    for (const who of [w.pm.id, w.customerA.id]) {
      await eventually(`reopened notice for ${who}`, async () =>
        eventsOf(await triageNotices(who, verifiedIssue)).includes('reopened') ? true : null,
      )
    }
    const report = (await c.pm.get(`/v1/triage/report?projectId=${w.projectA.id}`).expect(200)).body
      .data
    expect(report.flow.recurredAfterFix).toBeGreaterThanOrEqual(1)
  })

  itInt(
    '9. two users submit duplicate reports concurrently: one issue, no double membership',
    async () => {
      const [a, b] = await Promise.all([
        submitBug(c.tester, w.projectA.id, tagged(UPI_500.first, 's9')),
        submitBug(c.tester2, w.projectA.id, tagged(UPI_500.sameDifferentWords, 's9')),
      ])
      const [ia, ib] = [(await settleBug(a)).issueId, (await settleBug(b)).issueId]
      expect(ia).toBe(ib)
      expect(await prisma.triageIssueReport.count({ where: { bugId: { in: [a, b] } } })).toBe(2)
      expect(await prisma.triageIssueReport.count({ where: { issueId: ia } })).toBe(2)
      const created = await prisma.triageDecision.count({
        where: { action: 'CREATE_ISSUE', bugId: { in: [a, b] } },
      })
      expect(created).toBe(1)
    },
  )

  itInt("10. a user without permission cannot reach another project's triage data", async () => {
    const bugId = await submitBug(c.tester, w.projectA.id, tagged(UPI_500.first, 's10'))
    const { issueId } = await settleBug(bugId)
    const run = await analyseRunOf(issueId)
    const ref = (await detail(issueId)).issue.reference as string

    for (const outsider of [c.customerB, c.testerOther, c.tester, c.tester2]) {
      await outsider.get(`/v1/triage/issues/${issueId}`).expect(404)
      await outsider.get(`/v1/triage/bugs/${bugId}`).expect(404)
      await outsider.get(`/v1/triage/runs/${run.id}`).expect(404)
      await outsider.post(`/v1/triage/issues/${issueId}/analyse`, {}).expect(404)
      await decide(issueId, { action: 'CONFIRM' }, outsider).then((r) => expect(r.status).toBe(404))
      const list = await outsider.get(`/v1/triage/issues?projectId=${w.projectA.id}`)
      expect(list.status === 404 || (list.status === 200 && list.body.data.length === 0)).toBe(true)
      expect(JSON.stringify(list.body)).not.toContain(ref)
    }
    // Phase 4 routes refuse the same outsiders: the report, Jira create/link/check.
    for (const outsider of [c.customerB, c.testerOther, c.tester]) {
      await outsider.get(`/v1/triage/report?projectId=${w.projectA.id}`).expect(404)
      for (const path of ['export', 'check']) {
        const r = await outsider.post(`/v1/bug-tracker/triage-issues/${issueId}/${path}`)
        expect([403, 404], `${path} ${r.status}`).toContain(r.status)
        expect(JSON.stringify(r.body)).not.toContain(ref)
      }
    }
    // The other customer's own report and issue page never name project A or its issue.
    const bBug = await submitBug(c.testerOther, w.projectB.id, tagged(UPI_500.first, 's10'))
    const bIssue = (await settleBug(bBug)).issueId
    const asB = (await c.customerB.get(`/v1/triage/issues/${bIssue}`).expect(200)).body
    expect(JSON.stringify(asB)).not.toContain(ref)
    expect(JSON.stringify(asB)).not.toContain(w.projectA.id)
    expect(asB.data.elsewhere).toEqual({ sameOrganisation: [], platformWide: null })
    // Nobody outside project A was notified about its issue.
    for (const outsider of [w.customerB.id, w.testerOther.id, w.testerActive.id, w.tester2.id]) {
      expect(await triageNotices(outsider, issueId)).toEqual([])
    }

    // Readable but not manageable: a sub-admin with read permissions only.
    await c.subLimited.get(`/v1/triage/issues/${issueId}`).expect(200)
    await decide(issueId, { action: 'CONFIRM' }, c.subLimited).then((r) =>
      expect(r.status).toBe(403),
    )
    // The customer of this project reads it.
    await c.customerA.get(`/v1/triage/issues/${issueId}`).expect(200)
    expect((await detail(issueId)).issue.status).toBe('NEW')
  })

  itInt(
    '11. AI provider failure or a missing key leaves deterministic triage standing',
    async () => {
      const cases: { mode: ScriptedAi['mode']; status: string; tag: string }[] = [
        { mode: 'PROVIDER_FAILED', status: 'FAILED', tag: 's11a' },
        { mode: 'NO_KEY', status: 'BLOCKED', tag: 's11b' },
        { mode: 'KEY_UNUSABLE', status: 'BLOCKED', tag: 's11c' },
        { mode: 'INVALID_OUTPUT', status: 'FAILED', tag: 's11d' },
      ]
      for (const k of cases) {
        ai.reset()
        ai.mode = k.mode
        const bugId = await submitBug(c.tester, w.projectA.id, tagged(UPI_500.first, k.tag))
        const { issueId } = await settleBug(bugId)
        const run = await analyseRunOf(issueId)
        expect(run.status, k.mode).toBe(k.status)
        expect(run.message, k.mode).toBeTruthy()
        expect(run.message!).not.toMatch(/sk-|Bearer|at .*\.ts:\d+/) // never a key or a stack
        expect(await prisma.triageRecommendation.count({ where: { issueId } })).toBe(0)
        expect(await prisma.triageIssue.count({ where: { id: issueId } })).toBe(1)
        // The issue page still works: the deterministic points engine recommends severity and priority.
        const d = await detail(issueId)
        expect(d.assessment.recommended.severity).toBeTruthy()
        expect(d.assessment.effective.source).toBe('engine')
        expect(d.runs.some((r: { message: string | null }) => r.message === run.message)).toBe(true)
      }

      // No project manager: deterministic only, the reason on record, the AI never asked.
      ai.reset()
      const cBug = await submitBug(c.tester, w.projectC.id, tagged(UPI_500.first, 's11e'))
      const cIssue = (await settleBug(cBug)).issueId
      const blocked = await analyseRunOf(cIssue)
      expect(blocked.status).toBe('BLOCKED')
      expect(blocked.message).toMatch(/project manager/i)
      expect(ai.calls).toHaveLength(0)

      // AI not set up on this server (the real client, no AI_STUDIO_INTERNAL_ORIGIN): no server-key fallback.
      if (!process.env.AI_STUDIO_INTERNAL_ORIGIN) {
        await setScriptedAi(null)
        try {
          const bugId = await submitBug(c.tester, w.projectA.id, tagged(UPI_500.first, 's11f'))
          const run = await analyseRunOf((await settleBug(bugId)).issueId)
          expect(run.status).toBe('BLOCKED')
          expect(run.message).toBe('AI triage is not set up on this server.')
        } finally {
          await setScriptedAi(ai)
        }
      }
    },
  )

  itInt(
    '12. a report with incomplete evidence is flagged and the tester is asked for more',
    async () => {
      const bugId = await submitBug(c.tester, w.projectA.id, INCOMPLETE)
      const { issueId } = await settleBug(bugId)
      const view = (await c.pm.get(`/v1/triage/bugs/${bugId}`).expect(200)).body.data
      expect(view.profile.missingInfo).toEqual(expect.arrayContaining(['environment', 'evidence']))
      expect(view.profile.errorSignature).toBeNull() // nothing invented

      const ask = 'Which browser and device? Please attach a screenshot of the error.'
      await decide(issueId, { action: 'REQUEST_INFO', note: '' }).then((r) =>
        expect(r.status).toBe(422),
      )
      await decide(issueId, { action: 'REQUEST_INFO', note: ask }).then((r) =>
        expect(r.status).toBe(200),
      )
      expect((await detail(issueId)).issue.status).toBe('NEEDS_INFO')
      // The tester is told through the existing comment notification, with the triage title; never a TRIAGE notice.
      const told = await eventually('info request notice', () =>
        prisma.notification.findFirst({
          where: {
            userId: w.testerActive.id,
            title: { startsWith: 'More information requested on BUG-' },
          },
        }),
      )
      expect(told.type).not.toBe('TRIAGE')
      expect(await triageNotices(w.testerActive.id)).toEqual([])

      // The tester receives it as an ordinary, non-internal comment on their bug.
      const comment = await prisma.bugComment.findFirstOrThrow({
        where: { bugId, body: { contains: 'screenshot' } },
      })
      expect(comment.isInternal).toBe(false)
      const asTester = await c.tester.get(`/v1/bugs/${bugId}`).expect(200)
      expect(JSON.stringify(asTester.body)).not.toContain('TRI-') // no triage internals on the tester side
    },
  )
  itInt(
    'final acceptance: submit → analyse → duplicates → group → recommend → explain → PM acts → developer resolves → retest verifies → recurrence recognised',
    async () => {
      // A local fake Jira for org A (never a real Jira); the outbound host check is off for this test only.
      const JIRA_PORT = 4696
      const remote = new Map<string, string>() // key -> status category
      const posted: { fields: Record<string, unknown> }[] = []
      const fake = http.createServer((req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (b: Buffer) => chunks.push(b))
        req.on('end', () => {
          const send = (status: number, json: unknown) => {
            res.writeHead(status, { 'content-type': 'application/json' })
            res.end(JSON.stringify(json))
          }
          if (req.method === 'GET' && req.url === '/rest/api/2/project/QA')
            return send(200, { key: 'QA' })
          if (req.method === 'POST' && req.url === '/rest/api/2/issue') {
            posted.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
            const key = `QA-${posted.length}`
            remote.set(key, 'new')
            return send(201, { id: String(1000 + posted.length), key })
          }
          const m = /^\/rest\/api\/2\/issue\/([A-Z0-9_-]+)\?/.exec(req.url ?? '')
          if (req.method === 'GET' && m && remote.has(m[1]!)) {
            const cat = remote.get(m[1]!)!
            return send(200, {
              key: m[1],
              fields: {
                project: { key: 'QA' },
                status: { name: cat === 'done' ? 'Done' : 'To Do', statusCategory: { key: cat } },
                resolution: cat === 'done' ? { name: 'Fixed' } : null,
                resolutiondate: cat === 'done' ? new Date().toISOString() : null,
              },
            })
          }
          send(404, {})
        })
      })
      await new Promise<void>((r) => fake.listen(JIRA_PORT, '127.0.0.1', r))
      setOutboundCheckForTests(true)
      try {
        await c.customerA
          .put(`/v1/bug-tracker/organisations/${w.orgA.id}`, {
            siteUrl: `http://127.0.0.1:${JIRA_PORT}`,
            accountEmail: 'jira-bot@example.com',
            projectKey: 'QA',
            issueType: 'Bug',
            apiToken: 'fake-token-acceptance',
          })
          .expect(200)
        const tag = 'fac'
        const tc = await testCaseFor(w.projectA.buildId, 'FAC pay with UPI', [w.testerActive.id])

        // 1. A tester submits a bug (the existing route), and its failing execution is linked to it.
        const a = await submitBug(c.tester, w.projectA.id, tagged(UPI_500.first, tag))
        const { issueId } = await settleBug(a)
        await c.tester
          .post(`/v1/test-cases/${tc.id}/reports`, { result: 'FAIL', linkedBugId: a })
          .expect(201)

        // 2. The AI analyses it on submission (the PM's key, scripted here).
        expect((await analyseRunOf(issueId)).status).toBe('DONE')
        expect(ai.calls.some((x) => x.task === 'analyse' && x.userId === w.pm.id)).toBe(true)

        // 3. A duplicate is detected: same facts, other words, attached automatically.
        const b = await submitBug(c.tester2, w.projectA.id, tagged(UPI_500.sameDifferentWords, tag))
        expect((await settleBug(b)).issueId).toBe(issueId)

        // 4. A related report the AI links is grouped by the PM's decision.
        ai.compareScript = (_r, candidates) =>
          candidates
            .filter((x) => x.reports.some((r) => r.bugId === a))
            .map(() => ({
              candidateBugId: a,
              kind: 'LIKELY_DUPLICATE' as const,
              confidence: 72,
              explanation: 'Both describe UPI payment failing at checkout.',
              evidence: [{ type: 'bug' as const, id: a, field: 'title' }],
            }))
        const v = await submitBug(c.tester2, w.projectA.id, {
          ...UPI_500.vague,
          title: 'UPI pay broken at checkout (fac)',
        })
        const vIssue = (await settleBug(v)).issueId
        expect(vIssue).not.toBe(issueId)
        const proposal = await prisma.triageMatch.findFirstOrThrow({
          where: { bugId: v, candidateBugId: a, method: 'AI', state: 'PROPOSED' },
        })
        // Accepted on the new report's own page: it joins the established group, which stays whole (P5 fix), and its
        // now-empty issue is merged into the group's.
        await decide(vIssue, { action: 'ACCEPT_MATCH', matchId: proposal.id }).then((r) =>
          expect(r.status).toBe(200),
        )
        expect(await Promise.all([a, b, v].map(issueOf))).toEqual([issueId, issueId, issueId])
        expect((await detail(vIssue)).issue).toMatchObject({
          status: 'MERGED',
          mergedIntoId: issueId,
        })

        // 5-6. Severity and priority are recommended; root cause and impact are explained, with evidence.
        let d = await detail(issueId)
        expect(d.reports).toHaveLength(3)
        expect(d.assessment.recommended.severity).toBe('CRITICAL')
        expect(d.assessment.factors.length).toBeGreaterThan(0)
        const cause = d.recommendations.latest.find(
          (r: { kind: string }) => r.kind === 'ROOT_CAUSE',
        )
        expect(cause.state).toBe('PROPOSED')
        expect(cause.evidence.length).toBeGreaterThan(0)
        expect(JSON.stringify(d.impact.endpoints)).toContain('/api/fac/upi')
        expect(d.impact.testCases.map((t: { id: string }) => t.id)).toContain(tc.id)

        // 7. The PM acts: accepts the cause, overrides priority, confirms, assigns a developer, files it in Jira.
        await decide(issueId, { action: 'ACCEPT_RECOMMENDATION', recommendationId: cause.id }).then(
          (r) => expect(r.status).toBe(200),
        )
        await decide(issueId, {
          action: 'SET_PRIORITY',
          priority: 'P1',
          note: 'A workaround exists',
        }).then((r) => expect(r.status).toBe(200))
        await decide(issueId, { action: 'CONFIRM' }).then((r) => expect(r.status).toBe(200))
        expect(await Promise.all([a, b, v].map(bugStatus))).toEqual([
          'CONFIRMED',
          'CONFIRMED',
          'CONFIRMED',
        ])
        await decide(issueId, { action: 'ASSIGN', assigneeId: w.customerA.id }).then((r) =>
          expect(r.status).toBe(200),
        )
        await eventually('assigned notice', async () =>
          eventsOf(await triageNotices(w.customerA.id, issueId)).includes('assigned') ? true : null,
        )
        const exported = await c.pm.post(`/v1/bug-tracker/triage-issues/${issueId}/export`)
        expect(exported.status, JSON.stringify(exported.body)).toBe(201)
        expect(posted).toHaveLength(1)
        const body = JSON.stringify(posted[0]!.fields)
        expect(body).toContain('Choose UPI and enter a UPI id') // reproduction steps
        expect(body).toContain('null UPI handle') // the accepted root cause
        expect(body).toContain(`/app/triage/${issueId}`)
        expect(body).not.toContain('tester-2@test.local')
        expect(body).not.toContain('TSecond')
        const rows = await prisma.bugExternalIssue.findMany({ where: { bugId: { in: [a, b, v] } } })
        expect(rows.map((r) => r.key)).toEqual(['QA-1', 'QA-1', 'QA-1'])

        // 8. The developer resolves it; Jira says Done; nothing moves on its own.
        await decide(issueId, { action: 'MARK_FIXED', note: 'Fixed in 2.5.0' }, c.customerA).then(
          (r) => expect(r.status).toBe(200),
        )
        remote.set('QA-1', 'done')
        await prisma.bugExternalIssue.updateMany({
          where: { key: 'QA-1' },
          data: { checkedAt: null },
        })
        await c.pm.post(`/v1/bug-tracker/triage-issues/${issueId}/check`).expect(200)
        d = await detail(issueId)
        expect(d.issue.status).toBe('FIXED')
        expect(
          d.externalIssues.every((x: { remoteCategory: string }) => x.remoteCategory === 'done'),
        ).toBe(true)

        // 9. Retesting verifies the fix: the linked case is in the retest set, the tester re-runs it, reporters verify.
        await decide(issueId, { action: 'SEND_RETEST' }).then((r) => expect(r.status).toBe(200))
        await eventually('retest ask', () =>
          prisma.notification.findFirst({
            where: {
              userId: w.testerActive.id,
              title: { startsWith: 'Retest after a fix: ' },
              body: { contains: 'FAC pay with UPI' },
            },
          }),
        )
        await c.tester.post(`/v1/test-cases/${tc.id}/reports`, { result: 'PASS' }).expect(201)
        await c.tester.post(`/v1/bugs/${a}/status`, { status: 'VERIFIED' }).expect(200)
        await c.tester2.post(`/v1/bugs/${b}/status`, { status: 'VERIFIED' }).expect(200)
        await c.tester2.post(`/v1/bugs/${v}/status`, { status: 'VERIFIED' }).expect(200)
        await eventually('verified', async () =>
          (await detail(issueId)).issue.status === 'VERIFIED' ? true : null,
        )
        d = await detail(issueId)
        expect(d.regression.rounds[0].outcome).toBe('VERIFIED')
        expect(d.regression.rounds[0].testCaseIds).toContain(tc.id)

        // 10. The defect comes back: recognised as the same issue, reopened, history and people updated.
        const again = await submitBug(c.tester, w.projectA.id, tagged(UPI_500.first, tag))
        expect((await settleBug(again)).issueId).toBe(issueId)
        d = await detail(issueId)
        expect(d.issue.status).toBe('REOPENED')
        expect(
          d.recurrences.map((r: { bugId: string; kind: string }) => [r.bugId, r.kind]),
        ).toContainEqual([again, 'RECURRED_AFTER_FIX'])
        expect(d.history.returnedAfterFix.map((r: { bugId: string }) => r.bugId)).toContain(again)
        expect(d.jira.hint).toBe('jiraDone') // Jira still says Done while the issue is open here: a person decides
        for (const who of [w.pm.id, w.customerA.id]) {
          await eventually(`reopened for ${who}`, async () =>
            eventsOf(await triageNotices(who, issueId)).includes('reopened') ? true : null,
          )
        }
        expect(await triageNotices(w.testerActive.id)).toEqual([])
        const report = (await c.pm.get(`/v1/triage/report?projectId=${w.projectA.id}`).expect(200))
          .body.data
        expect(report.jira.issuesInJira).toBeGreaterThanOrEqual(1)
        expect(report.retest.verified).toBeGreaterThanOrEqual(1)
      } finally {
        setOutboundCheckForTests(false)
        await new Promise<void>((r) => fake.close(() => r()))
      }
    },
    120_000,
  )
})
