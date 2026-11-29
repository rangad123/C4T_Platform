/** Run with `npx tsx --test tests/triage-detail.test.tsx`. Expected values come from PHASE_3_DESIGN §4. */
import './css-modules-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  ActivitySection,
  CauseSection,
  HistorySection,
  ImpactSection,
  MatchesSection,
  PlanSection,
  RecommendationSection,
  ReportsSection,
  ReproduceSection,
  SummarySection,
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
const marks = (s: string) => (s.match(/data-ai-mark="/g) ?? []).length
const none: IssueSlots = {}

// ─── AI marking ──────────────────────────────────────────────────────────────

test('an AI summary carries the AI mark; a person-written summary does not', () => {
  const ai = makeDetail({
    recommendations: { latest: [rec('SUMMARY', { text: 'Payment fails at UPI.' })], history: [] },
  })
  const out = html(<SummarySection data={view(ai)} slots={none} />)
  assert.match(out, /Payment fails at UPI\./)
  assert.match(out, /data-ai-mark="PROPOSED"/)
  assert.match(out, /AI suggestion/)

  const human = makeDetail({}, { summary: 'Written by the PM.' })
  const out2 = html(<SummarySection data={view(human)} slots={none} />)
  assert.match(out2, /Written by the PM\./)
  assert.equal(marks(out2), 0)
})

test('an accepted AI summary stays marked as AI, "accepted by" the person who accepted it', () => {
  const r = rec('SUMMARY', { text: 'Payment fails at UPI.' }, { state: 'ACCEPTED' })
  const d = makeDetail(
    {
      recommendations: { latest: [r], history: [] },
      decisions: [decision({ action: 'ACCEPT_RECOMMENDATION', recommendationId: r.id })],
    },
    { summary: 'Payment fails at UPI.' },
  )
  const out = html(<SummarySection data={view(d)} slots={none} />)
  assert.match(out, /data-ai-mark="ACCEPTED"/)
  assert.match(out, /accepted by Priya Manager/)
})

test('an AI root cause is marked; a person-written cause is not, and the AI one stays reviewable beside it', () => {
  const r = rec('ROOT_CAUSE', { hypothesis: 'Null UPI handle.', component: 'payments' })
  const ai = makeDetail({ recommendations: { latest: [r], history: [] } })
  const out = html(<CauseSection data={view(ai)} slots={none} />)
  assert.match(out, /Null UPI handle\./)
  assert.match(out, /data-ai-mark="PROPOSED"/)

  const human = makeDetail({}, { rootCause: 'The gateway timeout is 2 s.' })
  assert.equal(marks(html(<CauseSection data={view(human)} slots={none} />)), 0)

  const both = makeDetail(
    { recommendations: { latest: [r], history: [] } },
    { rootCause: 'The gateway timeout is 2 s.' },
  )
  const reviewed: string[] = []
  const out3 = html(
    <CauseSection
      data={view(both)}
      slots={{ recommendation: (x) => (reviewed.push(x.id), null) }}
    />,
  )
  assert.match(out3, /The gateway timeout is 2 s\./)
  assert.equal(marks(out3), 1, 'only the AI alternative is marked')
  assert.deepEqual(reviewed, [r.id])
})

test('a non-AI recommendation is never marked as AI', () => {
  const d = makeDetail({
    recommendations: {
      latest: [rec('SUMMARY', { text: 'From rules.' }, { source: 'SYSTEM' })],
      history: [],
    },
  })
  assert.equal(marks(html(<SummarySection data={view(d)} slots={none} />)), 0)
})

test('an AI match is marked, a system match is not; rejected matches are not shown as current', () => {
  const d = makeDetail({
    matches: [
      match({ id: 'mAi' }),
      match({ id: 'mSys', method: 'SYSTEM', kind: 'EXACT_DUPLICATE', explanation: 'Same error.' }),
      match({ id: 'mRej', state: 'REJECTED', explanation: 'Rejected one.' }),
    ],
  })
  const out = html(<MatchesSection data={view(d)} slots={none} />)
  assert.equal(marks(out), 1)
  assert.match(out, /Likely duplicate/)
  assert.match(out, /81%/)
  assert.match(out, /BUG-2 and BUG-1/)
  assert.doesNotMatch(out, /Rejected one\./)
})

test('an AI plan step is marked; a data lead reads "From the report data"', () => {
  const out = html(<PlanSection data={view(makeDetail())} slots={none} />)
  assert.equal(marks(out), 1)
  assert.match(out, /From the report data/)
})

// ─── Recommendation ──────────────────────────────────────────────────────────

test("the points table shows each factor's points and recommended.score as the total", () => {
  const d = makeDetail()
  const out = html(<RecommendationSection data={view(d)} slots={none} />)
  const table = out.slice(out.indexOf('data-testid="points-table"'), out.indexOf('</table>'))
  const points = [...table.matchAll(/data-points="(-?\d+)"/g)].map((m) => Number(m[1]))
  assert.deepEqual(points, [40, 20, -5, 30])
  const total = Number(/data-testid="points-total"[^>]*>(\d+)</.exec(table)?.[1])
  assert.equal(total, 85)
  assert.match(table, /−5/, 'true minus sign')
  assert.match(table, /P0 because the score is 75 or more/)
  assert.equal(marks(table), 1, 'only the AI factor is marked')
})

test('confidence is shown apart from the points table', () => {
  const out = html(<RecommendationSection data={view(makeDetail())} slots={none} />)
  const table = out.slice(out.indexOf('data-testid="points-table"'), out.indexOf('</table>'))
  assert.doesNotMatch(table, /64%/)
  assert.match(out, /data-testid="confidence"[^>]*>64%/)
})

test('a person-set priority reads "Set by a person; the suggestion was P2"', () => {
  const d = makeDetail({}, { priority: 'P1' })
  d.assessment = {
    ...d.assessment,
    recommended: { ...d.assessment.recommended, priority: 'P2' },
    effective: { ...d.assessment.effective, priority: 'P1', source: 'human' },
  }
  assert.match(
    html(<RecommendationSection data={view(d)} slots={none} />),
    /Priority P1\. Set by a person; the suggestion was P2\./,
  )
  assert.doesNotMatch(
    html(<RecommendationSection data={view(makeDetail())} slots={none} />),
    /Set by a person/,
  )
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

test('empty impact lists read "No data in this project shows"; not-yet-reported builds are never "unaffected"', () => {
  const empty = html(<ImpactSection data={view(makeDetail())} slots={none} />)
  assert.match(empty, /No data in this project shows affected functionality/)
  assert.match(empty, /No data in this project shows which roles are affected/)

  const d = makeDetail()
  d.impact = { ...d.impact, environments: { reportedOn: [], notYetReportedOn: ['Safari / iOS'] } }
  const out = html(<ImpactSection data={view(d)} slots={none} />)
  assert.match(out, /Not reported on yet \(worth retesting\) \(1\)/)
  assert.match(out, /Safari \/ iOS/)
  assert.doesNotMatch(out, /unaffected/i)
})

test('no test-case block without test cases (readers without testcase.read get none)', () => {
  assert.doesNotMatch(
    html(<ImpactSection data={view(makeDetail())} slots={none} />),
    /impact-tests/,
  )
  const d = makeDetail()
  d.impact = {
    ...d.impact,
    testCases: [{ id: 'tc1', title: 'Pay with UPI', feature: 'Checkout', relation: 'linked' }],
  }
  const out = html(<ImpactSection data={view(d)} slots={none} />)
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
  assert.match(
    html(<HistorySection data={view(makeDetail())} />),
    /No earlier occurrences in this project\./,
  )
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

test('a BLOCKED run shows its message verbatim, in the closed "AI runs" at the end of Activity', () => {
  const d = makeDetail({
    runs: [
      {
        id: 'r1',
        projectId: 'p1',
        kind: 'ANALYSE',
        bugId: 'bugA',
        issueId: 'i1',
        requestedById: null,
        payerId: null,
        status: 'BLOCKED',
        message: 'The project manager has no AI key.',
        model: null,
        promptVersion: null,
        startedAt: null,
        finishedAt: T,
        createdAt: T,
      },
    ],
  })
  const out = html(<ActivitySection data={view(d)} />)
  assert.match(out, /The project manager has no AI key\./)
  assert.match(out, /<details[^>]*><summary>AI runs<\/summary>(?:(?!<\/details>).)*no AI key/s)
  assert.doesNotMatch(out, /<details[^>]* open/)
})

// ─── Slots ───────────────────────────────────────────────────────────────────

test('the view places every decision slot, and offers review only on PROPOSED suggestions', () => {
  const proposed = rec('ROOT_CAUSE', { hypothesis: 'Null handle.' })
  const accepted = rec('SUMMARY', { text: 'Fails.' }, { state: 'ACCEPTED' })
  const d = makeDetail(
    { recommendations: { latest: [proposed, accepted], history: [] }, matches: [match({})] },
    { summary: 'Fails.' },
  )
  const tag = (name: string) => <i data-slot={name} />
  const reviewed: string[] = []
  const out = html(
    <IssueView
      data={view(d)}
      slots={{
        notice: tag('notice'),
        status: tag('status'),
        assign: tag('assign'),
        severityPriority: tag('severityPriority'),
        requestInfo: tag('requestInfo'),
        recommendation: (r) => (reviewed.push(r.id), tag(`rec-${r.kind}`)),
        match: (m) => tag(`match-${m.id}`),
        report: (id) => tag(`report-${id}`),
      }}
    />,
  )
  for (const s of [
    'notice',
    'status',
    'assign',
    'severityPriority',
    'requestInfo',
    'match-m1',
    'report-bugA',
    'report-bugB',
    'rec-ROOT_CAUSE',
  ]) {
    assert.match(out, new RegExp(`data-slot="${s}"`), s)
  }
  assert.deepEqual(reviewed, [proposed.id], 'an accepted suggestion gets no review control')
})

// ─── Simplified layout (KEEP-CUT 2a) ─────────────────────────────────────────

test('the AI summary, recommendation and plan come first; the evidence follows', () => {
  const out = html(<IssueView data={view(makeDetail())} slots={none} />)
  const order = [
    'What is happening',
    'Recommendation',
    'What to do next',
    'How to reproduce',
    'Reports',
    'Possible duplicates',
    'Likely cause',
    'Impact',
    'History',
    'Activity',
  ].map((t) => out.indexOf(`>${t}</h2>`))
  assert.ok(
    order.every((i) => i >= 0),
    JSON.stringify(order),
  )
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order,
  )
  assert.doesNotMatch(out, />Issue<\/h2>/, 'the facts panel is gone (badges and subtitle say it)')
})

test('the points sit in a closed "How this was worked out", which says what points are', () => {
  const out = html(<RecommendationSection data={view(makeDetail())} slots={none} />)
  const at = out.indexOf('<summary>How this was worked out</summary>')
  assert.ok(at >= 0)
  assert.ok(out.indexOf('data-testid="points-table"') > at, 'table inside the disclosure')
  assert.match(
    out,
    /Each reason below adds or takes away points\. The total sets the suggested priority \(75 or more is P0, 50 or more is P1, 25 or more is P2, below that P3\)/,
  )
  assert.doesNotMatch(out, /<details[^>]* open/)
  assert.match(out, /Suggested priority P/)
})
