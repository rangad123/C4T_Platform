import { beforeAll, describe, expect, it } from 'vitest'
import { prisma } from '../../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../../helpers/fixtures.js'
import { Client } from '../../helpers/client.js'
import {
  makeBug,
  makeIssue,
  makeManagerOfA,
  makeRecommendation,
} from '../../helpers/triage-fixtures.js'
import { assessIssues, loadPriorityFacts } from '../../../src/modules/triage/priority/index.js'

/**
 * Prioritisation over real rows (PHASE_2_DESIGN §3, acceptance point 8): the facts come only from live,
 * same-project rows; the fix order is exact for known facts; closed issues are left out; a shared error
 * signature forms a root-cause group and a LIKELY_DUPLICATE match does not; the list's fixOrder sort
 * follows the engine and testers never see it. Expected values come from the points table.
 */

let world: World
let managerEmail: string
const ids: Record<string, string> = {}
const bugs: Record<string, string> = {}

async function issueWith(
  name: string,
  bug: Record<string, unknown>,
  opts: { project?: 'A' | 'B' } = {},
) {
  const made = await makeIssue(world, opts)
  await prisma.bug.update({ where: { id: made.bug.id }, data: bug })
  ids[name] = made.issueId
  bugs[name] = made.bug.id
  return made
}

const testCase = (title: string) => ({
  buildId: world.projectA.buildId,
  title,
  description: `${title} flow`,
  steps: '1. Open 2. Submit',
  expectedResult: 'It works',
  createdById: world.admin.id,
})

async function profile(
  bugId: string,
  projectId: string,
  errorSignature: string | null,
  missingInfo: string[] = [],
) {
  await prisma.triageReportProfile.upsert({
    where: { bugId },
    create: {
      bugId,
      projectId,
      version: 1,
      contentHash: `h-${bugId}`,
      errorSignature,
      environment: { browser: 'Chrome', os: 'Windows', device: null },
      evidence: [],
      missingInfo,
    },
    update: { errorSignature, missingInfo },
  })
}

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
  managerEmail = (await makeManagerOfA(world)).email
  const A = world.projectA.id

  // crash: High 40 + always 10 = 50 → P1
  await issueWith('crash', { type: 'CRASH', reproducibility: 'ALWAYS', severity: 'MEDIUM' })
  // security: Critical 60 + once 0 = 60 → P1
  await issueWith('security', { type: 'SECURITY', reproducibility: 'ONCE', severity: 'LOW' })
  // recurring: Medium 20 + sometimes 5 + history 10 = 35 → P2
  await issueWith('recurring', {
    type: 'FUNCTIONAL',
    reproducibility: 'SOMETIMES',
    severity: 'MEDIUM',
  })
  await prisma.triageRecurrence.create({
    data: {
      projectId: A,
      issueId: ids.recurring!,
      bugId: bugs.recurring!,
      kind: 'REOPENED',
      previousStatus: 'FIXED',
    },
  })
  // cosmetic: UI Low 5 + once 0 = 5 → P3, but the PM set P0
  await issueWith('cosmetic', { type: 'UI', reproducibility: 'ONCE', severity: 'LOW' })
  await prisma.triageIssue.update({ where: { id: ids.cosmetic! }, data: { priority: 'P0' } })
  // closed ones never rank
  await issueWith('fixed', { type: 'SECURITY', reproducibility: 'ALWAYS' })
  await prisma.triageIssue.update({ where: { id: ids.fixed! }, data: { status: 'FIXED' } })
  await issueWith('verified', { type: 'SECURITY', reproducibility: 'ALWAYS' })
  await prisma.triageIssue.update({ where: { id: ids.verified! }, data: { status: 'VERIFIED' } })

  // Same signature as `crash` on project B: never crosses the wall.
  await issueWith('other', { type: 'SECURITY', reproducibility: 'ALWAYS' }, { project: 'B' })
})

describe('facts come only from live, same-project rows', () => {
  it('another project’s issue id yields nothing', async () => {
    const facts = await loadPriorityFacts(world.projectA.id, [ids.other!, ids.crash!])
    expect([...facts.keys()]).toEqual([ids.crash])
  })

  it('a deleted member, rejected or superseded AI rows and an execution on a deleted test case are not used', async () => {
    const A = world.projectA.id
    const issueId = ids.recurring!
    const gone = await makeBug(world)
    await prisma.triageIssueReport.create({
      data: { issueId, bugId: gone.id, projectId: A, source: 'HUMAN' },
    })
    await prisma.bug.update({
      where: { id: gone.id },
      data: { type: 'SECURITY', deletedAt: new Date() },
    })

    const rejected = await makeRecommendation(issueId, A, 'SEVERITY', { severity: 'CRITICAL' })
    await prisma.triageRecommendation.update({
      where: { id: rejected.id },
      data: { state: 'REJECTED' },
    })
    const old = await makeRecommendation(issueId, A, 'SEVERITY', { severity: 'CRITICAL' })
    await prisma.triageRecommendation.update({
      where: { id: old.id },
      data: { state: 'SUPERSEDED' },
    })

    const tc = await prisma.testCase.create({
      data: { ...testCase('Pay'), deletedAt: new Date() },
    })
    await prisma.testReport.create({
      data: {
        testCaseId: tc.id,
        buildId: world.projectA.buildId,
        testerId: world.testerActive.id,
        result: 'BLOCKED',
        linkedBugId: bugs.recurring!,
      },
    })

    const f = (await loadPriorityFacts(A, [issueId])).get(issueId)!
    expect(f.members.map((m) => m.bugId)).toEqual([bugs.recurring])
    expect(f.aiSeverity).toBeNull()
    expect(f.aiConfidences).toEqual([])
    expect(f.executions).toEqual({ fail: 0, blocked: 0, refs: [] })
    expect(f.recurrenceCount).toBe(1)
  })

  it('a pre-triage reopen in BugStatusHistory (via P2B history) adds the +10 history line and nothing is lowered', async () => {
    const { issueId, bug } = await makeIssue(world)
    await prisma.triageIssue.update({ where: { id: issueId }, data: { status: 'FIXED' } }) // keeps it out of the fix order
    const before = (await assessIssues(world.projectA.id, [issueId])).assessments.get(issueId)!
    await prisma.bugStatusHistory.createMany({
      data: [
        {
          bugId: bug.id,
          changedById: world.admin.id,
          fromStatus: 'IN_PROGRESS',
          toStatus: 'FIXED',
          createdAt: new Date(Date.now() - 86_400_000),
        },
        { bugId: bug.id, changedById: world.admin.id, fromStatus: 'FIXED', toStatus: 'REOPENED' },
      ],
    })
    const after = (await assessIssues(world.projectA.id, [issueId])).assessments.get(issueId)!
    expect(after.factors.find((f) => f.code === 'HISTORY_RETURNED')).toMatchObject({
      points: 10,
      source: 'history',
    })
    expect(after.recommended.score).toBe(before.recommended.score + 10)
    const row = await prisma.triageIssue.findUniqueOrThrow({ where: { id: issueId } })
    expect([row.status, row.severity, row.priority]).toEqual(['FIXED', null, null])
  })

  it('reads the latest live AI IMPACT flags and SEVERITY, and a linked BLOCKED execution', async () => {
    const A = world.projectA.id
    const issueId = ids.crash!
    const rec = await makeRecommendation(issueId, A, 'SEVERITY', { severity: 'HIGH' })
    const tc = await prisma.testCase.create({ data: testCase('Checkout') })
    const tr = await prisma.testReport.create({
      data: {
        testCaseId: tc.id,
        buildId: world.projectA.buildId,
        testerId: world.testerActive.id,
        result: 'FAIL',
        linkedBugId: bugs.crash!,
      },
    })
    const f = (await loadPriorityFacts(A, [issueId])).get(issueId)!
    expect(f.aiSeverity).toMatchObject({
      severity: 'HIGH',
      confidence: 70,
      state: 'PROPOSED',
      recommendationId: rec.id,
    })
    expect(f.executions).toEqual({
      fail: 1,
      blocked: 0,
      refs: [{ type: 'testReport', id: tr.id, field: 'FAIL' }],
    })
    expect(f.members[0]).toMatchObject({
      type: 'CRASH',
      reproducibility: 'ALWAYS',
      hasAttachment: false,
    })
  })

  it('an AI impact flag counts only at 80% or more, or once a person accepted it, and only while the report it quotes is in the issue', async () => {
    const A = world.projectA.id
    const { issueId, bug } = await makeIssue(world)
    await prisma.triageIssue.update({ where: { id: issueId }, data: { status: 'FIXED' } }) // keeps it out of the fix order
    const flagsAt = async (
      confidence: number,
      quotedBugId: string,
      state: 'PROPOSED' | 'ACCEPTED' = 'PROPOSED',
    ) => {
      await prisma.triageRecommendation.deleteMany({ where: { issueId } })
      const run = await prisma.triageRun.create({
        data: { projectId: A, kind: 'ANALYSE', issueId, status: 'DONE' },
      })
      const evidence = {
        type: 'bug',
        id: quotedBugId,
        field: 'actualResult',
        quote: 'the form clears',
      }
      await prisma.triageRecommendation.create({
        data: {
          projectId: A,
          issueId,
          runId: run.id,
          kind: 'IMPACT',
          value: { text: 'Input is lost.', flags: [{ flag: 'DATA_LOSS', evidence }] },
          rationale: 'r',
          evidence: [evidence],
          confidence,
          source: 'AI',
          state,
        },
      })
      return (await loadPriorityFacts(A, [issueId])).get(issueId)!.aiFlags.map((f) => f.flag)
    }
    expect(await flagsAt(10, bug.id)).toEqual([])
    expect(await flagsAt(79, bug.id)).toEqual([])
    expect(await flagsAt(10, bug.id, 'ACCEPTED')).toEqual(['DATA_LOSS'])
    expect(await flagsAt(80, bug.id)).toEqual(['DATA_LOSS'])
    // A quote from a report that is not (or no longer) in the issue.
    expect(await flagsAt(90, world.bugA.id)).toEqual([])
  })
})

describe('fix order', () => {
  it('ranks open issues exactly: the PM’s P0 first, then P1 by score, then P2; closed issues left out', async () => {
    const { fixOrder, assessments } = await assessIssues(world.projectA.id)
    expect(fixOrder.map((e) => e.issueId)).toEqual([
      ids.cosmetic,
      ids.security,
      ids.crash,
      ids.recurring,
    ])
    expect(fixOrder.map((e) => e.rank)).toEqual([1, 2, 3, 4])
    expect(fixOrder.map((e) => [e.priority, e.score])).toEqual([
      ['P0', 5],
      ['P1', 60],
      ['P1', 50],
      ['P2', 35],
    ])
    // The engine's own view of the PM's issue is kept and the issue row is untouched.
    expect(assessments.get(ids.cosmetic!)!.recommended.priority).toBe('P3')
    expect(assessments.get(ids.cosmetic!)!.effective.source).toBe('human')
    const row = await prisma.triageIssue.findUniqueOrThrow({ where: { id: ids.crash! } })
    expect([row.severity, row.priority]).toEqual([null, null])
  })

  it('GET /issues?sort=fixOrder follows the engine for the project side; a tester gets 404', async () => {
    for (const email of ['admin@test.local', managerEmail, 'customer-a@test.local']) {
      const c = await Client.signIn(email)
      const res = await c.get(`/v1/triage/issues?projectId=${world.projectA.id}&sort=fixOrder`)
      expect(res.status, email).toBe(200)
      expect(
        res.body.data.map((r: { id: string }) => r.id),
        email,
      ).toEqual([ids.cosmetic, ids.security, ids.crash, ids.recurring])
    }
    const t = await Client.signIn('tester-active@test.local')
    const res = await t.get(`/v1/triage/issues?projectId=${world.projectA.id}&sort=fixOrder`)
    expect(res.status).toBe(404)
  })
})

describe('root-cause groups', () => {
  it('a shared error signature joins two open issues; the same signature in project B does not join', async () => {
    const sig = 'TypeError: Cannot read properties of undefined (reading total)'
    await profile(bugs.crash!, world.projectA.id, sig)
    await profile(bugs.recurring!, world.projectA.id, sig)
    await profile(bugs.other!, world.projectB.id, sig)
    const { groups, fixOrder } = await assessIssues(world.projectA.id)
    expect(groups).toHaveLength(1)
    expect([...groups[0]!.issueIds].sort()).toEqual([ids.crash, ids.recurring].sort())
    expect(groups[0]!.bestPriority).toBe('P1')
    expect(fixOrder.find((e) => e.issueId === ids.crash)!.groupKey).toBe(groups[0]!.groupKey)
    expect(fixOrder.find((e) => e.issueId === ids.security)!.groupKey).toBeNull()
  })

  it('a LIKELY_DUPLICATE match forms no group', async () => {
    await prisma.triageReportProfile.updateMany({
      where: { projectId: world.projectA.id },
      data: { errorSignature: null },
    })
    await prisma.triageMatch.create({
      data: {
        projectId: world.projectA.id,
        bugId: bugs.security!,
        candidateBugId: bugs.cosmetic!,
        kind: 'LIKELY_DUPLICATE',
        method: 'SYSTEM',
        confidence: 80,
        signals: {},
        explanation: 'Same steps and endpoint.',
      },
    })
    const { groups } = await assessIssues(world.projectA.id)
    expect(groups).toEqual([])
  })
})

describe('what the AI sets', () => {
  it('the list shows the AI category, severity and priority, and filters by the AI category', async () => {
    const A = world.projectA.id
    const made = await issueWith('aiSet', { type: 'UI', severity: 'LOW' })
    await makeRecommendation(made.issueId, A, 'CLASSIFICATION', { category: 'SECURITY' })
    await makeRecommendation(made.issueId, A, 'SEVERITY', { severity: 'CRITICAL' })
    await makeRecommendation(made.issueId, A, 'PRIORITY', { priority: 'P0', factors: [] })
    const f = (await loadPriorityFacts(A, [made.issueId])).get(made.issueId)!
    expect(f.aiCategory).toMatchObject({ category: 'SECURITY', confidence: 70 })
    expect(f.aiPriority).toMatchObject({ priority: 'P0', confidence: 70 })

    const admin = await Client.signIn('admin@test.local')
    const res = await admin.get(`/v1/triage/issues?projectId=${A}&category=SECURITY`)
    expect(res.status).toBe(200)
    const row = res.body.data.find((r: { id: string }) => r.id === made.issueId)
    // The tester filed it as a Low UI report; triage says Critical, P0, Security.
    expect(row).toMatchObject({ category: 'SECURITY' })
    expect(row.recommended).toMatchObject({ severity: 'CRITICAL', priority: 'P0' })
    // The tester's own type no longer matches the filter, the AI's does.
    const ui = await admin.get(`/v1/triage/issues?projectId=${A}&category=UI`)
    expect(ui.body.data.some((r: { id: string }) => r.id === made.issueId)).toBe(false)
  })
})
