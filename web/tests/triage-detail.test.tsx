/** Run with `npx tsx --test tests/triage-detail.test.tsx`. The issue page has a few sections; each says one thing, briefly. */
import './css-modules-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  AssignmentSection,
  ChangesSection,
  DescriptionSection,
  DuplicateSection,
  RootCauseSection,
  TriageResultSection,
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
    bugReference: 'BUG-2',
    candidateReference: 'BUG-1',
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
      category: 'FUNCTIONAL',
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
    type: 'FUNCTIONAL',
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

// ─── The seven sections ──────────────────────────────────────────────────────

test('the description is the summary, then expected, actual, environment, the testers bugs and what is missing', () => {
  const d = makeDetail(
    {
      recommendations: {
        latest: [rec('SUMMARY', { text: 'Paying with UPI returns an error.' })],
        history: [],
      },
      plan: {
        ...makeDetail().plan,
        missing: [{ text: 'No screenshot, video or log', source: 'profile', bugIds: ['bugA'] }],
      },
    },
    {},
  )
  const out = html(<DescriptionSection data={view(d, [bugRead()])} />)
  assert.match(out, />Bug Description Analysis</)
  assert.match(out, /Paying with UPI returns an error\./)
  assert.match(out, /Order placed/)
  assert.match(out, /Not given in the report/) // the actual result was empty
  assert.match(out, /Chrome \/ Windows 11/)
  assert.match(out, /href="\/app\/admin\/bugs\/bugA">BUG-1</)
  assert.match(out, /href="\/app\/admin\/bugs\/bugB">BUG-2</)
  assert.match(out, /by 2 testers/)
  assert.match(out, /Missing<\/dt><dd>No screenshot, video or log/)
  assert.match(out, /Steps to reproduce/)
  assert.doesNotMatch(out, /TRI-|AI suggestion|not yet confirmed|Accept|Reject/)
})

test('a person-written summary wins over the AI text, and without either the first report is read', () => {
  const both = makeDetail(
    { recommendations: { latest: [rec('SUMMARY', { text: 'AI words.' })], history: [] } },
    { summary: 'Person words.' },
  )
  const out = html(<DescriptionSection data={view(both, [bugRead()])} />)
  assert.match(out, /Person words\./)
  assert.doesNotMatch(out, /AI words/)
  assert.match(
    html(<DescriptionSection data={view(makeDetail(), [bugRead()])} />),
    /Paying fails\./,
  )
})

test('category, severity and priority sit in one panel of three columns', () => {
  const d = makeDetail({
    recommendations: {
      latest: [rec('CLASSIFICATION', { category: 'FUNCTIONAL', area: 'Payments' })],
      history: [],
    },
  })
  const out = html(
    <TriageResultSection
      data={view(d, [bugRead()])}
      slots={{ severity: <i data-slot="sev" />, priority: <i data-slot="pri" /> }}
    />,
  )
  assert.match(out, />Category, Severity and Priority<\/h2>/)
  assert.equal((out.match(/data-column=/g) ?? []).length, 3)
  assert.ok(out.indexOf('data-column="Category"') < out.indexOf('data-column="Severity"'))
  assert.ok(out.indexOf('data-column="Severity"') < out.indexOf('data-column="Priority"'))
  assert.match(out, /Functional/)
  assert.match(out, /Area<\/dt><dd>Payments/)
  assert.match(out, /Reproducibility<\/dt><dd>Always/)
  assert.match(out, /Critical/)
  assert.match(out, /AI confidence 64%/)
  assert.match(out, /High: the severity most reporters gave\./)
  assert.match(out, /P0 critical/)
  assert.match(out, /Score 85/)
  // The three factors that added the most points, never the one that took points away.
  assert.match(
    out,
    /Severity High from the reports\.[\s\S]*Came back once\.[\s\S]*The model thinks Critical\./,
  )
  assert.doesNotMatch(out, /Steps are missing/)
  assert.match(out, /data-slot="sev"/)
  assert.match(out, /data-slot="pri"/)
  const none = makeDetail()
  none.assessment.category = null
  const unset = html(
    <TriageResultSection data={view(none, [bugRead({ type: null })])} slots={{}} />,
  )
  assert.match(unset, /Not set/)
  assert.match(unset, /Area<\/dt><dd>Not identified/)
})

test('duplicate detection names the testers bugs: merged ones, flagged ones, or says none were found', () => {
  const merged = html(
    <DuplicateSection
      data={view(makeDetail({ matches: [match({ state: 'ACCEPTED' })] }))}
      slots={{ report: (id) => <i data-slot={id} /> }}
    />,
  )
  assert.match(merged, />Duplicate Detection</)
  assert.match(merged, /1 duplicate report merged into BUG-1\./)
  assert.match(merged, /BUG-2<\/a>: UPI error/)
  assert.match(merged, /81% match/)
  assert.match(merged, /data-slot="bugB"/)

  const single = makeDetail({
    matches: [match({ state: 'PROPOSED', bugReference: 'BUG-9', candidateReference: 'BUG-1' })],
  })
  single.reports = single.reports.slice(0, 1)
  const flagged = html(<DuplicateSection data={view(single)} slots={none} />)
  assert.match(flagged, /BUG-9 may repeat BUG-1 \(81% match\)\. It is a separate bug for now\./)
  assert.doesNotMatch(flagged, /another report|TRI-/)

  const clear = makeDetail()
  clear.reports = clear.reports.slice(0, 1)
  assert.match(html(<DuplicateSection data={view(clear)} slots={none} />), /No duplicates found\./)
})

test('a person-set severity and priority say what the AI recommended', () => {
  const d = makeDetail({}, { severity: 'LOW', priority: 'P3' })
  d.assessment.effective = { severity: 'LOW', priority: 'P3', source: 'human' }
  const out = html(<TriageResultSection data={view(d)} slots={none} />)
  assert.match(out, /Set by a person/)
  assert.match(out, /The AI recommended Critical\./)
  assert.match(out, /The AI recommended P0\./)
})

test('the summary of changes lists what triage changed, the merge, and the latest decisions', () => {
  const d = makeDetail()
  d.assessment.effective = { severity: 'CRITICAL', priority: 'P0', source: 'engine' }
  d.reports[0]!.severity = 'LOW'
  d.reports[1]!.severity = 'LOW'
  d.assessment.category = 'SECURITY'
  d.decisions = [
    {
      id: 'd1',
      projectId: 'p1',
      issueId: 'i1',
      action: 'CREATE_ISSUE',
      source: 'SYSTEM',
      actorId: null,
      actor: null,
      fromValue: null,
      toValue: null,
      note: null,
      bugId: null,
      matchId: null,
      recommendationId: null,
      createdAt: '2026-11-03T00:00:00.000Z',
    },
    {
      id: 'd2',
      projectId: 'p1',
      issueId: 'i1',
      action: 'CONFIRM',
      source: 'HUMAN',
      actorId: 'u1',
      actor: { id: 'u1', name: 'Dev Dana' },
      fromValue: { status: 'NEW' },
      toValue: { status: 'CONFIRMED' },
      note: null,
      bugId: null,
      matchId: null,
      recommendationId: null,
      createdAt: '2026-11-04T00:00:00.000Z',
    },
  ]
  const out = html(<ChangesSection data={view(d, [bugRead()])} />)
  assert.match(out, />Summary of Changes<\/h2>/)
  assert.match(out, /Severity raised from Low to Critical\./)
  assert.match(out, /Category changed from Functional to Security\./)
  assert.match(out, /1 duplicate report merged into BUG-1\./)
  assert.match(out, /Gave final triage approval \(New to Approved\), by Dev Dana\./)
  assert.doesNotMatch(out, /Created this issue/)
  const same = makeDetail()
  same.reports = same.reports.slice(0, 1)
  same.reports[0]!.severity = 'CRITICAL'
  assert.match(
    html(<ChangesSection data={view(same, [bugRead()])} />),
    /Nothing has changed since the reports came in\./,
  )
})

test('assignment names the developer or says nobody is assigned', () => {
  assert.match(
    html(
      <AssignmentSection data={view(makeDetail())} slots={{ assign: <i data-slot="assign" /> }} />,
    ),
    /Not assigned yet\.[\s\S]*data-slot="assign"/,
  )
  const d = makeDetail({}, { assignee: { id: 'u1', name: 'Dev Dana' } })
  assert.match(html(<AssignmentSection data={view(d)} slots={none} />), /Dev Dana/)
})

test('root cause gives the likely cause, its component and at most three next steps', () => {
  const d = makeDetail({
    recommendations: {
      latest: [
        rec('ROOT_CAUSE', { hypothesis: 'The UPI callback times out.', component: 'payments-api' }),
      ],
      history: [],
    },
  })
  d.plan.investigate = [1, 2, 3, 4].map((n) => ({
    text: `Step ${n}`,
    source: 'data' as const,
    evidence: [],
  }))
  const out = html(<RootCauseSection data={view(d)} />)
  assert.match(out, />Root Cause Analysis</)
  assert.match(out, /The UPI callback times out\./)
  assert.match(out, /Component: payments-api/)
  assert.match(out, /Step 3/)
  assert.doesNotMatch(out, /Step 4/)
  assert.match(html(<RootCauseSection data={view(makeDetail())} />), /Not analysed yet\./)
})

test('the page has these sections in this order and no others', () => {
  const out = html(
    <IssueView
      data={view(makeDetail(), [bugRead()])}
      slots={{ actions: <i data-slot="actions" /> }}
    />,
  )
  const titles = [
    'Summary of Changes',
    'Bug Description Analysis',
    'Category, Severity and Priority',
    'Duplicate Detection',
    'Developer Assignment',
    'Root Cause Analysis',
  ]
  const at = titles.map((t) => out.indexOf(`>${t}</h2>`))
  assert.ok(
    at.every((n) => n >= 0),
    `all present: ${at}`,
  )
  assert.deepEqual(
    [...at].sort((a, b) => a - b),
    at,
    'in order',
  )
  assert.equal((out.match(/<h2/g) ?? []).length, titles.length, 'nothing else')
  assert.ok(out.indexOf('data-slot="actions"') > at.at(-1)!, 'the two decisions come last')
  assert.doesNotMatch(
    out,
    /Triage summary|Possible duplicates|Activity|Impact|History|Recommendation<\/h2>.*AI suggestion/,
  )
})

// ─── Sentences kept for the decision list elsewhere ──────────────────────────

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
    'Gave final triage approval (New to Approved)',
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
