import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { BugSeverity, BugStatus } from '@prisma/client'
import { prisma } from '../../../src/lib/prisma.js'
import { resetDatabase, seedWorld, type World } from '../../helpers/fixtures.js'
import {
  classifyWithAi,
  findCandidates,
  mergeConfidentDuplicates,
  placeReport,
  recordMatches,
  type CompareAi,
} from '../../../src/modules/triage/match/index.js'
import type { AnalysisInput, CompareOutput } from '../../../src/modules/triage/triage.types.js'
import { createIssueForReport } from '../../../src/modules/triage/triage.service.js'
import { aiStudioTriageAi, MAX_INPUT_CHARS } from '../../../src/modules/triage/ai/client.js'

/**
 * Placement and correlation against a real database: one issue per defect,
 * exact duplicates attached automatically, everything else only proposed,
 * never across projects, and a rejected pair never comes back.
 */

let world: World
let seq = 0

beforeAll(async () => {
  await resetDatabase()
  world = await seedWorld()
}, 60_000)
afterAll(async () => {
  await prisma.$disconnect()
})
beforeEach(async () => {
  await prisma.triageDecision.deleteMany()
  await prisma.triageRecurrence.deleteMany()
  await prisma.triageIssueReport.deleteMany()
  await prisma.triageMatch.deleteMany()
  await prisma.triageIssue.deleteMany()
  await prisma.triageReportProfile.deleteMany()
  await prisma.triageRun.deleteMany()
  await prisma.bug.deleteMany({ where: { reference: { startsWith: 'BUG-T4-' } } })
})

interface Profile {
  errorSignature?: string | null
  endpoints?: string[]
  urls?: string[]
  stackFrames?: string[]
  components?: string[]
}
/** A bug plus the profile BT2 would have written for it. */
async function report(
  title: string,
  steps: string,
  profile: Profile,
  opts: { project?: 'A' | 'B'; createdAt?: Date } = {},
) {
  const p = opts.project === 'B' ? world.projectB : world.projectA
  const reporter = opts.project === 'B' ? world.testerOther : world.testerActive
  seq += 1
  const bug = await prisma.bug.create({
    data: {
      reference: `BUG-T4-${String(seq).padStart(4, '0')}`,
      projectId: p.id,
      buildId: p.buildId,
      reportedById: reporter.id,
      title,
      description: title,
      stepsToReproduce: steps,
      severity: BugSeverity.HIGH,
      status: BugStatus.NEW,
      ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
    },
    select: { id: true, projectId: true },
  })
  await prisma.triageReportProfile.create({
    data: {
      bugId: bug.id,
      projectId: p.id,
      version: 1,
      contentHash: `h${seq}`,
      errorSignature: profile.errorSignature ?? null,
      urls: profile.urls ?? [],
      endpoints: profile.endpoints ?? [],
      stackFrames: profile.stackFrames ?? [],
      components: profile.components ?? [],
      environment: {},
      evidence: [],
      missingInfo: [],
    },
  })
  return bug.id
}

const STEPS = '1. Log in\n2. Add two items to the cart\n3. Click Pay now'
const CART_ERR = 'TypeError: cannot read properties of undefined (reading <str>)'
const cartCrash: Profile = { errorSignature: CART_ERR, endpoints: ['POST /api/cart/:id/checkout'] }

const issueOf = async (bugId: string) =>
  (await prisma.triageIssueReport.findUnique({ where: { bugId } }))?.issueId ?? null
const pair = (a: string, b: string) =>
  prisma.triageMatch.findFirst({
    where: {
      OR: [
        { bugId: a, candidateBugId: b },
        { bugId: b, candidateBugId: a },
      ],
    },
  })

describe('placeReport', () => {
  it('a first report gets a new issue', async () => {
    const a = await report('Checkout crashes', STEPS, cartCrash)
    const r = await placeReport(a)
    expect(r.created).toBe(true)
    expect(await issueOf(a)).toBe(r.issueId)
  })

  it('an exact duplicate attaches automatically, visibly, with the bug untouched', async () => {
    const a = await report('Checkout crashes', STEPS, cartCrash, {
      createdAt: new Date(Date.now() - 60_000),
    })
    const first = await placeReport(a)
    const b = await report('Pay button does nothing', 'open cart, press pay', cartCrash)
    const second = await placeReport(b)

    expect(second).toEqual({
      issueId: first.issueId,
      created: false,
      attached: true,
      reopened: false,
    })
    const member = await prisma.triageIssueReport.findUnique({ where: { bugId: b } })
    expect(member!.source).toBe('SYSTEM')
    const m = await pair(a, b)
    expect(m).toMatchObject({
      bugId: b,
      candidateBugId: a,
      kind: 'EXACT_DUPLICATE',
      method: 'SYSTEM',
      state: 'ACCEPTED',
    })
    expect(member!.matchId).toBe(m!.id)
    const decision = await prisma.triageDecision.findFirst({
      where: { issueId: first.issueId, action: 'LINK_REPORT', bugId: b },
    })
    expect(decision).toMatchObject({ source: 'SYSTEM', actorId: null, matchId: m!.id })
    expect((await prisma.bug.findUnique({ where: { id: b } }))!.status).toBe(BugStatus.NEW)
  })

  it('placing twice changes nothing', async () => {
    const a = await report('Checkout crashes', STEPS, cartCrash)
    const r1 = await placeReport(a)
    const r2 = await placeReport(a)
    expect(r2).toEqual({ issueId: r1.issueId, created: false, attached: false, reopened: false })
    expect(await prisma.triageIssue.count()).toBe(1)
  })

  it('a report already in an issue stays there, even when an exact duplicate lives in another issue', async () => {
    const a = await report('Checkout crashes', STEPS, cartCrash, {
      createdAt: new Date(Date.now() - 60_000),
    })
    const first = await placeReport(a)
    const b = await report('Pay button does nothing', 'open cart, press pay', cartCrash)
    // b entered triage on its own (e.g. a person split it out) before placement ran.
    const own = await prisma.$transaction((tx) => createIssueForReport(tx, b, { source: 'SYSTEM' }))
    const decisions = await prisma.triageDecision.count()

    expect(await placeReport(b)).toEqual({
      issueId: own.issueId,
      created: false,
      attached: false,
      reopened: false,
    })
    expect(await issueOf(b)).toBe(own.issueId)
    expect(await issueOf(a)).toBe(first.issueId)
    expect(await prisma.triageDecision.count()).toBe(decisions)
    expect(
      (await prisma.triageIssue.findUnique({ where: { id: first.issueId } }))!.mergedIntoId ?? null,
    ).toBeNull()
  })

  it('same title, different defect: a separate issue, only a "related" proposal', async () => {
    const a = await report('Checkout fails', STEPS, {
      errorSignature: 'PaymentGatewayError: upstream timeout after <n>ms',
      endpoints: ['POST /api/payments'],
      urls: ['https://shop.test/checkout'],
    })
    await placeReport(a)
    const b = await report('Checkout fails', STEPS, {
      errorSignature: 'ValidationError: postcode is required',
      endpoints: ['POST /api/addresses'],
      urls: ['https://shop.test/checkout'],
    })
    const r = await placeReport(b)
    expect(r.created).toBe(true)
    expect(await issueOf(a)).not.toBe(await issueOf(b))
    expect(await pair(a, b)).toMatchObject({ kind: 'RELATED', state: 'PROPOSED' })
  })

  it('a likely duplicate is proposed, not attached', async () => {
    const a = await report('Crash', STEPS, { errorSignature: CART_ERR })
    await placeReport(a)
    const b = await report('Crash again', STEPS, { errorSignature: CART_ERR })
    expect((await placeReport(b)).created).toBe(true)
    expect(await pair(a, b)).toMatchObject({ kind: 'LIKELY_DUPLICATE', state: 'PROPOSED' })
  })

  it('two identical reports placed concurrently end up in one issue', async () => {
    const a = await report('Checkout crashes', STEPS, cartCrash)
    const b = await report('Checkout crashes', STEPS, cartCrash)
    const [ra, rb] = await Promise.all([placeReport(a), placeReport(b)])
    expect(ra.issueId).toBe(rb.issueId)
    expect([ra.created, rb.created].sort()).toEqual([false, true])
    expect(await prisma.triageIssue.count()).toBe(1)
    expect(await prisma.triageMatch.count()).toBe(1) // one oriented row for the pair
  })

  it('never matches or attaches across projects', async () => {
    const a = await report('Checkout crashes', STEPS, cartCrash, { project: 'B' })
    await placeReport(a)
    const b = await report('Checkout crashes', STEPS, cartCrash)
    expect(await findCandidates(b)).toEqual([])
    expect((await placeReport(b)).created).toBe(true)
    expect(await prisma.triageMatch.count()).toBe(0)
  })

  it('a deleted report is never a candidate', async () => {
    const a = await report('Checkout crashes', STEPS, cartCrash)
    await placeReport(a)
    await prisma.bug.update({ where: { id: a }, data: { deletedAt: new Date() } })
    const b = await report('Checkout crashes', STEPS, cartCrash)
    expect((await placeReport(b)).created).toBe(true)
  })

  it('an exact duplicate of a fixed issue reopens it and records the recurrence', async () => {
    const a = await report('Checkout crashes', STEPS, cartCrash)
    const { issueId } = await placeReport(a)
    await prisma.triageIssue.update({ where: { id: issueId }, data: { status: 'VERIFIED' } })
    const b = await report('Still crashing', STEPS, cartCrash)
    expect(await placeReport(b)).toEqual({
      issueId,
      created: false,
      attached: true,
      reopened: true,
    })
    expect((await prisma.triageIssue.findUnique({ where: { id: issueId } }))!.status).toBe(
      'REOPENED',
    )
    expect(await prisma.triageRecurrence.findFirst({ where: { issueId, bugId: b } })).toMatchObject(
      {
        kind: 'RECURRED_AFTER_FIX',
        previousStatus: 'VERIFIED',
      },
    )
  })

  it('an older copy triaged after the fix joins the issue without reopening it', async () => {
    const older = await report('Same crash, filed first', STEPS, cartCrash, {
      createdAt: new Date(Date.now() - 86_400_000),
    })
    const a = await report('Checkout crashes', STEPS, cartCrash)
    const { issueId } = await placeReport(a)
    await prisma.triageIssue.update({ where: { id: issueId }, data: { status: 'FIXED' } })
    await prisma.triageDecision.create({
      data: { projectId: world.projectA.id, issueId, action: 'MARK_FIXED', source: 'SYSTEM' },
    })
    expect(await placeReport(older)).toMatchObject({ issueId, attached: true, reopened: false })
    expect((await prisma.triageIssue.findUnique({ where: { id: issueId } }))!.status).toBe('FIXED')
    const newer = await report('It is back', STEPS, cartCrash)
    expect(await placeReport(newer)).toMatchObject({ issueId, reopened: true })
  })

  it('an open issue is not reopened', async () => {
    const a = await report('Checkout crashes', STEPS, cartCrash)
    const { issueId } = await placeReport(a)
    const b = await report('Same', STEPS, cartCrash)
    expect(await placeReport(b)).toEqual({
      issueId,
      created: false,
      attached: true,
      reopened: false,
    })
    expect((await prisma.triageIssue.findUnique({ where: { id: issueId } }))!.status).toBe('NEW')
    expect(await prisma.triageRecurrence.count()).toBe(0)
  })

  it('follows a merged issue to the one it was merged into', async () => {
    const a = await report('Checkout crashes', STEPS, cartCrash)
    const { issueId: oldIssue } = await placeReport(a)
    const c = await report('Other thing', STEPS, { errorSignature: 'Other' })
    const { issueId: target } = await placeReport(c)
    await prisma.triageIssue.update({
      where: { id: oldIssue },
      data: { status: 'MERGED', mergedIntoId: target },
    })
    const b = await report('Checkout crashes', STEPS, cartCrash)
    expect((await placeReport(b)).issueId).toBe(target)
  })

  it('a pair a person rejected is never attached or proposed again', async () => {
    const a = await report('Checkout crashes', STEPS, cartCrash)
    await placeReport(a)
    const b = await report('Checkout crashes', STEPS, cartCrash)
    await placeReport(b)
    // "Separate": the report leaves the issue and the pair is rejected.
    const m = await pair(a, b)
    await prisma.triageMatch.update({ where: { id: m!.id }, data: { state: 'REJECTED' } })
    await prisma.triageIssueReport.delete({ where: { bugId: b } })

    expect(await findCandidates(b)).toEqual([])
    expect((await placeReport(b)).created).toBe(true)
    expect(await issueOf(a)).not.toBe(await issueOf(b))
    // A re-run with the old verdict does not revive it.
    await recordMatches(b, [
      {
        candidateBugId: a,
        kind: 'EXACT_DUPLICATE',
        method: 'SYSTEM',
        confidence: 97,
        signals: [],
        explanation: 'x',
      },
    ])
    expect((await pair(a, b))!.state).toBe('REJECTED')
  })
})

describe('findCandidates', () => {
  it('finds a report that shares only the reproduction steps (numbered and punctuated differently)', async () => {
    const a = await report('Cart total wrong', STEPS, {})
    await placeReport(a)
    const b = await report(
      'Totals off',
      '1) Log in; 2) Add two items to the cart; 3) Click Pay now!',
      {},
    )
    expect(await findCandidates(b)).toEqual([
      expect.objectContaining({
        candidateBugId: a,
        kind: 'RELATED',
        signals: [expect.objectContaining({ signal: 'steps' })],
      }),
    ])
  })
})

describe('recordMatches', () => {
  it('drops other-project candidates and keeps one row per pair', async () => {
    const a = await report('A', STEPS, {})
    const other = await report('B', STEPS, {}, { project: 'B' })
    const b = await report('C', STEPS, {})
    const v = {
      kind: 'RELATED' as const,
      method: 'SYSTEM' as const,
      confidence: 40,
      signals: [],
      explanation: 'x',
    }
    await recordMatches(b, [
      { ...v, candidateBugId: a },
      { ...v, candidateBugId: other },
    ])
    await recordMatches(a, [{ ...v, candidateBugId: b }])
    expect(await prisma.triageMatch.count()).toBe(1)
    expect(
      await prisma.triageMatch.count({
        where: { OR: [{ bugId: other }, { candidateBugId: other }] },
      }),
    ).toBe(0)
  })

  it('an AI verdict never replaces a deterministic exact match, nor an accepted one', async () => {
    const a = await report('A', STEPS, {})
    const b = await report('B', STEPS, {})
    const exact = {
      candidateBugId: a,
      kind: 'EXACT_DUPLICATE' as const,
      method: 'SYSTEM' as const,
      confidence: 97,
      signals: [],
      explanation: 'facts',
    }
    await recordMatches(b, [exact])
    await recordMatches(b, [
      { ...exact, kind: 'LIKELY_DUPLICATE', method: 'AI', confidence: 70, explanation: 'ai' },
    ])
    expect(await pair(a, b)).toMatchObject({ kind: 'EXACT_DUPLICATE', method: 'SYSTEM' })
  })
})

describe('recordMatches on re-analysis', () => {
  it('a rule verdict does not replace an AI proposal it does not raise, but a stronger one does', async () => {
    const a = await report('A', STEPS, {})
    const b = await report('B', STEPS, {})
    const v = { candidateBugId: a, signals: [], explanation: 'x' }
    await recordMatches(b, [{ ...v, kind: 'LIKELY_DUPLICATE', method: 'AI', confidence: 80 }])
    await recordMatches(b, [{ ...v, kind: 'RELATED', method: 'SYSTEM', confidence: 45 }])
    expect(await pair(a, b)).toMatchObject({
      kind: 'LIKELY_DUPLICATE',
      method: 'AI',
      confidence: 80,
    })
    await recordMatches(b, [{ ...v, kind: 'EXACT_DUPLICATE', method: 'SYSTEM', confidence: 97 }])
    expect(await pair(a, b)).toMatchObject({
      kind: 'EXACT_DUPLICATE',
      method: 'SYSTEM',
      state: 'PROPOSED',
    })
  })
})

describe('classifyWithAi', () => {
  function scripted(
    verdicts: CompareOutput['verdicts'] | null,
  ): CompareAi & { calls: AnalysisInput[][] } {
    const calls: AnalysisInput[][] = []
    return {
      calls,
      compare(_r, candidates) {
        calls.push(candidates)
        return Promise.resolve(
          verdicts
            ? {
                ok: true as const,
                model: 'fake/model',
                promptVersion: 'triage-compare/1',
                output: { verdicts },
              }
            : { ok: false as const, reason: 'NO_KEY', message: 'You have no AI key.' },
        )
      },
    }
  }
  const buildInput = async (issueId: string): Promise<AnalysisInput> => {
    const members = await prisma.triageIssueReport.findMany({
      where: { issueId },
      include: { bug: true },
    })
    return {
      projectId: members[0]!.projectId,
      issueId,
      reports: members.map((m) => ({
        bugId: m.bugId,
        reference: m.bug.reference,
        createdAt: m.bug.createdAt,
        severity: m.bug.severity,
        status: m.bug.status,
        title: m.bug.title,
        description: m.bug.description,
        preCondition: null,
        stepsToReproduce: m.bug.stepsToReproduce,
        expectedResult: null,
        actualResult: null,
        featureName: null,
        profile: null,
      })),
      attachments: [],
      comments: [],
      testReports: [],
      matches: [],
    }
  }
  const ev = (id: string) => [{ type: 'bug' as const, id }]

  it('different wording, same defect: proposes a likely duplicate the person must confirm', async () => {
    const a = await report('Card payment never completes', STEPS, {})
    await placeReport(a)
    const b = await report('Spinner forever after pressing Pay', 'cart > pay > wait', {})
    await placeReport(b)
    const ai = scripted([
      {
        candidateBugId: a,
        kind: 'EXACT_DUPLICATE',
        confidence: 95,
        explanation: 'Both: payment hangs after Pay.',
        evidence: ev(a),
      },
    ])
    const out = await classifyWithAi(b, await findCandidates(b), ai, world.admin.id, buildInput)
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ candidateBugId: a, kind: 'LIKELY_DUPLICATE', method: 'AI' })
    expect(ai.calls[0]!.flatMap((i) => i.reports.map((r) => r.bugId))).toContain(a)

    const run = await prisma.triageRun.create({
      data: { projectId: world.projectA.id, kind: 'ANALYSE', bugId: b },
    })
    await recordMatches(b, out, run.id)
    expect(await pair(a, b)).toMatchObject({
      method: 'AI',
      state: 'PROPOSED',
      recommendationRunId: run.id,
    })
    expect(await issueOf(a)).not.toBe(await issueOf(b)) // AI never attaches
  })

  it('never shows the model other projects, rejected pairs or its own issue, and drops invented ids', async () => {
    const a = await report('A', STEPS, {})
    await placeReport(a)
    const rejected = await report('R', 'Open the settings page and press Save', {})
    await placeReport(rejected)
    const other = await report('O', STEPS, {}, { project: 'B' })
    await placeReport(other)
    const b = await report('B', STEPS, {})
    await placeReport(b)
    await prisma.triageMatch.create({
      data: {
        projectId: world.projectA.id,
        bugId: b,
        candidateBugId: rejected,
        kind: 'RELATED',
        method: 'HUMAN',
        confidence: 50,
        signals: [],
        explanation: 'x',
        state: 'REJECTED',
      },
    })
    const ai = scripted([
      {
        candidateBugId: other,
        kind: 'LIKELY_DUPLICATE',
        confidence: 80,
        explanation: 'x',
        evidence: ev(other),
      },
      {
        candidateBugId: rejected,
        kind: 'LIKELY_DUPLICATE',
        confidence: 80,
        explanation: 'x',
        evidence: ev(rejected),
      },
      {
        candidateBugId: 'cinventedid000000000000',
        kind: 'LIKELY_DUPLICATE',
        confidence: 80,
        explanation: 'x',
        evidence: ev('c'),
      },
    ])
    expect(await classifyWithAi(b, [], ai, world.admin.id, buildInput)).toEqual([])
    const shown = ai.calls[0]!.flatMap((i) => i.reports.map((r) => r.bugId))
    expect(shown).toEqual([a])
  })

  it('long reports: the comparison is trimmed to fit the AI route instead of never being asked', async () => {
    // Reports at the analysis caps (2000 characters per field). Without trimming, the report plus 15 candidate
    // issues is over the AI route's 60k input, the client refuses locally, and no duplicate is ever proposed.
    const long = (bugId: string, c: string) =>
      prisma.bug.update({
        where: { id: bugId },
        data: { description: c.repeat(2000), stepsToReproduce: c.repeat(2000) },
      })
    const ids: string[] = []
    for (let i = 0; i < 12; i++) {
      const id = await report(`Older report ${i}`, STEPS, {})
      await long(id, 'x')
      await placeReport(id)
      ids.push(id)
    }
    const shared: Profile = { endpoints: ['POST /api/cart/:id/checkout'] }
    const a = await report('Checkout hangs', STEPS, shared)
    await long(a, 'a')
    await placeReport(a)
    const b = await report('Pay button spins forever', STEPS, shared)
    await long(b, 'b')
    await placeReport(b)

    const bodies: { input: string }[] = []
    const ai = aiStudioTriageAi({
      origin: 'http://ai-studio.test',
      token: 't'.repeat(32),
      fetch: ((_url: string, init: { body: string }) => {
        bodies.push(JSON.parse(init.body) as { input: string })
        const verdicts = [
          {
            candidateBugId: a,
            kind: 'LIKELY_DUPLICATE',
            confidence: 80,
            explanation: 'Both hang on Pay.',
            evidence: [
              { type: 'bug', id: b, field: 'title', quote: 'Pay button spins forever' },
              { type: 'bug', id: a, field: 'title', quote: 'Checkout hangs' },
            ],
          },
        ]
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              model: 'fake/model',
              promptVersion: 'triage-compare/1',
              text: JSON.stringify({ verdicts }),
            }),
            { status: 200 },
          ),
        )
      }) as unknown as typeof fetch,
    })
    const out = await classifyWithAi(b, await findCandidates(b), ai, world.admin.id)
    expect(bodies).toHaveLength(1)
    expect(bodies[0]!.input.length).toBeLessThanOrEqual(MAX_INPUT_CHARS)
    expect(out).toEqual([
      expect.objectContaining({ candidateBugId: a, kind: 'LIKELY_DUPLICATE', method: 'AI' }),
    ])
  }, 60_000)

  it('the AI agreeing with a rule "likely" keeps one AI verdict with the AI\'s own confidence; disagreeing changes nothing', async () => {
    const top: Profile = {
      stackFrames: ['at pay (cart.ts:10)', 'at click (ui.ts:3)', 'at run (app.ts:1)'],
    }
    const a = await report('Pay crashes', STEPS, top)
    await placeReport(a)
    const b = await report('Crash on pay', 'open the cart and press pay', top)
    await placeReport(b)
    const rule = (await findCandidates(b)).find((v) => v.candidateBugId === a)!
    expect(rule).toMatchObject({ kind: 'LIKELY_DUPLICATE', method: 'SYSTEM' })
    const says = (kind: 'LIKELY_DUPLICATE' | 'RELATED', confidence: number) =>
      scripted([
        {
          candidateBugId: a,
          kind,
          confidence,
          explanation: 'Both crash in pay().',
          evidence: ev(a),
        },
      ])

    const low = await classifyWithAi(
      b,
      [rule],
      says('LIKELY_DUPLICATE', 50),
      world.admin.id,
      buildInput,
    )
    expect(low).toEqual([
      expect.objectContaining({
        candidateBugId: a,
        kind: 'LIKELY_DUPLICATE',
        method: 'AI',
        confidence: 50,
      }),
    ])
    const high = await classifyWithAi(
      b,
      [rule],
      says('LIKELY_DUPLICATE', 87),
      world.admin.id,
      buildInput,
    )
    expect(high[0]).toMatchObject({ method: 'AI', confidence: 87 })
    expect(
      await classifyWithAi(b, [rule], says('RELATED', 90), world.admin.id, buildInput),
    ).toEqual([])
  })

  it('a blocked AI returns nothing', async () => {
    const a = await report('A', STEPS, {})
    await placeReport(a)
    const b = await report('B', STEPS, {})
    await placeReport(b)
    expect(await classifyWithAi(b, [], scripted(null), world.admin.id, buildInput)).toEqual([])
  })
})

describe('mergeConfidentDuplicates', () => {
  async function aiPair() {
    const a = await report(
      'Pay does nothing',
      STEPS,
      {},
      { createdAt: new Date(Date.now() - 60_000) },
    )
    const b = await report('The pay button is dead', STEPS, {})
    const issueA = (await placeReport(a)).issueId
    const issueB = (await placeReport(b)).issueId
    await recordMatches(b, [
      {
        candidateBugId: a,
        kind: 'LIKELY_DUPLICATE',
        method: 'AI',
        confidence: 87,
        signals: [],
        explanation: 'Same dead pay button.',
      },
    ])
    return { b, issueA, issueB }
  }

  it('merges two untouched NEW issues the AI is sure of', async () => {
    const { b, issueA } = await aiPair()
    expect(await mergeConfidentDuplicates(b)).toBe(issueA)
    expect(await issueOf(b)).toBe(issueA)
  })

  it('leaves the pair a proposal when a person already set a value on either issue', async () => {
    const { b, issueB } = await aiPair()
    await prisma.triageIssue.update({ where: { id: issueB }, data: { severity: 'CRITICAL' } })
    await prisma.triageDecision.create({
      data: {
        projectId: world.projectA.id,
        issueId: issueB,
        action: 'SET_SEVERITY',
        source: 'HUMAN',
        actorId: world.admin.id,
        toValue: { severity: 'CRITICAL' },
      },
    })
    expect(await mergeConfidentDuplicates(b)).toBeNull()
    expect(await issueOf(b)).toBe(issueB)
    expect(await prisma.triageIssue.findUnique({ where: { id: issueB } })).toMatchObject({
      status: 'NEW',
      severity: 'CRITICAL',
    })
  })
})
