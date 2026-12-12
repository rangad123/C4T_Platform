import { describe, expect, it } from 'vitest'
import {
  assessPriority,
  bandOf,
  withHistory,
  type MemberFacts,
  type PriorityFacts,
} from '../../src/modules/triage/priority/model.js'
import { fixOrder, groupByRootCause } from '../../src/modules/triage/priority/order.js'
import type {
  FixOrderInput,
  GroupInputIssue,
  SharedCauseEdge,
} from '../../src/modules/triage/triage.types.js'

// Expected values come from PHASE_2_DESIGN.md §3, not from a run of the code.

let n = 0
function member(over: Partial<MemberFacts> = {}): MemberFacts {
  n += 1
  return {
    bugId: `bug${n}`,
    severity: 'MEDIUM',
    type: 'FUNCTIONAL',
    reproducibility: 'ONCE',
    occurrence: null,
    outOf: null,
    reportedById: 'tester1',
    environment: { browser: 'Chrome', os: 'Windows', device: null },
    missingInfo: [],
    hasAttachment: false,
    hasVideo: false,
    ...over,
  }
}
function facts(over: Partial<PriorityFacts> = {}): PriorityFacts {
  return {
    issueId: 'iss1',
    members: [member()],
    executions: { fail: 0, blocked: 0, refs: [] },
    recurrenceCount: 0,
    aiFlags: [],
    aiSeverity: null,
    aiPriority: null,
    aiCategory: null,
    aiConfidences: [],
    human: { severity: null, priority: null, status: 'NEW', confirmed: false },
    ...over,
  }
}
const quote = (q: string) => [{ type: 'bug' as const, id: 'bugQ', field: 'actualResult', quote: q }]
const flag = (
  f: 'DATA_LOSS' | 'SECURITY' | 'BLOCKS_WORKFLOW' | 'WORKAROUND',
  state: 'PROPOSED' | 'ACCEPTED' = 'ACCEPTED',
) => ({
  flag: f,
  state,
  recommendationId: `rec-${f}`,
  evidence: quote(`quote for ${f}`),
})
const sum = (a: ReturnType<typeof assessPriority>) => a.factors.reduce((s, x) => s + x.points, 0)

describe('severity rules (first rule that fires)', () => {
  it('a report filed as SECURITY is Critical', () => {
    const a = assessPriority(facts({ members: [member({ type: 'SECURITY', severity: 'LOW' })] }))
    expect(a.recommended.severity).toBe('CRITICAL')
  })
  it('an AI SECURITY flag, even only proposed, is Critical, and the reason does not call it unconfirmed', () => {
    const a = assessPriority(facts({ aiFlags: [flag('SECURITY', 'PROPOSED')] }))
    expect(a.recommended.severity).toBe('CRITICAL')
    expect(a.severityReasons.join(' ')).toContain('a security risk is quoted from the report')
    expect(a.severityReasons.join(' ')).not.toMatch(/AI|confirmed/)
  })
  it('an AI security label makes a report filed without a type Critical only at 80% or more (owner)', () => {
    const ai = (confidence: number, state: 'PROPOSED' | 'ACCEPTED' = 'PROPOSED') =>
      facts({
        members: [member({ type: null, severity: 'LOW' })],
        aiCategory: { category: 'SECURITY', confidence, state },
      })
    expect(assessPriority(ai(79)).recommended.severity).toBe('LOW')
    expect(assessPriority(ai(80)).recommended.severity).toBe('CRITICAL')
    // A person accepted the label: it counts below 80 too.
    expect(assessPriority(ai(70, 'ACCEPTED')).recommended.severity).toBe('CRITICAL')
  })
  it('a DATA_LOSS flag is Critical', () => {
    expect(assessPriority(facts({ aiFlags: [flag('DATA_LOSS')] })).recommended.severity).toBe(
      'CRITICAL',
    )
  })
  it('a crash that blocks the workflow is Critical; a crash alone is High', () => {
    const crash = [member({ type: 'CRASH' })]
    expect(
      assessPriority(facts({ members: crash, aiFlags: [flag('BLOCKS_WORKFLOW')] })).recommended
        .severity,
    ).toBe('CRITICAL')
    expect(assessPriority(facts({ members: crash })).recommended.severity).toBe('HIGH')
    expect(
      assessPriority(facts({ members: [member({ type: 'APP_FREEZE' })] })).recommended.severity,
    ).toBe('HIGH')
  })
  it('a BLOCKED linked execution makes a functional bug High', () => {
    const a = assessPriority(
      facts({ executions: { fail: 0, blocked: 1, refs: [{ type: 'testReport', id: 'tr1' }] } }),
    )
    expect(a.recommended.severity).toBe('HIGH')
    expect(a.factors.find((f) => f.code === 'WORKFLOW_BLOCKED')?.source).toBe('execution')
  })
  it('all-UI/UX reports with no High/Critical reporter are Low', () => {
    const a = assessPriority(
      facts({ members: [member({ type: 'UI', severity: 'MEDIUM' }), member({ type: 'UX' })] }),
    )
    expect(a.recommended.severity).toBe('LOW')
  })
  it('UI reports where one reporter said High fall through to the most common reporter severity', () => {
    const a = assessPriority(
      facts({
        members: [
          member({ type: 'UI', severity: 'HIGH' }),
          member({ type: 'UI', severity: 'MEDIUM' }),
          member({ type: 'UI', severity: 'MEDIUM' }),
        ],
      }),
    )
    expect(a.recommended.severity).toBe('MEDIUM')
  })
  it('a UI report mixed with a functional one is not Low', () => {
    const a = assessPriority(
      facts({
        members: [
          member({ type: 'UI', severity: 'LOW' }),
          member({ type: 'FUNCTIONAL', severity: 'LOW' }),
        ],
      }),
    )
    expect(a.recommended.severity).toBe('LOW') // rule 4: most common reporter severity, not rule 3
    expect(a.severityReasons[0]).toContain('most reporters gave')
  })
  it('a tie between reporter severities goes to the higher one', () => {
    const a = assessPriority(
      facts({ members: [member({ severity: 'LOW' }), member({ severity: 'HIGH' })] }),
    )
    expect(a.recommended.severity).toBe('HIGH')
  })
})

describe('the AI view sets severity, priority and category', () => {
  const sevRec = (severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW', confidence: number) => ({
    severity,
    confidence,
    state: 'PROPOSED' as const,
    recommendationId: 'r1',
  })
  it('raises Medium to High at 70% and the change is its own factor line', () => {
    const a = assessPriority(facts({ aiSeverity: sevRec('HIGH', 70) }))
    expect(a.recommended.severity).toBe('HIGH')
    const line = a.factors.find((f) => f.code === 'AI_VIEW')!
    expect(line.points).toBe(20) // High 40 − Medium 20
    expect(line.sentence).toContain("The AI's view: High, 70%")
    expect(a.factors.filter((f) => f.code === 'AI_VIEW')).toHaveLength(1)
  })
  it('lowers too: a High report the AI rates Low becomes Low, and the points follow', () => {
    const a = assessPriority(
      facts({ members: [member({ severity: 'HIGH' })], aiSeverity: sevRec('LOW', 90) }),
    )
    expect(a.recommended.severity).toBe('LOW')
    expect(a.factors.find((f) => f.code === 'AI_VIEW')!.points).toBe(-35) // Low 5 − High 40
    expect(a.severityReasons.at(-1)).toContain('Lowered to Low by the AI')
    expect(sum(a)).toBe(a.recommended.score)
  })
  it('security or data loss stays Critical whatever the AI says', () => {
    const security = assessPriority(
      facts({ members: [member({ type: 'SECURITY' })], aiSeverity: sevRec('LOW', 95) }),
    )
    expect(security.recommended.severity).toBe('CRITICAL')
    expect(security.factors.find((f) => f.code === 'AI_VIEW')!.points).toBe(0)
    const loss = assessPriority(
      facts({ aiFlags: [flag('DATA_LOSS')], aiSeverity: sevRec('LOW', 95) }),
    )
    expect(loss.recommended.severity).toBe('CRITICAL')
  })
  it('below 50% confidence it changes nothing; at exactly 50% it counts', () => {
    const at = (c: number) => assessPriority(facts({ aiSeverity: sevRec('CRITICAL', c) }))
    expect(at(49).recommended.severity).toBe('MEDIUM')
    expect(at(50).recommended.severity).toBe('CRITICAL')
  })
  it('the AI priority sets the priority, and the security floor still applies after it', () => {
    const aiP = (priority: 'P0' | 'P1' | 'P2' | 'P3', confidence: number) => ({
      priority,
      confidence,
      state: 'PROPOSED' as const,
    })
    const a = assessPriority(facts({ aiPriority: aiP('P1', 80) }))
    expect(a.recommended.priority).toBe('P1') // the points alone give P3
    expect(a.factors.find((f) => f.code === 'AI_PRIORITY')!.points).toBe(0)
    expect(sum(a)).toBe(a.recommended.score)
    expect(assessPriority(facts({ aiPriority: aiP('P1', 49) })).recommended.priority).toBe('P3')
    const sec = assessPriority(
      facts({ members: [member({ type: 'SECURITY' })], aiPriority: aiP('P3', 90) }),
    )
    expect(sec.recommended.priority).toBe('P1')
  })
  it('the category is the AI classification, else the type most reporters gave', () => {
    const two = [member({ type: 'UI' }), member({ type: 'UI' }), member({ type: 'CRASH' })]
    expect(assessPriority(facts({ members: two })).category).toBe('UI')
    const ai = (category: 'FUNCTIONAL' | 'OTHER', confidence: number) => ({
      category,
      confidence,
      state: 'PROPOSED' as const,
    })
    expect(assessPriority(facts({ members: two, aiCategory: ai('FUNCTIONAL', 80) })).category).toBe(
      'FUNCTIONAL',
    )
    expect(assessPriority(facts({ members: two, aiCategory: ai('OTHER', 80) })).category).toBe('UI')
    expect(assessPriority(facts({ members: two, aiCategory: ai('FUNCTIONAL', 30) })).category).toBe(
      'UI',
    )
    expect(assessPriority(facts({ members: [member({ type: null })] })).category).toBeNull()
  })
})

describe('priority points and bands', () => {
  it('band boundaries 24/25, 49/50, 74/75', () => {
    expect([bandOf(24), bandOf(25), bandOf(49), bandOf(50), bandOf(74), bandOf(75)]).toEqual([
      'P3',
      'P2',
      'P2',
      'P1',
      'P1',
      'P0',
    ])
  })
  it('Medium, sometimes: 20 + 5 = 25 → P2; Medium, once: 20 → P3', () => {
    const a = assessPriority(facts({ members: [member({ reproducibility: 'SOMETIMES' })] }))
    expect(a.recommended).toMatchObject({ score: 25, priority: 'P2' })
    expect(assessPriority(facts()).recommended).toMatchObject({ score: 20, priority: 'P3' })
  })
  it('High crash, always, two reporters: 40 + 10 + 5 = 55 → P1', () => {
    const a = assessPriority(
      facts({
        members: [
          member({ type: 'CRASH', reproducibility: 'ALWAYS' }),
          member({ type: 'CRASH', reportedById: 'tester2' }),
        ],
      }),
    )
    expect(a.recommended).toMatchObject({ severity: 'HIGH', score: 55, priority: 'P1' })
  })
  it('High blocked + always + 3 reporters on 3 environments = 40+15+10+10+5 = 80 → P0', () => {
    const a = assessPriority(
      facts({
        members: [
          member({
            reproducibility: 'ALWAYS',
            reportedById: 'a',
            environment: { browser: 'Chrome', os: 'Windows', device: null },
          }),
          member({
            reportedById: 'b',
            environment: { browser: 'Safari', os: 'macOS', device: null },
          }),
          member({
            reportedById: 'c',
            environment: { browser: 'Firefox', os: 'Linux', device: null },
          }),
        ],
        aiFlags: [flag('BLOCKS_WORKFLOW')],
      }),
    )
    expect(a.recommended).toMatchObject({ severity: 'HIGH', score: 80, priority: 'P0' })
  })
  it('five reports add 5; an empty environment is not counted as one', () => {
    const empty = { browser: null, os: null, device: null }
    const a = assessPriority(
      facts({ members: [1, 2, 3, 4, 5].map(() => member({ environment: empty })) }),
    )
    expect(a.recommended.score).toBe(25) // Medium 20 + 5 reports
    expect(a.factors.some((f) => f.code === 'REACH_ENVIRONMENTS')).toBe(false)
  })
  it('a report with no environment is not a third environment', () => {
    const a = assessPriority(
      facts({
        members: [
          member({ environment: { browser: 'Chrome', os: 'Windows', device: null } }),
          member({ environment: { browser: 'Safari', os: 'iOS', device: 'iPhone 15' } }),
          member({ environment: { browser: null, os: null, device: null } }),
        ],
      }),
    )
    expect(a.factors.some((f) => f.code === 'REACH_ENVIRONMENTS')).toBe(false)
  })
  it('unable to reproduce takes 10; a workaround takes 10 but not when Critical', () => {
    const a = assessPriority(
      facts({
        members: [member({ severity: 'HIGH', reproducibility: 'UNABLE_TO_REPRODUCE' })],
        aiFlags: [flag('WORKAROUND', 'PROPOSED')],
      }),
    )
    expect(a.recommended.score).toBe(20) // High 40 − 10 − 10
    const c = assessPriority(
      facts({ members: [member({ type: 'SECURITY' })], aiFlags: [flag('WORKAROUND')] }),
    )
    expect(c.factors.some((f) => f.code === 'WORKAROUND')).toBe(false)
  })
  it('history (returned after fix or a recurrence) adds 10, once', () => {
    const a = assessPriority(facts({ recurrenceCount: 3 }))
    const h = a.factors.find((f) => f.code === 'HISTORY_RETURNED')!
    expect(h).toMatchObject({ points: 10, source: 'history' })
    expect(a.recommended.score).toBe(30)
  })
})

describe('floors', () => {
  // With the shipped weights both floors are already met by the points (Critical 60 − 10 at worst = 50;
  // Critical + blockage + always = 85). They stay as guards if the weights change; these pin the outcome.
  it('security or data loss is at least P1, even when nobody could reproduce it', () => {
    const a = assessPriority(
      facts({ members: [member({ type: 'SECURITY', reproducibility: 'UNABLE_TO_REPRODUCE' })] }),
    )
    expect(a.recommended).toMatchObject({ score: 50, priority: 'P1' })
    const d = assessPriority(
      facts({
        members: [member({ reproducibility: 'UNABLE_TO_REPRODUCE' })],
        aiFlags: [flag('DATA_LOSS', 'PROPOSED')],
      }),
    )
    expect(d.recommended.priority).toBe('P1')
  })
  it('Critical + always + blocking is P0', () => {
    const a = assessPriority(
      facts({
        members: [member({ type: 'CRASH', reproducibility: 'ALWAYS' })],
        aiFlags: [flag('BLOCKS_WORKFLOW')],
      }),
    )
    expect(a.recommended).toMatchObject({ severity: 'CRITICAL', score: 85, priority: 'P0' })
  })
})

describe('explanation', () => {
  it('every factor line names its source and never says "not yet confirmed"', () => {
    const a = assessPriority(facts({ aiFlags: [flag('BLOCKS_WORKFLOW', 'PROPOSED')] }))
    const line = a.factors.find((f) => f.code === 'WORKFLOW_BLOCKED')!
    expect(line).toMatchObject({ source: 'ai', aiState: 'PROPOSED', points: 15 })
    expect(line.sentence).toBe('Blocks the workflow.')
    expect(line.evidence[0]?.quote).toBe('quote for BLOCKS_WORKFLOW')
  })
})

describe('confidence is separate from priority', () => {
  it('starts at 50 and adds/deducts per rule', () => {
    const a = assessPriority(facts())
    expect(a.confidence.value).toBe(50)
    const rich = assessPriority(
      facts({
        members: [
          member({ reproducibility: 'SOMETIMES', occurrence: 3, outOf: 5, hasAttachment: true }),
          member({ reportedById: 'tester2' }),
        ],
        executions: { fail: 1, blocked: 0, refs: [{ type: 'testReport', id: 'tr' }] },
      }),
    )
    expect(rich.confidence.value).toBe(50 + 15 + 10 + 10 + 10)
  })
  it('missing steps/actual/expected each take 10; unable takes 20; clamps at 0', () => {
    const a = assessPriority(
      facts({
        members: [
          member({
            missingInfo: ['steps', 'actual', 'expected', 'environment'],
            reproducibility: 'UNABLE_TO_REPRODUCE',
          }),
        ],
      }),
    )
    expect(a.confidence.value).toBe(0) // 50 − 30 − 20
    const b = assessPriority(
      facts({ members: [member({ missingInfo: ['steps'] }), member({ missingInfo: ['steps'] })] }),
    )
    expect(b.confidence.value).toBe(40)
  })
  it('averages with the AI mean, clamps at 100, and a CONFIRM shows next to it without changing it', () => {
    const a = assessPriority(facts({ aiConfidences: [80, 100] }))
    expect(a.confidence.value).toBe(70) // (50 + 90) / 2
    const c = assessPriority(
      facts({ human: { severity: null, priority: null, status: 'CONFIRMED', confirmed: true } }),
    )
    expect(c.confidence).toMatchObject({ value: 50, confirmed: true })
  })
  it('changes without moving priority', () => {
    const base = assessPriority(facts())
    const more = assessPriority(facts({ members: [member({ hasVideo: true })] }))
    expect(more.confidence.value).toBe(base.confidence.value + 10)
    expect(more.recommended).toEqual(base.recommended)
  })
})

describe('human values win', () => {
  it('effective takes the PM value; recommended stays the engine view', () => {
    const a = assessPriority(
      facts({ human: { severity: null, priority: 'P1', status: 'NEW', confirmed: false } }),
    )
    expect(a.recommended.priority).toBe('P3')
    expect(a.effective).toEqual({ severity: 'MEDIUM', priority: 'P1', source: 'human' })
    expect(assessPriority(facts()).effective.source).toBe('engine')
  })
})

// ─── Property tests (seeded, so a failure reruns the same) ────────────────────

function rng(start: number) {
  let seed = start
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed / 0x7fffffff
  }
}
function randomFacts(r: () => number): PriorityFacts {
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!
  const sev = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const
  const types = [
    null,
    'CRASH',
    'APP_FREEZE',
    'FUNCTIONAL',
    'UI',
    'UX',
    'SECURITY',
    'PERFORMANCE',
  ] as const
  const repro = ['ALWAYS', 'SOMETIMES', 'ONCE', 'UNABLE_TO_REPRODUCE'] as const
  const members = Array.from({ length: Math.floor(r() * 7) }, () =>
    member({
      severity: pick(sev),
      type: pick(types),
      reproducibility: pick(repro),
      occurrence: r() < 0.5 ? 2 : null,
      outOf: 5,
      reportedById: pick(['a', 'b', 'c', 'd']),
      environment: {
        browser: pick([null, 'Chrome', 'Safari']),
        os: pick([null, 'iOS', 'Windows']),
        device: null,
      },
      missingInfo: (['steps', 'actual', 'expected'] as const).filter(() => r() < 0.3),
      hasAttachment: r() < 0.3,
    }),
  )
  const flags = (['DATA_LOSS', 'SECURITY', 'BLOCKS_WORKFLOW', 'WORKAROUND'] as const)
    .filter(() => r() < 0.2)
    .map((f) => flag(f, pick(['PROPOSED', 'ACCEPTED'] as const)))
  return facts({
    members,
    aiFlags: flags,
    executions: { fail: Math.floor(r() * 2), blocked: r() < 0.2 ? 1 : 0, refs: [] },
    aiSeverity:
      r() < 0.4
        ? {
            severity: pick(sev),
            confidence: Math.floor(r() * 101),
            state: 'PROPOSED',
            recommendationId: 'r',
          }
        : null,
    aiConfidences: r() < 0.4 ? [Math.floor(r() * 101)] : [],
    recurrenceCount: r() < 0.2 ? 1 : 0,
  })
}
const rank = { P0: 0, P1: 1, P2: 2, P3: 3 }
const sevRank = { CRITICAL: 3, HIGH: 2, MEDIUM: 1, LOW: 0 }

describe('properties over 2000 random issues', () => {
  it('factor points always add up exactly to the score, and confidence stays in 0..100', () => {
    const r = rng(42)
    for (let i = 0; i < 2000; i++) {
      const a = assessPriority(randomFacts(r))
      expect(sum(a)).toBe(a.recommended.score)
      expect(a.confidence.value).toBeGreaterThanOrEqual(0)
      expect(a.confidence.value).toBeLessThanOrEqual(100)
    }
  })
  it('the floors hold for every issue', () => {
    const r = rng(1234)
    for (let i = 0; i < 2000; i++) {
      const f = randomFacts(r)
      const a = assessPriority(f)
      const secOrLoss =
        f.members.some((m) => m.type === 'SECURITY') ||
        f.aiFlags.some((x) => x.flag === 'SECURITY' || x.flag === 'DATA_LOSS')
      if (secOrLoss) expect(rank[a.recommended.priority]).toBeLessThanOrEqual(1)
      const blocks = f.aiFlags.some((x) => x.flag === 'BLOCKS_WORKFLOW') || f.executions.blocked > 0
      if (
        a.recommended.severity === 'CRITICAL' &&
        blocks &&
        f.members.some((m) => m.reproducibility === 'ALWAYS')
      )
        expect(a.recommended.priority).toBe('P0')
    }
  })
  it('adding any history signal never lowers score, priority or severity', () => {
    const r = rng(7)
    for (let i = 0; i < 2000; i++) {
      const f = randomFacts(r)
      const before = assessPriority(f)
      const h = withHistory(f, {
        recurrenceCount: Math.floor(r() * 4),
        returnedAfterFixCount: Math.floor(r() * 3),
      })
      const after = assessPriority(h)
      expect(after.recommended.score).toBeGreaterThanOrEqual(before.recommended.score)
      expect(rank[after.recommended.priority]).toBeLessThanOrEqual(
        rank[before.recommended.priority],
      )
      expect(sevRank[after.recommended.severity]).toBe(sevRank[before.recommended.severity])
    }
  })
  it('the AI severity view never lowers security or data loss below Critical', () => {
    const r = rng(99)
    for (let i = 0; i < 2000; i++) {
      const f = { ...randomFacts(r), aiSeverity: null }
      const without = assessPriority(f)
      const withAi = assessPriority({
        ...f,
        aiSeverity: {
          severity: (['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const)[i % 4]!,
          confidence: 50 + (i % 51),
          state: 'PROPOSED',
          recommendationId: 'r',
        },
      })
      const hard =
        f.members.some((m) => m.type === 'SECURITY') ||
        f.aiFlags.some((x) => x.flag === 'SECURITY' || x.flag === 'DATA_LOSS')
      if (hard) expect(withAi.recommended.severity).toBe(without.recommended.severity)
    }
  })
  it('withHistory takes P2B signals and never lowers an existing count', () => {
    expect(
      withHistory(facts({ recurrenceCount: 4 }), { recurrenceCount: 0, returnedAfterFixCount: 1 })
        .recurrenceCount,
    ).toBe(4)
    expect(
      withHistory(facts(), { recurrenceCount: 0, returnedAfterFixCount: 1 }).recurrenceCount,
    ).toBe(1)
    expect(
      withHistory(facts(), { recurrenceCount: 2, returnedAfterFixCount: 0 }).recurrenceCount,
    ).toBe(2)
    expect(withHistory(facts({ recurrenceCount: 3 }), undefined).recurrenceCount).toBe(3)
  })
})

// ─── Fix order and groups (pure) ─────────────────────────────────────────────

const day = (d: number) => new Date(Date.UTC(2026, 10, d))
const gi = (id: string, over: Partial<GroupInputIssue> = {}): GroupInputIssue => ({
  id,
  status: 'NEW',
  priority: 'P2',
  ...over,
})
const row = (
  issueId: string,
  o: {
    priority?: 'P0' | 'P1' | 'P2' | 'P3'
    human?: 'P0' | 'P1' | 'P2' | 'P3'
    score?: number
    at?: Date
    status?: FixOrderInput['status']
    group?: [string, number]
  } = {},
): FixOrderInput => {
  const a = assessPriority(facts())
  const engine = o.priority ?? 'P2'
  return {
    issueId,
    status: o.status ?? 'NEW',
    firstReportedAt: o.at ?? day(1),
    assessment: {
      ...a,
      recommended: { ...a.recommended, priority: engine, score: o.score ?? 30 },
      effective: {
        ...a.effective,
        priority: o.human ?? engine,
        source: o.human ? 'human' : 'engine',
      },
    },
    groupKey: o.group?.[0] ?? null,
    groupSize: o.group?.[1] ?? 1,
  }
}
const edge = (from: string, to: string, over: Partial<SharedCauseEdge> = {}): SharedCauseEdge => ({
  fromIssueId: from,
  toIssueId: to,
  reason: 'errorSignature',
  detail: 'TypeError: cannot read total',
  likelySame: false,
  ...over,
})

describe('root-cause groups', () => {
  it('joins issues transitively through shared-cause edges and keeps the best priority', () => {
    const issues = [
      gi('a', { priority: 'P2' }),
      gi('b', { priority: 'P1' }),
      gi('c', { priority: 'P3' }),
      gi('d'),
    ]
    const groups = groupByRootCause(
      [edge('a', 'b'), edge('c', 'b', { reason: 'stackTop', detail: 'at checkout.js:42' })],
      issues,
    )
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({
      issueIds: ['a', 'b', 'c'],
      bestPriority: 'P1',
      groupKey: 'rc:a',
    })
    expect(groups[0]!.reasons).toEqual([
      'same error signature: TypeError: cannot read total',
      'same top stack frame: at checkout.js:42',
    ])
  })
  it('a LIKELY_DUPLICATE edge forms no group; closed issues are left out; edges to unknown issues are ignored', () => {
    expect(groupByRootCause([edge('a', 'b', { likelySame: true })], [gi('a'), gi('b')])).toEqual([])
    expect(groupByRootCause([edge('a', 'b')], [gi('a'), gi('b', { status: 'VERIFIED' })])).toEqual(
      [],
    )
    expect(groupByRootCause([edge('a', 'zz')], [gi('a')])).toEqual([])
  })
})

describe('fix order', () => {
  it('effective priority, then score, then group size, then oldest first; open issues only; rank from 1', () => {
    const order = fixOrder([
      row('late', { priority: 'P1', score: 55, at: day(9) }),
      row('early', { priority: 'P1', score: 55, at: day(2) }),
      row('grouped', { priority: 'P1', score: 55, at: day(20), group: ['rc:grouped', 2] }),
      row('mate', { priority: 'P3', score: 10, group: ['rc:grouped', 2] }),
      row('top', { priority: 'P0', score: 80 }),
      row('humanP0', { priority: 'P3', human: 'P0', score: 5 }),
      row('higherScore', { priority: 'P1', score: 70 }),
      row('fixed', { priority: 'P0', score: 99, status: 'FIXED' }),
      row('retest', { priority: 'P0', score: 99, status: 'RETESTING' }),
      row('verified', { priority: 'P0', score: 99, status: 'VERIFIED' }),
    ])
    expect(order.map((o) => o.issueId)).toEqual([
      'top',
      'humanP0',
      'higherScore',
      'grouped',
      'early',
      'late',
      'mate',
    ])
    expect(order.map((o) => o.rank)).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(order[1]).toMatchObject({ priority: 'P0', score: 5 })
    expect(order[3]!.groupKey).toBe('rc:grouped')
  })
})
