import { describe, expect, it } from 'vitest'
import { buildPlan } from '../../src/modules/triage/recommend/index.js'
import type {
  HistoryView,
  ImpactView,
  IssueDetailCore,
  IssueReportView,
  PlanParts,
  PriorityAssessment,
  RecommendationView,
} from '../../src/modules/triage/triage.types.js'

/** buildPlan is pure: every expectation below comes from PHASE_2_DESIGN §4, not from a run. */

const env = (browser: string | null, os: string | null = null) => ({
  browser,
  browserVersion: null,
  os,
  osVersion: null,
  device: null,
  appVersion: null,
  network: null,
})

function report(
  bugId: string,
  reference: string,
  p: Partial<NonNullable<IssueReportView['profile']>> | null,
): IssueReportView {
  return {
    bugId,
    reference,
    title: reference,
    status: 'NEW',
    severity: 'MEDIUM',
    createdAt: new Date('2026-11-01'),
    reportedBy: { id: `u-${bugId}`, name: 'Tester' },
    source: 'SYSTEM',
    matchId: null,
    addedAt: new Date('2026-11-01'),
    profile:
      p === null
        ? null
        : {
            bugId,
            projectId: 'p1',
            version: 1,
            contentHash: 'h',
            errorSignature: null,
            urls: [],
            endpoints: [],
            stackFrames: [],
            components: [],
            environment: env(null),
            evidence: [],
            missingInfo: [],
            testCaseId: null,
            testReportId: null,
            ...p,
          },
  }
}

function rec(
  kind: RecommendationView['kind'],
  value: unknown,
  extra: Partial<RecommendationView> = {},
): RecommendationView {
  return {
    id: `rec-${kind}-${Math.random()}`,
    kind,
    value,
    rationale: 'r',
    evidence: [{ type: 'bug', id: 'b1', field: 'actualResult', quote: 'payment failed' }],
    confidence: 70,
    source: 'AI',
    model: 'fake',
    promptVersion: 'triage-analyse/2',
    state: 'PROPOSED',
    runId: 'run1',
    bugId: null,
    decidedById: null,
    decidedAt: null,
    createdAt: new Date('2026-11-02'),
    ...extra,
  }
}

const emptyImpact = (): ImpactView => ({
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

const emptyHistory: HistoryView = {
  recurrences: [],
  reopened: [],
  returnedAfterFix: [],
  previouslyReported: [],
  similarRootCauses: [],
  areas: [],
  environments: [],
  priorDecisions: [],
}

const assessment: PriorityAssessment = {
  recommended: { severity: 'HIGH', priority: 'P1', score: 55 },
  confidence: { value: 60, reasons: [], confirmed: false },
  factors: [],
  severityReasons: [],
  category: null,
  effective: { severity: 'HIGH', priority: 'P1', source: 'engine' },
}

function parts(over: {
  reports: IssueReportView[]
  latest?: RecommendationView[]
  history?: RecommendationView[]
  impact?: ImpactView
  group?: PlanParts['group']
  requestInfo?: PlanParts['requestInfo']
  bugs?: PlanParts['bugs']
  matches?: IssueDetailCore['matches']
  groupRefs?: PlanParts['groupRefs']
}): PlanParts {
  const latest = over.latest ?? []
  const detail = {
    issue: { id: 'i1', projectId: 'p1' },
    reports: over.reports,
    recommendations: { latest, history: over.history ?? latest },
    matches: over.matches ?? [],
    decisions: [],
  } as unknown as IssueDetailCore
  return {
    detail,
    impact: over.impact ?? emptyImpact(),
    history: emptyHistory,
    assessment,
    group: over.group ?? null,
    requestInfo: over.requestInfo ?? null,
    bugs:
      over.bugs ??
      over.reports.map((r) => ({
        bugId: r.bugId,
        reference: r.reference,
        featureName: null,
        videoUrl: null,
        attachments: [],
      })),
    groupRefs: over.groupRefs ?? [],
  }
}

describe('what to investigate', () => {
  it('AI steps first, then data leads: shared signature, top frame, endpoint, mixed results, shared environment', () => {
    const impact = emptyImpact()
    impact.endpoints = [
      {
        value: 'POST /api/pay',
        basis: 'profile',
        count: 2,
        sources: [{ type: 'profile', id: 'b1' }],
      },
    ]
    impact.testCases = [
      { id: 'tc1', title: 'Pay by card', feature: 'Checkout', relation: 'linked' },
    ]
    impact.executions = [
      {
        id: 'TR-a',
        testCaseId: 'tc1',
        result: 'PASS',
        browsers: 'Chrome',
        devices: null,
        reviewStatus: 'APPROVED',
        createdAt: new Date(),
        linked: false,
      },
      {
        id: 'TR-b',
        testCaseId: 'tc1',
        result: 'FAIL',
        browsers: 'Safari',
        devices: null,
        reviewStatus: 'APPROVED',
        createdAt: new Date(),
        linked: true,
      },
    ]
    const plan = buildPlan(
      parts({
        reports: [
          report('b1', 'BUG-1', {
            errorSignature: 'TypeError:x',
            stackFrames: ['pay.ts:10', 'a.ts:1'],
            environment: env('Safari'),
          }),
          report('b2', 'BUG-2', {
            errorSignature: 'TypeError:x',
            stackFrames: ['pay.ts:10'],
            environment: env('safari'),
          }),
        ],
        latest: [rec('INVESTIGATION', { steps: ['Check the token refresh'] })],
        impact,
      }),
    )
    expect(plan.investigate.map((i) => [i.source, i.text])).toEqual([
      ['ai', 'Check the token refresh'],
      ['data', 'Error "TypeError:x" appears in 2 of 2 reports (BUG-1, BUG-2).'],
      ['data', 'Top stack frame pay.ts:10 in BUG-1, BUG-2.'],
      ['data', 'Endpoint POST /api/pay (in 2 reports).'],
      ['data', 'Test case "Pay by card" passed in TR-a (Chrome) and failed in TR-b (Safari).'],
      ['data', 'Every report is on Safari; none of the passing executions (TR-a) mentions it.'],
    ])
    expect(plan.investigate[4]!.evidence).toEqual([
      { type: 'testReport', id: 'TR-a' },
      { type: 'testReport', id: 'TR-b' },
    ])
  })

  it('a rejected or superseded AI investigation is not used; no data means no leads', () => {
    const plan = buildPlan(
      parts({
        reports: [report('b1', 'BUG-1', {})],
        latest: [rec('INVESTIGATION', { steps: ['x'] }, { state: 'REJECTED' })],
      }),
    )
    expect(plan.investigate).toEqual([])
  })

  it('a shared environment that a passing execution mentions is not a lead', () => {
    const impact = emptyImpact()
    impact.executions = [
      {
        id: 'TR-a',
        testCaseId: 'tc1',
        result: 'PASS',
        browsers: 'Safari 17',
        devices: null,
        reviewStatus: 'APPROVED',
        createdAt: new Date(),
        linked: false,
      },
    ]
    const plan = buildPlan(
      parts({ reports: [report('b1', 'BUG-1', { environment: env('Safari') })], impact }),
    )
    expect(plan.investigate).toEqual([])
  })
})

describe('missing information', () => {
  it('"missing" when every report lacks it, "missing in BUG-x" when only some do; AI items too', () => {
    const plan = buildPlan(
      parts({
        reports: [
          report('b1', 'BUG-1', { missingInfo: ['expected', 'evidence'] }),
          report('b2', 'BUG-2', { missingInfo: ['expected'] }),
        ],
        latest: [rec('MISSING_INFO', { items: ['Which account type?'] }, { bugId: 'b2' })],
      }),
    )
    expect(plan.missing).toEqual([
      { text: 'Missing: expected result.', source: 'profile', bugIds: ['b1', 'b2'] },
      { text: 'Missing in BUG-1: a screenshot, video or log.', source: 'profile', bugIds: ['b1'] },
      { text: 'Which account type?', source: 'ai', bugIds: ['b2'] },
    ])
  })

  it('passes the request-info state through: asked and not answered vs answered', () => {
    const askedAt = new Date('2026-11-03')
    expect(
      buildPlan(parts({ reports: [], requestInfo: { askedAt, answered: false } })).requestInfo,
    ).toEqual({ askedAt, answered: false })
    expect(
      buildPlan(parts({ reports: [], requestInfo: { askedAt, answered: true } })).requestInfo,
    ).toEqual({ askedAt, answered: true })
    expect(buildPlan(parts({ reports: [] })).requestInfo).toBeNull()
  })
})

describe('likely component', () => {
  it('ranked human-accepted, AI-proposed, feature, profile; one entry per name with all supporting reports', () => {
    const history = [
      rec('ROOT_CAUSE', { hypothesis: 'h', component: 'AI guess' }, { state: 'PROPOSED' }),
      rec(
        'ROOT_CAUSE',
        { hypothesis: 'h', component: 'Payments' },
        { state: 'ACCEPTED', bugId: 'b1' },
      ),
      rec('ROOT_CAUSE', { hypothesis: 'h', component: 'Rejected one' }, { state: 'REJECTED' }),
    ]
    const plan = buildPlan(
      parts({
        reports: [
          report('b1', 'BUG-1', { components: ['payments', 'Cart'] }),
          report('b2', 'BUG-2', { components: [] }),
        ],
        history,
        bugs: [
          {
            bugId: 'b1',
            reference: 'BUG-1',
            featureName: 'Checkout',
            videoUrl: null,
            attachments: [],
          },
          {
            bugId: 'b2',
            reference: 'BUG-2',
            featureName: 'Payments',
            videoUrl: null,
            attachments: [],
          },
        ],
      }),
    )
    expect(plan.components).toEqual([
      { name: 'Payments', source: 'human', bugIds: ['b1', 'b2'] },
      { name: 'AI guess', source: 'ai', bugIds: ['b1', 'b2'] },
      { name: 'Checkout', source: 'feature', bugIds: ['b1'] },
      { name: 'Cart', source: 'profile', bugIds: ['b1'] },
    ])
  })
})

describe('supporting evidence', () => {
  it('attachment metadata, video, linked executions, verified quotes (each once) and live matches; never a rejected match', () => {
    const impact = emptyImpact()
    impact.executions = [
      {
        id: 'TR-b',
        testCaseId: 'tc1',
        result: 'FAIL',
        browsers: 'Safari',
        devices: null,
        reviewStatus: 'PENDING',
        createdAt: new Date(),
        linked: true,
      },
      {
        id: 'TR-c',
        testCaseId: 'tc1',
        result: 'PASS',
        browsers: null,
        devices: null,
        reviewStatus: 'PENDING',
        createdAt: new Date(),
        linked: false,
      },
    ]
    const match = (id: string, state: 'PROPOSED' | 'REJECTED') =>
      ({ id, state, explanation: `match ${id}` }) as unknown as IssueDetailCore['matches'][number]
    const plan = buildPlan(
      parts({
        reports: [report('b1', 'BUG-1', {})],
        bugs: [
          {
            bugId: 'b1',
            reference: 'BUG-1',
            featureName: null,
            videoUrl: 'https://v.example/1',
            attachments: [
              { id: 'att1', name: 'shot.png', mime: 'image/png', sizeBytes: 3 * 1024 * 1024 },
            ],
          },
        ],
        // Two recommendations citing the same quote: it is listed once.
        latest: [
          rec('SUMMARY', { text: 's' }),
          rec('ROOT_CAUSE', { hypothesis: 'h', component: null }),
        ],
        impact,
        matches: [match('m1', 'PROPOSED'), match('m2', 'REJECTED')],
      }),
    )
    expect(plan.evidence).toEqual([
      { ref: { type: 'attachment', id: 'att1' }, label: 'shot.png (image/png, 3.0 MB) on BUG-1' },
      { ref: { type: 'bug', id: 'b1', field: 'videoUrl' }, label: 'Video on BUG-1' },
      { ref: { type: 'testReport', id: 'TR-b' }, label: 'Execution TR-b: FAIL on Safari' },
      {
        ref: { type: 'bug', id: 'b1', field: 'actualResult', quote: 'payment failed' },
        label: '"payment failed"',
      },
      { ref: { type: 'match', id: 'm1' }, label: 'match m1' },
    ])
  })
})

describe('what to test after the fix, and what to investigate together', () => {
  it('linked cases first, member steps by reference, reported + not-yet-reported environments, group issues', () => {
    const impact = emptyImpact()
    impact.testCases = [
      { id: 'tc-feature', title: 'a', feature: null, relation: 'sameFeature' },
      { id: 'tc-scenario', title: 'b', feature: null, relation: 'sameScenario' },
      { id: 'tc-linked', title: 'c', feature: null, relation: 'linked' },
      { id: 'tc-profile', title: 'd', feature: null, relation: 'profile' },
    ]
    impact.environments = {
      reportedOn: [
        {
          value: { browser: 'Safari', os: 'iOS', device: null },
          basis: 'profile',
          count: 2,
          sources: [],
        },
      ],
      notYetReportedOn: ['Firefox'],
    }
    impact.sharedCause = [
      {
        fromIssueId: 'i1',
        toIssueId: 'i2',
        reason: 'errorSignature',
        detail: 'same error TypeError:x',
        likelySame: false,
        other: { id: 'i2', reference: 'TRI-2', title: 't', status: 'NEW' },
      },
      {
        fromIssueId: 'i1',
        toIssueId: 'i4',
        reason: 'match',
        detail: 'BUG-1 and BUG-9 look alike',
        matchId: 'm9',
        likelySame: true,
        other: { id: 'i4', reference: 'TRI-4', title: 't', status: 'NEW' },
      },
    ]
    const plan = buildPlan(
      parts({
        reports: [report('b1', 'BUG-1', {}), report('b2', 'BUG-2', null)],
        impact,
        group: {
          groupKey: 'g1',
          issueIds: ['i1', 'i2', 'i3'],
          reasons: ['same error TypeError:x'],
          bestPriority: 'P1',
        },
        groupRefs: [
          { id: 'i2', reference: 'TRI-2' },
          { id: 'i3', reference: 'TRI-3' },
        ],
      }),
    )
    expect(plan.retest).toEqual({
      testCaseIds: ['tc-linked', 'tc-profile', 'tc-scenario', 'tc-feature'],
      steps: [
        { type: 'bug', id: 'b1', field: 'stepsToReproduce' },
        { type: 'bug', id: 'b2', field: 'stepsToReproduce' },
      ],
      environments: ['Safari / iOS', 'Firefox'],
      issueIds: ['i2', 'i3'],
    })
    expect(plan.together).toEqual([
      { issueId: 'i2', reference: 'TRI-2', reason: 'May share a cause: same error TypeError:x' },
      {
        issueId: 'i4',
        reference: 'TRI-4',
        reason: 'May be the same issue (consider merging): BUG-1 and BUG-9 look alike',
      },
      {
        issueId: 'i3',
        reference: 'TRI-3',
        reason: 'Same root-cause group: same error TypeError:x',
      },
    ])
  })
})
