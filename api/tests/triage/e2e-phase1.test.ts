import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { prisma } from '../../src/lib/prisma.js'
import { resetDatabase } from '../helpers/fixtures.js'
import {
  FABRICATED_IMPACT,
  FAKE_MODEL,
  INTEGRATED,
  ScriptedAi,
  SEARCH_EMPTY,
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
  type Clients,
  type TriageWorld,
} from './e2e-helpers.js'

/**
 * BT1-INT: the seven Phase 1 integration checks (PROGRAMME.md "Phase 1
 * integration"), end to end through the real HTTP routes and the real
 * detached pipeline. Only the AI is scripted.
 *
 * The tests run in order and build on each other (one defect, told by two
 * testers, plus a look-alike and an old report). Tests that need the lanes'
 * code are `todo` until every lane has landed; then they run.
 */

let w: TriageWorld
let c: Clients
const ai = new ScriptedAi()

/** Shared across the ordered checks. */
const s = {
  firstBug: '',
  firstIssue: '',
  dupBug: '',
  lookalikeBug: '',
  lookalikeIssue: '',
}

beforeAll(async () => {
  await resetDatabase()
  w = await seedTriageWorld()
  c = await signInAll(w)
  if (INTEGRATED) await setScriptedAi(ai)
}, 120_000)

afterAll(async () => {
  if (INTEGRATED) await setScriptedAi(null)
  await prisma.$disconnect()
})

describe('1. a bug report enters triage', () => {
  itInt(
    'a tester submission is normalised and placed into triage without anyone asking',
    async () => {
      s.firstBug = await submitBug(c.tester, w.projectA.id, UPI_500.first)
      s.firstIssue = (await settleBug(s.firstBug)).issueId

      const ingest = await prisma.triageRun.findFirstOrThrow({
        where: { bugId: s.firstBug, kind: 'INGEST' },
      })
      expect(ingest.status).toBe('DONE')
      expect(ingest.payerId).toBeNull() // INGEST never uses AI, so nobody pays

      const view = await c.pm.get(`/v1/triage/bugs/${s.firstBug}`).expect(200)
      expect(view.body.data.issue.id).toBe(s.firstIssue)
      // Facts come from the report itself, nothing invented.
      expect(view.body.data.profile.errorSignature).toMatch(/http 500|typeerror/)
      expect(view.body.data.profile.endpoints).toContain('POST /api/payments/upi/:id')
      expect(view.body.data.profile.environment.browser).toMatch(/chrome/i)
    },
  )
})

describe('2. analysis completes', () => {
  itInt(
    "AI analysis runs automatically on the project manager's key, never the tester's",
    async () => {
      const runs = await prisma.triageRun.findMany({
        where: { issueId: s.firstIssue, kind: 'ANALYSE' },
      })
      expect(runs).toHaveLength(1)
      expect(runs[0]!.status).toBe('DONE')
      expect(runs[0]!.payerId).toBe(w.pm.id)
      expect(runs[0]!.model).toBe(FAKE_MODEL)
      expect(runs[0]!.promptVersion).toBe('triage-analyse/1')

      const analyseCalls = ai.calls.filter((x) => x.task === 'analyse')
      expect(analyseCalls.map((x) => x.userId)).toEqual([w.pm.id])
      expect(analyseCalls.some((x) => x.userId === w.testerActive.id)).toBe(false)

      const run = await c.pm.get(`/v1/triage/runs/${runs[0]!.id}`).expect(200)
      expect(run.body.data.status).toBe('DONE')
      // Runs never show usage or cost.
      expect(JSON.stringify(run.body.data)).not.toMatch(/cost|usage|token/i)
    },
  )

  itInt(
    'a manager can run the analysis again on demand (202, finishes DONE or unchanged)',
    async () => {
      const res = await c.pm.post(`/v1/triage/issues/${s.firstIssue}/analyse`, {}).expect(202)
      const runId = res.body.data.id as string
      const run = await settleRun(runId)
      expect(run.status).toBe('DONE')
      expect(run.payerId).toBe(w.pm.id)
    },
  )
})

describe('3. duplicate detection finds an existing issue', () => {
  itInt(
    'the same failure from another tester, in other words, joins the existing issue automatically',
    async () => {
      s.dupBug = await submitBug(c.tester2, w.projectA.id, UPI_500.sameDifferentWords)
      const { issueId } = await settleBug(s.dupBug)
      expect(issueId).toBe(s.firstIssue)

      const detail = await c.pm.get(`/v1/triage/issues/${s.firstIssue}`).expect(200)
      const reports = detail.body.data.reports as {
        bugId: string
        source: string
        matchId: string | null
      }[]
      expect(reports.map((r) => r.bugId).sort()).toEqual([s.firstBug, s.dupBug].sort())
      const attached = reports.find((r) => r.bugId === s.dupBug)!
      expect(attached.source).toBe('SYSTEM')
      expect(attached.matchId).toBeTruthy()

      const match = (
        detail.body.data.matches as {
          id: string
          kind: string
          explanation: string
          signals: { signal: string }[]
        }[]
      ).find((m) => m.id === attached.matchId)!
      expect(match.kind).toBe('EXACT_DUPLICATE')
      expect(match.explanation.length).toBeGreaterThan(10)
      expect(match.signals.map((x) => x.signal)).toContain('errorSignature')

      // Visible and undoable: a SYSTEM LINK_REPORT decision is on record.
      const decisions = detail.body.data.decisions as {
        action: string
        source: string
        bugId: string | null
      }[]
      expect(
        decisions.some(
          (d) => d.action === 'LINK_REPORT' && d.source === 'SYSTEM' && d.bugId === s.dupBug,
        ),
      ).toBe(true)

      // The original bug report is not rewritten by an automatic attach.
      const bug = await prisma.bug.findUniqueOrThrow({ where: { id: s.dupBug } })
      expect(bug.status).toBe('NEW')
      expect(bug.duplicateOfId).toBeNull()
      expect(bug.title).toBe(UPI_500.sameDifferentWords.title)
    },
  )

  itInt('a look-alike with the same title but a different failure is NOT merged', async () => {
    s.lookalikeBug = await submitBug(c.tester2, w.projectA.id, UPI_LOOKALIKE)
    s.lookalikeIssue = (await settleBug(s.lookalikeBug)).issueId
    expect(s.lookalikeIssue).not.toBe(s.firstIssue)
    const exact = await prisma.triageMatch.count({
      where: { bugId: s.lookalikeBug, kind: 'EXACT_DUPLICATE' },
    })
    expect(exact).toBe(0)
  })
})

describe('4. new triage issues are created', () => {
  itInt(
    'a new defect gets its own issue: reference, NEW, no human severity/priority yet',
    async () => {
      const bugId = await submitBug(c.tester, w.projectA.id, SEARCH_EMPTY)
      const { issueId } = await settleBug(bugId)
      expect([s.firstIssue, s.lookalikeIssue]).not.toContain(issueId)

      const detail = await c.pm.get(`/v1/triage/issues/${issueId}`).expect(200)
      const issue = detail.body.data.issue
      expect(issue.reference).toMatch(/^TRI-\d{4}-\d{5}$/)
      expect(issue.status).toBe('NEW')
      expect(issue.projectId).toBe(w.projectA.id)
      expect(issue.severity).toBeNull()
      expect(issue.priority).toBeNull()
      expect(issue.reportCount).toBe(1)
      const created = detail.body.data.decisions.find(
        (d: { action: string }) => d.action === 'CREATE_ISSUE',
      )
      expect(created.source).toBe('SYSTEM')

      const list = await c.pm.get(`/v1/triage/issues?projectId=${w.projectA.id}`).expect(200)
      const ids = (list.body.data as { id: string }[]).map((i) => i.id)
      expect(ids).toEqual(expect.arrayContaining([s.firstIssue, s.lookalikeIssue, issueId]))
      expect(list.body.meta).toBeTruthy()
    },
  )
})

describe('5. existing reports are linked', () => {
  itInt('a manager links a report that predates triage, and marks it a duplicate', async () => {
    // bugA was created straight in the database (seedWorld): never ingested.
    expect(await issueOf(w.bugA.id)).toBeNull()

    await c.pm
      .post(`/v1/triage/issues/${s.firstIssue}/decisions`, {
        action: 'LINK_REPORT',
        bugId: w.bugA.id,
        markDuplicate: true,
      })
      .expect(200)
    expect(await issueOf(w.bugA.id)).toBe(s.firstIssue)

    const bug = await prisma.bug.findUniqueOrThrow({ where: { id: w.bugA.id } })
    expect(bug.status).toBe('DUPLICATE')
    // duplicateOfId = the issue's earliest OTHER report. bugA is older than every
    // member, so a naive "earliest report" would point it at itself.
    expect(bug.duplicateOfId).not.toBe(w.bugA.id)
    expect([s.firstBug, s.dupBug]).toContain(bug.duplicateOfId)

    const decision = await prisma.triageDecision.findFirstOrThrow({
      where: { issueId: s.firstIssue, action: 'LINK_REPORT', bugId: w.bugA.id },
    })
    expect(decision.source).toBe('HUMAN')
    expect(decision.actorId).toBe(w.pm.id)
  })

  itInt(
    'a report in another issue moves only by an explicit separate/link, never silently into two',
    async () => {
      await c.pm
        .post(`/v1/triage/issues/${s.firstIssue}/decisions`, {
          action: 'LINK_REPORT',
          bugId: s.lookalikeBug,
        })
        .expect((r) => expect([200, 409]).toContain(r.status))
      // Whatever the answer, the report belongs to exactly one issue.
      expect(await prisma.triageIssueReport.count({ where: { bugId: s.lookalikeBug } })).toBe(1)
    },
  )

  itInt('a report from another project cannot be linked', async () => {
    const other = await prisma.bug.create({
      data: {
        reference: 'BUG-TEST-B-0001',
        projectId: w.projectB.id,
        buildId: w.projectB.buildId,
        reportedById: w.testerOther.id,
        title: 'Project B checkout fails',
        description: 'Different customer, same words',
        stepsToReproduce: '1. Pay',
        severity: 'HIGH',
        status: 'NEW',
      },
    })
    const res = await c.pm.post(`/v1/triage/issues/${s.firstIssue}/decisions`, {
      action: 'LINK_REPORT',
      bugId: other.id,
    })
    expect([404, 409]).toContain(res.status)
    expect(await issueOf(other.id)).toBeNull()
  })
})

describe('6. recommendations and evidence are persisted', () => {
  itInt(
    'each recommendation is stored with value, rationale, checked evidence, confidence, model and prompt',
    async () => {
      const detail = await c.pm.get(`/v1/triage/issues/${s.firstIssue}`).expect(200)
      const latest = detail.body.data.recommendations.latest as {
        id: string
        kind: string
        value: Record<string, unknown>
        evidence: { type: string; id: string }[]
        confidence: number
        source: string
        model: string
        promptVersion: string
        state: string
      }[]
      const kinds = latest.map((r) => r.kind)
      expect(kinds).toEqual(
        expect.arrayContaining(['SUMMARY', 'SEVERITY', 'PRIORITY', 'ROOT_CAUSE', 'INVESTIGATION']),
      )

      const memberIds = (detail.body.data.reports as { bugId: string }[]).map((r) => r.bugId)
      for (const r of latest) {
        expect(r.source).toBe('AI')
        expect(r.model).toBe(FAKE_MODEL)
        expect(r.promptVersion).toBe('triage-analyse/1')
        expect(r.confidence).toBeGreaterThanOrEqual(0)
        expect(r.evidence.length).toBeGreaterThan(0)
        for (const e of r.evidence) if (e.type === 'bug') expect(memberIds).toContain(e.id)
      }

      // The recommendation citing a row it was never shown is dropped, not stored.
      const impact = await prisma.triageRecommendation.findMany({
        where: { issueId: s.firstIssue, kind: 'IMPACT' },
      })
      expect(
        impact.filter((r) => JSON.stringify(r.value).includes(FABRICATED_IMPACT)),
      ).toHaveLength(0)

      // AI never decides: severity/priority stay null until a person does.
      expect(detail.body.data.issue.severity).toBeNull()
      expect(detail.body.data.issue.priority).toBeNull()

      // Re-analysis superseded the first run's PROPOSED rows; only one PROPOSED per kind.
      const proposedSeverity = await prisma.triageRecommendation.count({
        where: { issueId: s.firstIssue, kind: 'SEVERITY', state: 'PROPOSED' },
      })
      expect(proposedSeverity).toBe(1)
    },
  )

  itInt(
    'accepting the severity recommendation is a human decision that copies the value in',
    async () => {
      const rec = await prisma.triageRecommendation.findFirstOrThrow({
        where: { issueId: s.firstIssue, kind: 'SEVERITY', state: 'PROPOSED' },
      })
      const res = await c.pm
        .post(`/v1/triage/issues/${s.firstIssue}/decisions`, {
          action: 'ACCEPT_RECOMMENDATION',
          recommendationId: rec.id,
        })
        .expect(200)
      expect(res.body.data.issue.severity).toBe('CRITICAL')
      const after = await prisma.triageRecommendation.findUniqueOrThrow({ where: { id: rec.id } })
      expect(after.state).toBe('ACCEPTED')
      expect(after.decidedById).toBe(w.pm.id)
      const d = await prisma.triageDecision.findFirstOrThrow({
        where: { issueId: s.firstIssue, action: 'ACCEPT_RECOMMENDATION', recommendationId: rec.id },
      })
      expect(d.source).toBe('HUMAN')
    },
  )
})

describe('7. existing bug reporting still works', () => {
  it('a tester can still submit a bug; the response is the same shape as before', async () => {
    const res = await c.tester
      .post('/v1/bugs', {
        projectId: w.projectA.id,
        ...SEARCH_EMPTY,
        title: 'Search box loses focus on typing',
      })
      .expect(201)
    expect(res.body.data.status).toBe('NEW')
    expect(res.body.data.reference).toMatch(/^BUG-/)
    expect(res.body.data).not.toHaveProperty('triage')
    // Nothing is triaged until someone asks.
    expect(await prisma.triageRun.count({ where: { bugId: res.body.data.id as string } })).toBe(0)
  })

  it('a tester still cannot submit on a project they are not on', async () => {
    await c.tester.post('/v1/bugs', { projectId: w.projectB.id, ...SEARCH_EMPTY }).expect(403)
  })

  itInt('triage never rewrites the original report and testers see no triage routes', async () => {
    const bug = await c.tester.get(`/v1/bugs/${s.firstBug}`).expect(200)
    expect(bug.body.data.title).toBe(UPI_500.first.title)
    expect(bug.body.data.actualResult).toBe(UPI_500.first.actualResult)
    expect(bug.body.data.severity).toBe(UPI_500.first.severity) // issue severity CRITICAL did not leak back

    await c.tester.get(`/v1/triage/bugs/${s.firstBug}`).expect(404)
    await c.tester.get(`/v1/triage/issues/${s.firstIssue}`).expect(404)
    await c.tester.get(`/v1/triage/issues?projectId=${w.projectA.id}`).expect(404)
  })

  itInt('the bug status workflow still runs on a triaged bug', async () => {
    await c.admin
      .post(`/v1/bugs/${s.dupBug}/status`, { status: 'CONFIRMED', note: 'Reproduced' })
      .expect(200)
    await c.customerA.post(`/v1/bugs/${s.dupBug}/status`, { status: 'IN_PROGRESS' }).expect(200)
    const history = await prisma.bugStatusHistory.findMany({
      where: { bugId: s.dupBug },
      orderBy: { createdAt: 'asc' },
    })
    expect(history.map((h) => h.toStatus)).toEqual(
      expect.arrayContaining(['CONFIRMED', 'IN_PROGRESS']),
    )
    await settleBug(s.dupBug)
  })
})
