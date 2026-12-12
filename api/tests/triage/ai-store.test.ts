import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { prisma } from '../../src/lib/prisma.js'
import { storeRecommendations } from '../../src/modules/triage/ai/index.js'
import type { AnalysisInput, AnalysisOutput } from '../../src/modules/triage/triage.types.js'
import { resetDatabase, seedWorld, type World } from '../helpers/fixtures.js'

/** Recommendations as stored from one analysis: evidence-checked, traceable, superseding every older proposal, one project only. */

let w: World
let issueId = ''
let runId = ''
const META = { model: 'anthropic/claude-x', promptVersion: 'triage-analyse/1' }

async function issueOn(projectId: string, ref: string) {
  const now = new Date()
  return prisma.triageIssue.create({
    data: {
      reference: ref,
      projectId,
      title: 'Checkout fails',
      firstReportedAt: now,
      lastReportedAt: now,
    },
  })
}
const runOn = (projectId: string, issue: string) =>
  prisma.triageRun.create({
    data: { projectId, kind: 'ANALYSE', issueId: issue, payerId: w.admin.id },
  })

function inputOf(): AnalysisInput {
  return {
    projectId: w.projectA.id,
    issueId,
    reports: [
      {
        bugId: w.bugA.id,
        reference: w.bugA.reference,
        createdAt: new Date(),
        severity: 'HIGH',
        status: 'NEW',
        title: 'Checkout fails',
        description: 'Pay shows Error 500.',
        preCondition: null,
        stepsToReproduce: 'Press Pay',
        expectedResult: null,
        actualResult: 'Error 500',
        featureName: null,
        profile: null,
      },
    ],
    attachments: [],
    comments: [],
    testReports: [],
    matches: [],
  }
}
const ev = () => [
  { type: 'bug' as const, id: w.bugA.id, field: 'actualResult', quote: 'Error 500' },
]
const out = (): AnalysisOutput => ({
  SUMMARY: {
    value: { text: 'Paying fails.' },
    rationale: 'The report says so.',
    evidence: ev(),
    confidence: 80,
  },
  SEVERITY: {
    value: { severity: 'CRITICAL' },
    rationale: 'Nobody can pay.',
    evidence: ev(),
    confidence: 35,
  },
  ROOT_CAUSE: {
    value: { hypothesis: 'Cart service' },
    rationale: 'Guess.',
    evidence: [{ type: 'comment', id: 'not-in-input' }],
    confidence: 20,
  },
})

beforeEach(async () => {
  await resetDatabase()
  w = await seedWorld()
  issueId = (await issueOn(w.projectA.id, 'TRI-2026-00001')).id
  runId = (await runOn(w.projectA.id, issueId)).id
})
afterAll(() => prisma.$disconnect())

describe('storeRecommendations', () => {
  it('stores each checked item with value, rationale, evidence, confidence, model and prompt version, and drops unsupported ones', async () => {
    expect(await storeRecommendations(runId, inputOf(), out(), META)).toBe(2)
    const rows = await prisma.triageRecommendation.findMany({
      where: { runId },
      orderBy: { kind: 'asc' },
    })
    expect(rows.map((r) => r.kind)).toEqual(['SUMMARY', 'SEVERITY'])
    const sev = rows.find((r) => r.kind === 'SEVERITY')!
    expect(sev).toMatchObject({
      projectId: w.projectA.id,
      issueId,
      bugId: null,
      value: { severity: 'CRITICAL' },
      rationale: 'Nobody can pay.',
      evidence: ev(),
      confidence: 35,
      source: 'AI',
      state: 'PROPOSED',
      ...META,
    })
    // AI never decides: the issue's own severity stays unset.
    expect(
      (await prisma.triageIssue.findUniqueOrThrow({ where: { id: issueId } })).severity,
    ).toBeNull()
  })

  it('supersedes older proposals, also of kinds the new answer leaves out, never accepted or rejected ones', async () => {
    await storeRecommendations(runId, inputOf(), out(), META)
    await prisma.triageRecommendation.updateMany({
      where: { runId, kind: 'SUMMARY' },
      data: { state: 'ACCEPTED' },
    })
    const second = (await runOn(w.projectA.id, issueId)).id
    await storeRecommendations(
      second,
      inputOf(),
      { SUMMARY: out().SUMMARY, SEVERITY: out().SEVERITY },
      META,
    )
    const first = await prisma.triageRecommendation.findMany({ where: { runId } })
    expect(Object.fromEntries(first.map((r) => [r.kind, r.state]))).toEqual({
      SUMMARY: 'ACCEPTED',
      SEVERITY: 'SUPERSEDED',
    })
    expect(
      (await prisma.triageRecommendation.findMany({ where: { runId: second } })).map(
        (r) => r.state,
      ),
    ).toEqual(['PROPOSED', 'PROPOSED'])
    // A third answer with SUMMARY only clears the second run's SEVERITY: the AI no longer says it (owner).
    const third = (await runOn(w.projectA.id, issueId)).id
    await storeRecommendations(third, inputOf(), { SUMMARY: out().SUMMARY }, META)
    const again = await prisma.triageRecommendation.findMany({ where: { runId: second } })
    expect(Object.fromEntries(again.map((r) => [r.kind, r.state]))).toEqual({
      SUMMARY: 'SUPERSEDED',
      SEVERITY: 'SUPERSEDED',
    })
    expect(
      await prisma.triageRecommendation.count({
        where: { issueId, state: 'PROPOSED', kind: 'SEVERITY' },
      }),
    ).toBe(0)
  })

  it('refuses to store an analysis against a run or issue of another project', async () => {
    const otherIssue = (await issueOn(w.projectB.id, 'TRI-2026-00002')).id
    const otherRun = (await runOn(w.projectB.id, otherIssue)).id
    await expect(storeRecommendations(otherRun, inputOf(), out(), META)).rejects.toMatchObject({
      statusCode: 409,
    })
    await expect(
      storeRecommendations(runId, { ...inputOf(), issueId: otherIssue }, out(), META),
    ).rejects.toMatchObject({ statusCode: 409 })
    expect(await prisma.triageRecommendation.count()).toBe(0)
  })

  it('stores nothing for output that fails the schema', async () => {
    const bad = { SEVERITY: { ...out().SEVERITY!, confidence: 400 } } as AnalysisOutput
    await expect(storeRecommendations(runId, inputOf(), bad, META)).rejects.toThrow()
    expect(await prisma.triageRecommendation.count()).toBe(0)
  })
})
