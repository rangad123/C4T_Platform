/** Run with `npx tsx --test tests/triage-regression.test.tsx`. Expected copy comes from PHASE_4_DESIGN §3.2. */
import './css-modules-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { RegressionSection, roundSentence } from '@/components/triage/regression/RegressionSection'
import type { IssueDetail } from '@/lib/triage/types'

type Regression = IssueDetail['regression']
const empty: Regression = { rounds: [], suspectedRegressions: [], repeatCatchers: [] }

/** Only the fields the section reads; the rest of the detail is irrelevant here. */
function detail(
  regression: Regression,
  returnedAfterFix: IssueDetail['history']['returnedAfterFix'] = [],
): IssueDetail {
  return {
    issue: { id: 'i1', projectId: 'p1' },
    reports: [
      { bugId: 'bugA', reference: 'BUG-1' },
      { bugId: 'bugB', reference: 'BUG-2' },
      { bugId: 'bugC', reference: 'BUG-3' },
    ],
    decisions: [{ actor: { id: 'pm1', name: 'Priya' } }],
    impact: {
      testCases: [
        { id: 'tc1', title: 'UPI pay', feature: null, relation: 'linked' },
        { id: 'tc2', title: 'Card pay', feature: null, relation: 'linked' },
      ],
    },
    history: { returnedAfterFix },
    regression,
  } as unknown as IssueDetail
}
const html = (d: IssueDetail) =>
  renderToStaticMarkup(<RegressionSection ctx={{ detail: d, basePath: '/app/admin/triage' }} />)

const round = (over: Partial<Regression['rounds'][number]> = {}): Regression['rounds'][number] => ({
  round: 1,
  sentAt: '2026-12-03T06:00:00.000Z',
  sentById: 'pm1',
  testCaseIds: ['tc1', 'tc2'],
  reports: [
    { bugId: 'bugA', outcome: 'VERIFIED', at: '2026-12-04T06:00:00.000Z' },
    { bugId: 'bugB', outcome: 'VERIFIED', at: '2026-12-04T06:00:00.000Z' },
    { bugId: 'bugC', outcome: 'REOPENED', at: '2026-12-04T07:00:00.000Z' },
  ],
  executions: [
    {
      testReportId: 'x1',
      testCaseId: 'tc1',
      result: 'FAIL',
      at: '2026-12-03T08:00:00.000Z',
      reviewStatus: 'PENDING',
    },
  ],
  outcome: 'REOPENED',
  failedExecutions: 1,
  unassignedCaseIds: [],
  ...over,
})

test('a round reads as one sentence: when, who, reports verified, failed cases, outcome', () => {
  assert.equal(
    roundSentence(round(), detail(empty)),
    'Sent for retesting 3 Dec 2026 by Priya · 2 of 3 reports verified · test case "UPI pay" failed once · Reopened',
  )
})

test('without testcase.read the round still counts failed runs, naming no case', () => {
  const r = round({ testCaseIds: [], executions: [], outcome: 'PENDING' })
  assert.equal(
    roundSentence(r, detail(empty)),
    'Sent for retesting 3 Dec 2026 by Priya · 2 of 3 reports verified · 1 test run failed · Waiting for the retest',
  )
})

test('the section is hidden when there is nothing to show', () => {
  assert.equal(html(detail(empty)), '')
})

test('suspected regressions, repeat catchers, unassigned cases and returns are each shown', () => {
  const out = html(
    detail(
      {
        rounds: [round({ unassignedCaseIds: ['tc2'], outcome: 'VERIFIED' })],
        suspectedRegressions: [
          {
            testReportId: 'x9',
            testCaseId: 'tc1',
            at: '2026-12-10T06:00:00.000Z',
            reason: 'retestCase',
          },
        ],
        repeatCatchers: [
          { testCaseId: 'tc1', title: 'UPI pay', catches: 3, lastAt: '2026-12-10T06:00:00.000Z' },
        ],
      },
      [
        {
          bugId: 'bugA',
          fixedAt: '2026-12-01T00:00:00.000Z',
          returnedAt: '2026-12-13T00:00:00.000Z',
          daysToReturn: 12,
        },
      ],
    ),
  )
  assert.match(out, /Fix verification/)
  assert.match(out, /No tester is assigned to Card pay\./)
  assert.match(out, /href="\/app\/admin\/projects\/p1\?section=testing"/)
  assert.match(out, /Suspected regression/)
  assert.match(
    out,
    /Test case &quot;UPI pay&quot; failed on 10 Dec 2026, after\s+the fix was verified\./,
  )
  assert.match(out, /Catches this issue repeatedly: UPI pay \(3 times\)/)
  assert.match(out, /Came back 12 days after the fix \(BUG-1\)\./)
})
