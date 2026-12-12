import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { prisma } from '../../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../../helpers/fixtures.js'
import { makeBug, makeIssue, makeManagerOfA } from '../../helpers/triage-fixtures.js'
import { loadImpact, loadSharedCauseEdges } from '../../../src/modules/triage/impact/index.js'
import { setTriageAiForTests, type TriageAi } from '../../../src/modules/triage/ai/index.js'
import { executeRun } from '../../../src/modules/triage/lifecycle/index.js'
import { buildAnalysisInput } from '../../../src/modules/triage/ingest/index.js'
import {
  createIssueForReport,
  withProjectLock,
} from '../../../src/modules/triage/triage.service.js'
import type { AnalysisInput, AnalysisOutput } from '../../../src/modules/triage/triage.types.js'

/**
 * Impact against a real database (PHASE_2_DESIGN.md §1, acceptance 1-3): only relationships that rows in
 * the issue's own project support, shared-cause edges only from the four allowed signals, and the AI's
 * roles and flags only with a verbatim quote. Scripted AI only.
 */

let w: World
let seq = 0

beforeAll(async () => {
  await resetDatabase()
  w = await seedWorld()
}, 60_000)
afterAll(async () => {
  await prisma.$disconnect()
})
beforeEach(async () => {
  await prisma.triageRecommendation.deleteMany()
  await prisma.triageDecision.deleteMany()
  await prisma.triageIssueReport.deleteMany()
  await prisma.triageMatch.deleteMany()
  await prisma.triageRun.deleteMany()
  await prisma.triageIssue.deleteMany()
  await prisma.triageReportProfile.deleteMany()
  await prisma.testReport.deleteMany()
  await prisma.testCase.deleteMany()
  await prisma.testScenario.deleteMany()
})
afterEach(() => setTriageAiForTests(null))

type ProfileOver = Partial<{
  errorSignature: string | null
  urls: string[]
  endpoints: string[]
  stackFrames: string[]
  components: string[]
  environment: Record<string, string | null>
  testCaseId: string | null
}>
async function profile(bugId: string, projectId: string, over: ProfileOver = {}) {
  const data = {
    projectId,
    version: 1,
    contentHash: `h${++seq}`,
    errorSignature: null,
    urls: [],
    endpoints: [],
    stackFrames: [],
    components: [],
    environment: {},
    evidence: [],
    missingInfo: [],
    ...over,
  }
  await prisma.triageReportProfile.upsert({
    where: { bugId },
    create: { bugId, ...data },
    update: data,
  })
}

const buildOf = (p: 'A' | 'B') => (p === 'B' ? w.projectB.buildId : w.projectA.buildId)

async function testCase(
  title: string,
  o: {
    project?: 'A' | 'B'
    feature?: string
    scenarioId?: string
    deleted?: boolean
    buildId?: string
  } = {},
) {
  return prisma.testCase.create({
    data: {
      buildId: o.buildId ?? buildOf(o.project ?? 'A'),
      title,
      description: 'd',
      steps: 's',
      expectedResult: 'e',
      feature: o.feature ?? null,
      scenarioId: o.scenarioId ?? null,
      createdById: w.admin.id,
      deletedAt: o.deleted ? new Date() : null,
    },
  })
}
async function execution(
  testCaseId: string,
  o: {
    bugId?: string
    result?: 'PASS' | 'FAIL' | 'BLOCKED'
    browsers?: string
    devices?: string
    project?: 'A' | 'B'
  } = {},
) {
  return prisma.testReport.create({
    data: {
      testCaseId,
      buildId: buildOf(o.project ?? 'A'),
      testerId: w.testerActive.id,
      result: o.result ?? 'FAIL',
      browsers: o.browsers ?? null,
      devices: o.devices ?? null,
      linkedBugId: o.bugId ?? null,
    },
  })
}
/** Adds a fresh report of the same project to an existing issue. */
async function addReport(issueId: string, projectId: string) {
  const bug = await makeBug(w, { project: projectId === w.projectB.id ? 'B' : 'A' })
  await prisma.triageIssueReport.create({
    data: { issueId, bugId: bug.id, projectId, source: 'HUMAN' },
  })
  return bug
}
async function recommendation(
  issueId: string,
  projectId: string,
  kind: 'IMPACT' | 'ROOT_CAUSE',
  value: object,
  state: 'PROPOSED' | 'ACCEPTED' | 'REJECTED' = 'PROPOSED',
) {
  const run = await prisma.triageRun.create({
    data: { projectId, kind: 'ANALYSE', issueId, status: 'DONE' },
  })
  return prisma.triageRecommendation.create({
    data: {
      projectId,
      issueId,
      runId: run.id,
      kind,
      value: value as never,
      rationale: 'r',
      evidence: [{ type: 'bug', id: 'x' }],
      confidence: 60,
      source: 'AI',
      state,
    },
  })
}

describe('impact shows only data-backed relationships', () => {
  it('feature, profile pages and endpoints, linked execution -> case -> scenario, and environments with their sources', async () => {
    const feature = await prisma.feature.create({
      data: { projectId: w.projectA.id, buildId: w.projectA.buildId, name: 'Checkout' },
    })
    await prisma.build.update({
      where: { id: w.projectA.buildId },
      data: { targetBrowsers: ['Chrome', 'Safari'], targetDevices: ['Pixel 8'] },
    })
    const { issueId, bug } = await makeIssue(w)
    await prisma.bug.update({ where: { id: bug.id }, data: { featureId: feature.id } })
    await profile(bug.id, w.projectA.id, {
      urls: ['/cart/:id'],
      endpoints: ['POST /api/cart/:id/coupons'],
      components: ['cart-service'],
      environment: { browser: 'Chrome', os: 'Windows', device: null },
    })
    const scenario = await prisma.testScenario.create({
      data: { buildId: w.projectA.buildId, title: 'Buy with a coupon', createdById: w.admin.id },
    })
    const linkedCase = await testCase('Apply a coupon', { scenarioId: scenario.id })
    await testCase('Remove a coupon', { scenarioId: scenario.id })
    await testCase('Checkout totals', { feature: ' checkout ' })
    await testCase('Unrelated case')
    await testCase('Deleted checkout case', { feature: 'Checkout', deleted: true })
    const failed = await execution(linkedCase.id, {
      bugId: bug.id,
      browsers: 'Chrome 120 on Win 11',
    })
    const passed = await execution(linkedCase.id, { result: 'PASS', browsers: 'Firefox' })

    const v = await loadImpact(issueId)

    expect(v.functionality.map((f) => [f.basis, f.value]).sort()).toEqual([
      ['feature', 'Checkout'],
      ['profile', 'cart-service'],
    ])
    expect(v.functionality.find((f) => f.basis === 'feature')!.sources).toEqual([
      { type: 'bug', id: bug.id, field: 'featureName' },
    ])
    expect(v.pages).toEqual([
      {
        value: '/cart/:id',
        basis: 'profile',
        count: 1,
        sources: [{ type: 'profile', id: bug.id, field: 'urls' }],
      },
    ])
    expect(v.endpoints.map((e) => e.value)).toEqual(['POST /api/cart/:id/coupons'])
    expect(v.workflows.map((x) => [x.value, x.sources])).toEqual([
      ['Buy with a coupon', [{ type: 'testCase', id: linkedCase.id }]],
    ])
    expect(v.testCases.map((t) => [t.title, t.relation])).toEqual([
      ['Apply a coupon', 'linked'],
      ['Checkout totals', 'sameFeature'],
      ['Remove a coupon', 'sameScenario'],
    ])
    expect(v.executions.map((e) => [e.id, e.result, e.linked]).sort()).toEqual(
      [
        [failed.id, 'FAIL', true],
        [passed.id, 'PASS', false],
      ].sort(),
    )
    // Reported on: the report's own environment and the linked execution's free text, verbatim.
    expect(v.environments.reportedOn.map((r) => [r.basis, r.value])).toEqual([
      ['report', { browser: 'Chrome', os: 'Windows', device: null }],
      ['execution', { browser: 'Chrome 120 on Win 11', os: null, device: null }],
    ])
    // Targets nobody reported on are "not yet reported on", never "unaffected".
    expect(v.environments.notYetReportedOn).toEqual(['Safari', 'Pixel 8'])
    expect(v.roles).toEqual([])
    expect(v.sharedCause).toEqual([])
    await prisma.build.update({
      where: { id: w.projectA.buildId },
      data: { targetBrowsers: [], targetDevices: [] },
    })
  })

  it('an issue with no supporting rows gives empty lists, not guesses', async () => {
    const { issueId } = await makeIssue(w)
    await testCase('Some case in the same build', { feature: 'Checkout' })
    const v = await loadImpact(issueId)
    expect(v).toEqual({
      functionality: [],
      pages: [],
      endpoints: [],
      workflows: [],
      environments: { reportedOn: [], notYetReportedOn: [] },
      roles: [],
      testCases: [],
      executions: [],
      sharedCause: [],
    })
  })

  it('a same-feature case on another build is not related', async () => {
    const otherBuild = await prisma.build.create({
      data: { projectId: w.projectA.id, name: `Other ${++seq}` },
    })
    const feature = await prisma.feature.create({
      data: { projectId: w.projectA.id, buildId: w.projectA.buildId, name: `Search ${seq}` },
    })
    const { issueId, bug } = await makeIssue(w)
    await prisma.bug.update({ where: { id: bug.id }, data: { featureId: feature.id } })
    await testCase('Search on the other build', { feature: feature.name, buildId: otherBuild.id })
    const same = await testCase('Search on this build', { feature: feature.name })
    const v = await loadImpact(issueId)
    expect(v.testCases.map((t) => t.id)).toEqual([same.id])
  })

  it('a deleted report adds nothing', async () => {
    const { issueId, bug } = await makeIssue(w)
    const gone = await addReport(issueId, w.projectA.id)
    await profile(bug.id, w.projectA.id, { urls: ['/a'] })
    await profile(gone.id, w.projectA.id, { urls: ['/deleted-page'] })
    await prisma.bug.update({ where: { id: gone.id }, data: { deletedAt: new Date() } })
    expect((await loadImpact(issueId)).pages.map((p) => p.value)).toEqual(['/a'])
  })

  it('AI areas and roles show only while the IMPACT row is not rejected', async () => {
    const { issueId } = await makeIssue(w)
    const value = {
      text: 't',
      areas: ['Billing'],
      roles: [{ role: 'admin', evidence: { type: 'bug', id: 'x', quote: 'admin users' } }],
    }
    const rec = await recommendation(issueId, w.projectA.id, 'IMPACT', value)
    let v = await loadImpact(issueId)
    expect(v.functionality.map((f) => [f.basis, f.value])).toEqual([['ai', 'Billing']])
    expect(v.roles.map((r) => r.value)).toEqual(['admin'])
    await prisma.triageRecommendation.update({ where: { id: rec.id }, data: { state: 'REJECTED' } })
    v = await loadImpact(issueId)
    expect(v.functionality).toEqual([])
    expect(v.roles).toEqual([])
  })
})

describe('shared-cause issues', () => {
  async function twoIssues(project: 'A' | 'B' = 'A') {
    const a = await makeIssue(w, { project })
    const b = await makeIssue(w, { project })
    return { a, b, projectId: project === 'B' ? w.projectB.id : w.projectA.id }
  }
  async function match(
    bugId: string,
    candidateBugId: string,
    projectId: string,
    kind: 'RELATED' | 'LIKELY_DUPLICATE',
    state: 'PROPOSED' | 'REJECTED' = 'PROPOSED',
  ) {
    return prisma.triageMatch.create({
      data: {
        projectId,
        bugId,
        candidateBugId,
        kind,
        method: 'SYSTEM',
        confidence: 60,
        signals: [],
        explanation: 'Same endpoint fails',
        state,
      },
    })
  }

  it('a RELATED match across issues is an edge; a LIKELY_DUPLICATE one reads as maybe the same issue', async () => {
    const { a, b, projectId } = await twoIssues()
    const m = await match(b.bug.id, a.bug.id, projectId, 'RELATED')
    const edges = await loadSharedCauseEdges(projectId, [a.issueId])
    expect(edges).toEqual([
      {
        fromIssueId: a.issueId,
        toIssueId: b.issueId,
        reason: 'match',
        detail: 'Same endpoint fails',
        matchId: m.id,
        likelySame: false,
      },
    ])
    await prisma.triageMatch.update({ where: { id: m.id }, data: { kind: 'LIKELY_DUPLICATE' } })
    const [dup] = await loadSharedCauseEdges(projectId, [b.issueId])
    expect(dup).toMatchObject({ fromIssueId: b.issueId, toIssueId: a.issueId, likelySame: true })
    const view = await loadImpact(a.issueId)
    expect(view.sharedCause.map((e) => e.other.id)).toEqual([b.issueId])
  })

  it('a REJECTED match is no edge', async () => {
    const { a, b, projectId } = await twoIssues()
    await match(b.bug.id, a.bug.id, projectId, 'RELATED', 'REJECTED')
    expect(await loadSharedCauseEdges(projectId)).toEqual([])
  })

  it('an equal title, feature or url alone is no edge', async () => {
    const { a, b, projectId } = await twoIssues()
    await prisma.bug.updateMany({
      where: { id: { in: [a.bug.id, b.bug.id] } },
      data: { title: 'Pay button does nothing' },
    })
    await prisma.triageIssue.updateMany({
      where: { id: { in: [a.issueId, b.issueId] } },
      data: { title: 'Pay button does nothing' },
    })
    for (const x of [a, b])
      await profile(x.bug.id, projectId, { urls: ['/pay'], components: ['payments'] })
    expect(await loadSharedCauseEdges(projectId)).toEqual([])
    expect((await loadImpact(a.issueId)).sharedCause).toEqual([])
  })

  it('the same bare HTTP status alone is no edge', async () => {
    const { a, b, projectId } = await twoIssues()
    for (const x of [a, b])
      await profile(x.bug.id, projectId, { errorSignature: 'http 500 internal server error' })
    expect(await loadSharedCauseEdges(projectId)).toEqual([])
  })

  it('an equal error signature, an equal top stack frame and an equal accepted component are edges', async () => {
    const { a, b, projectId } = await twoIssues()
    const c = await makeIssue(w)
    const d = await makeIssue(w)
    await profile(a.bug.id, projectId, {
      errorSignature: 'TypeError: x is undefined',
      stackFrames: ['pay.js:10', 'app.js:1'],
    })
    await profile(b.bug.id, projectId, {
      errorSignature: 'typeerror: x is undefined ',
      stackFrames: ['other.js:3'],
    })
    await profile(c.bug.id, projectId, { stackFrames: ['pay.js:10'] })
    await recommendation(
      c.issueId,
      projectId,
      'ROOT_CAUSE',
      { hypothesis: 'h', component: 'Payments API' },
      'ACCEPTED',
    )
    await recommendation(
      d.issueId,
      projectId,
      'ROOT_CAUSE',
      { hypothesis: 'h', component: 'payments api' },
      'ACCEPTED',
    )
    // A proposed (not human-accepted) component makes no edge.
    await recommendation(
      a.issueId,
      projectId,
      'ROOT_CAUSE',
      { hypothesis: 'h', component: 'Payments API' },
      'PROPOSED',
    )

    const edges = (await loadSharedCauseEdges(projectId)).map((e) => [
      [e.fromIssueId, e.toIssueId].sort().join('|'),
      e.reason,
    ])
    const pair = (x: string, y: string) => [x, y].sort().join('|')
    expect(edges.sort()).toEqual(
      [
        [pair(a.issueId, b.issueId), 'errorSignature'],
        [pair(a.issueId, c.issueId), 'stackTop'],
        [pair(c.issueId, d.issueId), 'acceptedComponent'],
      ].sort(),
    )
  })

  it('two projects with identical signatures: no cross-project edge, case or execution', async () => {
    const a = await makeIssue(w, { project: 'A' })
    const b = await makeIssue(w, { project: 'B' })
    await profile(a.bug.id, w.projectA.id, { errorSignature: 'E1', stackFrames: ['f.js:1'] })
    await profile(b.bug.id, w.projectB.id, { errorSignature: 'E1', stackFrames: ['f.js:1'] })
    await recommendation(
      a.issueId,
      w.projectA.id,
      'ROOT_CAUSE',
      { hypothesis: 'h', component: 'Auth' },
      'ACCEPTED',
    )
    await recommendation(
      b.issueId,
      w.projectB.id,
      'ROOT_CAUSE',
      { hypothesis: 'h', component: 'Auth' },
      'ACCEPTED',
    )
    // A case of project B named in project A's profile, and a B execution of it.
    const caseB = await testCase('B only', { project: 'B' })
    await profile(a.bug.id, w.projectA.id, {
      errorSignature: 'E1',
      stackFrames: ['f.js:1'],
      testCaseId: caseB.id,
    })
    await execution(caseB.id, { project: 'B' })

    expect(await loadSharedCauseEdges(w.projectA.id)).toEqual([])
    expect(await loadSharedCauseEdges(w.projectB.id)).toEqual([])
    const v = await loadImpact(a.issueId)
    expect(v.sharedCause).toEqual([])
    expect(v.testCases).toEqual([])
    expect(v.executions).toEqual([])
  })
})

describe('AI v2 through the real analysis run (scripted AI)', () => {
  function scripted(
    output: (input: AnalysisInput) => AnalysisOutput,
    seen: AnalysisInput[] = [],
  ): TriageAi {
    return {
      analyse: (input) => {
        seen.push(input)
        return Promise.resolve({
          ok: true,
          model: 'scripted/fake',
          promptVersion: 'triage-analyse/2',
          output: output(input),
        })
      },
      keys: () => Promise.resolve({ ok: false, message: 'off' }),
      compare: () =>
        Promise.resolve({
          ok: true,
          model: 'scripted/fake',
          promptVersion: 'triage-compare/1',
          output: { verdicts: [] },
        }),
    }
  }

  it('stores only the role and flag whose quotes are in the input, and impact shows them', async () => {
    const manager = await makeManagerOfA(w)
    const bug = await makeBug(w)
    await prisma.bug.update({
      where: { id: bug.id },
      data: {
        actualResult:
          'Admin users lose the saved draft after the timeout. Reloading the page works around it.',
      },
    })
    const { issueId } = await withProjectLock(bug.projectId, (tx) =>
      createIssueForReport(tx, bug.id, { source: 'SYSTEM' }),
    )
    const ref = (quote: string) => ({
      type: 'bug' as const,
      id: bug.id,
      field: 'actualResult',
      quote,
    })
    const seen: AnalysisInput[] = []
    setTriageAiForTests(
      scripted(
        () => ({
          IMPACT: {
            value: {
              text: 'Admins lose drafts.',
              areas: ['Drafts'],
              roles: [
                { role: 'admin', evidence: ref('Admin users lose the saved draft') },
                { role: 'manager', evidence: ref('Managers cannot sign in') },
                { role: 'guest', evidence: ref('lose the saved draft') },
              ],
              flags: [
                { flag: 'DATA_LOSS', evidence: ref('lose the saved draft') },
                { flag: 'WORKAROUND', evidence: ref('Reloading the page works around it') },
                { flag: 'SECURITY', evidence: ref('the token leaks') },
              ],
            },
            rationale: 'From the actual result.',
            evidence: [ref('lose the saved draft')],
            confidence: 70,
          },
        }),
        seen,
      ),
    )
    const run = await prisma.triageRun.create({
      data: {
        projectId: bug.projectId,
        kind: 'ANALYSE',
        issueId,
        bugId: bug.id,
        payerId: manager.id,
        status: 'QUEUED',
      },
    })
    await executeRun(run.id)
    expect((await prisma.triageRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe(
      'DONE',
    )
    expect(seen).toHaveLength(1)

    const stored = await prisma.triageRecommendation.findFirstOrThrow({
      where: { issueId, kind: 'IMPACT' },
    })
    const value = stored.value as {
      text: string
      areas: string[]
      roles: { role: string }[]
      flags: { flag: string }[]
    }
    expect(value.text).toBe('Admins lose drafts.')
    expect(value.areas).toEqual(['Drafts'])
    expect(value.roles.map((r) => r.role)).toEqual(['admin'])
    expect(value.flags.map((f) => f.flag)).toEqual(['DATA_LOSS', 'WORKAROUND'])

    const v = await loadImpact(issueId)
    expect(v.roles.map((r) => [r.value, r.sources[0]!.quote])).toEqual([
      ['admin', 'Admin users lose the saved draft'],
    ])
  })

  it('the analysis input carries the linked test cases, from this project only', async () => {
    const { issueId, bug } = await makeIssue(w)
    const linked = await testCase('Apply a coupon', { feature: 'Cart' })
    await execution(linked.id, { bugId: bug.id })
    // A project-B case whose execution points at this project-A report must not reach the model.
    const caseB = await testCase('B only', { project: 'B' })
    await execution(caseB.id, { bugId: bug.id, project: 'B' })
    const input = await buildAnalysisInput(issueId)
    expect(input.testCases).toEqual([{ id: linked.id, title: 'Apply a coupon', feature: 'Cart' }])
  })

  it('without AI every deterministic block is still there', async () => {
    const feature = await prisma.feature.create({
      data: { projectId: w.projectA.id, buildId: w.projectA.buildId, name: `Profile ${++seq}` },
    })
    const { issueId, bug } = await makeIssue(w)
    // The run re-normalises the report, so the facts live on the bug itself.
    await prisma.bug.update({
      where: { id: bug.id },
      data: { featureId: feature.id, browser: 'Safari' },
    })
    setTriageAiForTests({
      analyse: () => Promise.resolve({ ok: false, reason: 'NO_KEY', message: 'No key.' }),
      keys: () => Promise.resolve({ ok: false, message: 'off' }),
      compare: () => Promise.resolve({ ok: false, reason: 'NO_KEY', message: 'No key.' }),
    })
    const manager = await makeManagerOfA(w)
    const run = await prisma.triageRun.create({
      data: {
        projectId: w.projectA.id,
        kind: 'ANALYSE',
        issueId,
        bugId: bug.id,
        payerId: manager.id,
        status: 'QUEUED',
      },
    })
    await executeRun(run.id)
    expect((await prisma.triageRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe(
      'BLOCKED',
    )
    const v = await loadImpact(issueId)
    expect(v.functionality.map((f) => [f.basis, f.value])).toEqual([['feature', feature.name]])
    expect(v.environments.reportedOn.map((r) => r.value.browser)).toEqual(['Safari'])
    expect(v.roles).toEqual([])
  })
})
