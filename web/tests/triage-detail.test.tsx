/** Run with `npx tsx --test tests/triage-detail.test.tsx`. Expected values come from PHASE_3_DESIGN §4. */
import './css-modules-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  ActivitySection,
  DescriptionSection,
  HistorySection,
  ImpactSection,
  MatchesSection,
  ReportsSection,
  ReproduceSection,
} from '@/components/triage/detail/IssueSections'
import { IssueView } from '@/components/triage/detail/IssueView'
import { decisionSentence } from '@/components/triage/detail/text'
import type { IssueSlots, IssueViewData, TriageBugRead } from '@/components/triage/detail/types'
import { buildEvidenceIndex } from '@/lib/triage/evidence'
import type { DecisionView, IssueDetail, MatchView, RecommendationView } from '@/lib/triage/types'

const T = '2026-11-28T10:00:00.000Z'
const ref = { type: 'bug' as const, id: 'bugA', field: 'actualResult', quote: 'returns 500' }

function rec(
  kind: RecommendationView['kind'],
  value: unknown,
  over: Partial<RecommendationView> = {},
): RecommendationView {
  return {
    id: `rec-${kind}`,
    kind,
    value,
    rationale: `why ${kind}`,
    evidence: [ref],
    confidence: 70,
    source: 'AI',
    model: 'scripted/fake',
    promptVersion: 'triage-analyse/2',
    state: 'PROPOSED',
    runId: 'run1',
    bugId: null,
    decidedById: null,
    decidedAt: null,
    createdAt: T,
    ...over,
  }
}

function match(over: Partial<MatchView>): MatchView {
  return {
    id: 'm1',
    bugId: 'bugB',
    candidateBugId: 'bugA',
    kind: 'LIKELY_DUPLICATE',
    method: 'AI',
    confidence: 81,
    signals: [{ signal: 'semantic', detail: 'same checkout step' }],
    explanation: 'Both describe the UPI payment failing.',
    state: 'PROPOSED',
    decidedById: null,
    decidedAt: null,
    createdAt: T,
    ...over,
  }
}

function decision(over: Partial<DecisionView>): DecisionView {
  return {
    id: `d-${over.action}`,
    projectId: 'p1',
    issueId: 'i1',
    action: 'CONFIRM',
    source: 'HUMAN',
    actorId: 'pm1',
    actor: { id: 'pm1', name: 'Priya Manager' },
    fromValue: null,
    toValue: null,
    note: null,
    bugId: null,
    matchId: null,
    recommendationId: null,
    createdAt: T,
    ...over,
  }
}

function makeDetail(
  over: Partial<IssueDetail> = {},
  issueOver: Partial<IssueDetail['issue']> = {},
): IssueDetail {
  const base: IssueDetail = {
    issue: {
      id: 'i1',
      reference: 'TRI-2026-00001',
      projectId: 'p1',
      title: 'Checkout fails with UPI',
      status: 'REOPENED',
      severity: null,
      priority: null,
      assignee: null,
      reportCount: 2,
      firstReportedAt: T,
      lastReportedAt: T,
      createdAt: T,
      updatedAt: T,
      summary: null,
      rootCause: null,
      mergedIntoId: null,
      createdById: null,
      ...issueOver,
    },
    reports: [
      {
        bugId: 'bugA',
        reference: 'BUG-1',
        title: 'Checkout fails',
        status: 'NEW',
        severity: 'HIGH',
        createdAt: '2026-11-01T00:00:00.000Z',
        reportedBy: { id: 't1', name: 'Tess Tester' },
        source: 'SYSTEM',
        matchId: null,
        addedAt: T,
        profile: null,
      },
      {
        bugId: 'bugB',
        reference: 'BUG-2',
        title: 'UPI error',
        status: 'NEW',
        severity: 'CRITICAL',
        createdAt: '2026-11-02T00:00:00.000Z',
        reportedBy: { id: 't2', name: 'Sam Second' },
        source: 'SYSTEM',
        matchId: 'm0',
        addedAt: T,
        profile: null,
      },
    ],
    recommendations: { latest: [], history: [] },
    matches: [],
    decisions: [],
    recurrences: [],
    runs: [],
    externalIssues: [],
    can: { manage: true, platform: true },
    impact: {
      functionality: [],
      pages: [],
      endpoints: [],
      workflows: [],
      environments: { reportedOn: [], notYetReportedOn: [] },
      roles: [],
      testCases: [],
      executions: [],
      sharedCause: [],
    },
    history: {
      recurrences: [],
      reopened: [],
      returnedAfterFix: [],
      previouslyReported: [],
      similarRootCauses: [],
      areas: [],
      environments: [],
      priorDecisions: [],
    },
    assessment: {
      recommended: { severity: 'CRITICAL', priority: 'P0', score: 85 },
      confidence: { value: 64, reasons: ['Starts at 50.'], confirmed: false },
      factors: [
        {
          code: 'SEVERITY_BASE',
          sentence: 'Severity High from the reports.',
          points: 40,
          source: 'report',
          evidence: [],
        },
        {
          code: 'AI_VIEW',
          sentence: 'The model thinks Critical.',
          points: 20,
          source: 'ai',
          aiState: 'PROPOSED',
          evidence: [],
        },
        {
          code: 'MISSING',
          sentence: 'Steps are missing.',
          points: -5,
          source: 'report',
          evidence: [],
        },
        {
          code: 'HISTORY_RETURNED',
          sentence: 'Came back once.',
          points: 30,
          source: 'history',
          evidence: [],
        },
      ],
      severityReasons: ['High: the severity most reporters gave.'],
      effective: { severity: 'CRITICAL', priority: 'P0', source: 'engine' },
    },
    plan: {
      investigate: [
        { text: 'Read the payment logs', source: 'ai', evidence: [ref] },
        { text: 'Endpoint POST /pay (in 2 reports).', source: 'data', evidence: [] },
      ],
      evidence: [],
      missing: [],
      requestInfo: null,
      components: [],
      retest: { testCaseIds: [], steps: [], environments: [], issueIds: [] },
      together: [],
    },
    group: null,
    elsewhere: { sameOrganisation: [], platformWide: null },
    regression: { rounds: [], suspectedRegressions: [], repeatCatchers: [] },
    jira: { connected: false, canExport: false, keys: [], hint: null },
  }
  return { ...base, ...over }
}

function bugRead(over: Partial<TriageBugRead> = {}): TriageBugRead {
  return {
    id: 'bugA',
    reference: 'BUG-1',
    title: 'Checkout fails',
    description: 'Paying fails.',
    preCondition: null,
    stepsToReproduce: '1. Add to cart\n2. Pay with UPI',
    expectedResult: 'Order placed',
    actualResult: null,
    videoUrl: null,
    reproducibility: 'ALWAYS',
    deviceModel: null,
    osName: 'Windows',
    osVersion: '11',
    browser: 'Chrome',
    appVersion: null,
    networkType: null,
    createdAt: T,
    attachments: [],
    comments: [],
    ...over,
  }
}

function view(detail: IssueDetail, bugs: TriageBugRead[] = []): IssueViewData {
  return {
    detail,
    bugs: new Map(bugs.map((b) => [b.id, b])),
    index: buildEvidenceIndex(detail, bugs),
    portalBase: '/app/admin',
  }
}

const html = (el: ReactElement) => renderToStaticMarkup(el)
const none: IssueSlots = {}

// ─── Description ─────────────────────────────────────────────────────────────

test('one Description holds what is happening, the likely cause and what to do next, with no AI marking', () => {
  const d = makeDetail({
    recommendations: {
      latest: [
        rec('SUMMARY', { text: 'Payment fails at UPI.' }),
        rec('ROOT_CAUSE', { hypothesis: 'Null UPI handle.', component: 'payments' }),
      ],
      history: [],
    },
  })
  const out = html(<DescriptionSection data={view(d)} />)
  assert.equal((out.match(/<h2/g) ?? []).length, 1, 'one panel')
  assert.match(out, />Description</)
  assert.match(out, /What is happening[\s\S]*Payment fails at UPI\./)
  assert.match(out, /Likely cause[\s\S]*Null UPI handle\./)
  assert.match(out, /Component: payments/)
  assert.match(out, /What to do next[\s\S]*Read the payment logs/)
  assert.match(out, /<summary>Why<\/summary>/, 'the reasoning stays, closed')
  assert.doesNotMatch(out, /data-ai-mark|AI suggestion|not yet confirmed|suggested/i)
})

test('a person-written summary and cause win over the AI text', () => {
  const d = makeDetail(
    {
      recommendations: {
        latest: [
          rec('SUMMARY', { text: 'The AI text.' }),
          rec('ROOT_CAUSE', { hypothesis: 'AI cause.' }),
        ],
        history: [],
      },
    },
    { summary: 'Written by the PM.', rootCause: 'The gateway timeout is 2 s.' },
  )
  const out = html(<DescriptionSection data={view(d)} />)
  assert.match(out, /Written by the PM\./)
  assert.match(out, /The gateway timeout is 2 s\./)
  assert.doesNotMatch(out, /The AI text\.|AI cause\./)
})

test('a merged match says Merged, a rejected one is not shown, and nothing offers to accept or reject', () => {
  const d = makeDetail({
    matches: [
      match({ id: 'mAi', state: 'ACCEPTED' }),
      match({ id: 'mRej', state: 'REJECTED', explanation: 'Rejected one.' }),
    ],
  })
  const out = html(<MatchesSection data={view(d)} />)
  assert.match(out, /Likely duplicate/)
  assert.match(out, /81%/)
  assert.match(out, /BUG-2 and BUG-1/)
  assert.match(out, /Merged/)
  assert.doesNotMatch(out, /Rejected one\.|data-ai-mark|Accept|Reject/)
})

test('the issue page has no Triage summary, no Triage again and no AI tags', () => {
  const d = makeDetail({
    recommendations: { latest: [rec('SUMMARY', { text: 'Payment fails at UPI.' })], history: [] },
    matches: [match({})],
  })
  const out = html(<IssueView data={view(d)} slots={none} />)
  assert.doesNotMatch(
    out,
    /Triage summary|Triage again|data-ai-mark|AI suggestion|not yet confirmed/,
  )
  assert.match(out, /Payment fails at UPI\./)
})

// ─── Reproduce and reports ───────────────────────────────────────────────────

test('steps and expected vs actual come from the first report; a missing field says so', () => {
  const later = bugRead({ id: 'bugB', reference: 'BUG-2', stepsToReproduce: 'Later steps' })
  const out = html(<ReproduceSection data={view(makeDetail(), [later, bugRead()])} />)
  assert.match(out, /From <a[^>]*href="\/app\/admin\/bugs\/bugA"[^>]*>BUG-1<\/a>, the first report/)
  assert.match(out, /2\. Pay with UPI/)
  assert.match(out, /Order placed/)
  assert.match(out, /Not given in the report/)
  assert.doesNotMatch(out, /Later steps/)
})

test('each report shows how it joined, its comments, and a link to comment on the bug page', () => {
  const b = bugRead({
    comments: [
      {
        id: 'c1',
        body: 'Still failing on 2.4.1',
        isInternal: false,
        createdAt: T,
        author: { firstName: 'Tess', lastName: 'Tester' },
      },
    ],
  })
  const out = html(
    <ReportsSection
      data={view(makeDetail(), [b])}
      slots={{ report: (id) => <i data-slot={id} /> }}
    />,
  )
  assert.match(out, /Started this issue/)
  assert.match(out, /Added automatically as an exact duplicate/)
  assert.match(out, /Still failing on 2\.4\.1/)
  assert.match(out, /Comment on BUG-1/)
  assert.match(out, /Open BUG-2 for the full report/)
  assert.match(out, /data-slot="bugA"/)
  assert.match(out, /data-slot="bugB"/)
  assert.match(out, /<details[^>]*><summary>Full report<\/summary>/, 'closed by default')
})

// ─── Impact ──────────────────────────────────────────────────────────────────

test('impact shows only what it holds; not-yet-reported builds are never "unaffected"', () => {
  assert.equal(html(<ImpactSection data={view(makeDetail())} />), '')

  const d = makeDetail()
  d.impact = { ...d.impact, environments: { reportedOn: [], notYetReportedOn: ['Safari / iOS'] } }
  const out = html(<ImpactSection data={view(d)} />)
  assert.match(out, /Not reported on yet \(worth retesting\) \(1\)/)
  assert.match(out, /Safari \/ iOS/)
  assert.doesNotMatch(out, /unaffected|No data|\(0\)/i)
})

test('no test-case block without test cases (readers without testcase.read get none)', () => {
  assert.doesNotMatch(html(<ImpactSection data={view(makeDetail())} />), /impact-tests/)
  const d = makeDetail()
  d.impact = {
    ...d.impact,
    testCases: [{ id: 'tc1', title: 'Pay with UPI', feature: 'Checkout', relation: 'linked' }],
  }
  const out = html(<ImpactSection data={view(d)} />)
  assert.match(out, /impact-tests/)
  assert.match(out, /Pay with UPI/)
})

// ─── History, decisions, runs ────────────────────────────────────────────────

test('history reads in sentences', () => {
  const d = makeDetail()
  d.history = {
    ...d.history,
    returnedAfterFix: [{ bugId: 'bugB', fixedAt: T, returnedAt: T, daysToReturn: 12 }],
  }
  assert.match(
    html(<HistorySection data={view(d)} />),
    /Came back 12 days after it was marked fixed \(BUG-2\)\./,
  )
  assert.equal(html(<HistorySection data={view(makeDetail())} />), '')
})

test('a decision sentence is built from the fromValue/toValue objects', () => {
  const refs = { bugs: new Map([['bugA', 'BUG-1']]), issues: new Map<string, string>() }
  assert.equal(
    decisionSentence(
      decision({
        action: 'SET_PRIORITY',
        fromValue: { priority: 'P2' },
        toValue: { priority: 'P1', recommended: { priority: 'P2', severity: 'HIGH', score: 47 } },
      }),
      refs,
    ),
    'Changed priority from P2 to P1 (recommended P2, score 47)',
  )
  assert.equal(
    decisionSentence(
      decision({
        action: 'SET_SEVERITY',
        fromValue: { severity: null },
        toValue: { severity: 'LOW', recommended: { severity: 'HIGH', priority: 'P1', score: 60 } },
      }),
      refs,
    ),
    'Changed severity from not set to Low (recommended High, score 60)',
  )
  assert.equal(
    decisionSentence(
      decision({
        action: 'CONFIRM',
        fromValue: { status: 'NEW' },
        toValue: { status: 'CONFIRMED' },
      }),
      refs,
    ),
    'Confirmed the issue (New to Confirmed)',
  )
  // A system REOPEN row seen with a bare-string fromValue still reads.
  assert.equal(
    decisionSentence(
      decision({
        action: 'REOPEN',
        fromValue: 'VERIFIED' as never,
        toValue: { status: 'REOPENED' },
      }),
      refs,
    ),
    'Reopened (Verified to Reopened)',
  )
  assert.equal(
    decisionSentence(decision({ action: 'LINK_REPORT', bugId: 'bugA' }), refs),
    'Linked BUG-1 to this issue',
  )
  assert.equal(
    decisionSentence(
      decision({ action: 'ASSIGN', toValue: { assigneeId: 'pm1' } }),
      refs,
      new Map([['pm1', 'Priya Manager']]),
    ),
    'Assigned to Priya Manager',
  )
})

test('the decision list shows the note verbatim, "Automatic" for system rows, newest first', () => {
  const d = makeDetail({
    decisions: [
      decision({
        action: 'CREATE_ISSUE',
        source: 'SYSTEM',
        actor: null,
        actorId: null,
        bugId: 'bugA',
        createdAt: '2026-11-01T00:00:00.000Z',
      }),
      decision({
        action: 'NOT_A_BUG',
        note: 'Works as designed <b>',
        fromValue: { status: 'NEW' },
        toValue: { status: 'NOT_A_BUG' },
        createdAt: '2026-11-03T00:00:00.000Z',
      }),
    ],
  })
  const out = html(<ActivitySection data={view(d)} />)
  assert.ok(out.indexOf('Marked not a bug') < out.indexOf('Created this issue from BUG-1'))
  assert.match(out, /Works as designed &lt;b&gt;/)
  assert.match(out, /Automatic/)
  assert.match(out, /Priya Manager/)
})

// ─── Slots ───────────────────────────────────────────────────────────────────

test('the view places every decision slot', () => {
  const d = makeDetail({ matches: [match({})] })
  const tag = (name: string) => <i data-slot={name} />
  const out = html(
    <IssueView
      data={view(d)}
      slots={{
        notice: tag('notice'),
        status: tag('status'),
        assign: tag('assign'),
        severityPriority: tag('severityPriority'),
        report: (id) => tag(`report-${id}`),
      }}
    />,
  )
  for (const s of [
    'notice',
    'status',
    'assign',
    'severityPriority',
    'report-bugA',
    'report-bugB',
  ]) {
    assert.match(out, new RegExp(`data-slot="${s}"`), s)
  }
})

// ─── Simplified layout (KEEP-CUT 2a) ─────────────────────────────────────────

test('the description comes first; empty sections are left out', () => {
  const out = html(<IssueView data={view(makeDetail())} slots={none} />)
  const at = (t: string) => out.indexOf(`>${t}</h2>`)
  assert.ok(at('Description') >= 0)
  for (const t of ['How to reproduce', 'Activity']) assert.ok(at(t) > at('Description'), t)
  for (const t of [
    'Triage summary',
    'What is happening',
    'Likely cause',
    'Impact',
    'History',
    'Possible duplicates',
  ])
    assert.equal(at(t), -1, `${t} is not a section of its own`)
  assert.doesNotMatch(out, /Recommendation|confident|How this was worked out|AI runs/)
})
