/**
 * The Bug triage tab: the summary of what triage did, and the triaged issues.
 */
import './css-modules-stub'
import './server-only-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { Table } from '@/components/ds/admin/Table'
import {
  TriageAllButton,
  TriageBatchProgress,
  TriageProgress,
} from '@/components/triage/run/TriageControls'
import { backlogColumns } from '@/components/triage/workspace/backlog-columns'
import { InsightLines } from '@/components/triage/workspace/Insights'
import { apiQuery, parseWorkspaceQuery, workspaceHref } from '@/components/triage/workspace/query'
import {
  allReports,
  freshTriageQuestion,
  progressSignature,
  safeBack,
  statesByIssue,
  toTriage,
  triageAllQuestion,
} from '@/lib/triage/run'
import type { BugTriageState, IssueListRow, TriageStateView } from '@/lib/triage/types'

const P = 'cprojectaaaaaaaaaaaaaaaa1'

const OPEN = 'NEW,NEEDS_INFO,CONFIRMED,IN_PROGRESS,REOPENED'
const LIVE = 'NEW,NEEDS_INFO,CONFIRMED,IN_PROGRESS,FIXED,RETESTING,VERIFIED,REOPENED,NOT_A_BUG'

const summary: TriageStateView['summary'] = {
  reports: 7,
  issues: 6,
  possibleDuplicates: 2,
  analysed: 5,
  running: 0,
  failed: 2,
  changed: 1,
  notTriaged: 3,
  failureReason: 'The AI key was refused.',
  lastAnalysedAt: null,
}

test('Triage all counts new, updated and failed reports, and says what it leaves alone', () => {
  assert.equal(toTriage(summary), 6) // 3 new, 1 updated and 2 whose analysis failed
  assert.match(triageAllQuestion(summary, false), /using your AI key\? The 4 already/) // no picker, nothing above to point at
  assert.equal(
    triageAllQuestion(summary, true),
    'Triage 3 new reports, 1 updated report and 2 reports whose AI analysis failed using the AI key chosen above? The 4 already triaged will be left alone.',
  )
})

test('an issue shows the most pressing state among its reports', () => {
  const s = (issueId: string, state: BugTriageState['state']): BugTriageState => ({
    bugId: `${issueId}-${state}`,
    issueId,
    state,
    step: null,
    stepLabel: null,
    message: null,
  })
  const by = statesByIssue([s('a', 'done'), s('a', 'running'), s('a', 'failed'), s('b', 'done')])
  assert.equal(by.get('a')?.state, 'running')
  assert.equal(by.get('b')?.state, 'done')
})

test('the watcher sees a step move, and only for the reports it watches', () => {
  const b = (bugId: string, step: 1 | 2): BugTriageState => ({
    bugId,
    issueId: null,
    state: 'running',
    step,
    stepLabel: 'x',
    message: null,
  })
  assert.notEqual(progressSignature([b('a', 1)], ''), progressSignature([b('a', 2)], ''))
  assert.equal(
    progressSignature([b('a', 1), b('z', 1)], 'a'),
    progressSignature([b('a', 1), b('z', 2)], 'a'),
  )
})

test('where starting it may send the reader back', () => {
  const back = `/app/admin/projects/${P}?section=bugs&bugPage=2`
  assert.equal(safeBack(back), back)
  for (const bad of ['https://evil.example', '//evil.example', '/app/admin/projects/x/../../y'])
    assert.equal(safeBack(bad), '/app/admin/projects', bad)
})

test("a triage link is the project's own tab", () => {
  assert.equal(
    workspaceHref('customer', { projectId: P, status: 'REOPENED' }),
    `/app/customer/projects/${P}?section=triage&status=REOPENED`,
  )
  assert.equal(workspaceHref('admin', {}), '/app/admin/projects')
})

const row: IssueListRow = {
  id: 'cissuebbbbbbbbbbbbbbbbbb1',
  reference: 'TRI-2026-00042',
  projectId: P,
  title: 'Checkout fails when paying with UPI',
  status: 'NEEDS_INFO',
  severity: null,
  priority: 'P1',
  assignee: null,
  reportCount: 4,
  firstReportedAt: '2026-11-01T10:00:00.000Z',
  lastReportedAt: '2026-11-25T10:00:00.000Z',
  createdAt: '2026-11-01T10:00:00.000Z',
  updatedAt: '2026-11-25T10:00:00.000Z',
  bugRefs: ['BUG-2026-00101', 'BUG-2026-00107'],
  category: 'FUNCTIONAL',
  areas: ['Payments', 'UPI', 'Cart', 'Login'],
  reporterCount: 3,
  duplicateCount: 7,
  recurrenceCount: 0,
  recommended: { severity: 'HIGH', priority: 'P2', score: 47, confidence: 62 },
  fixRank: 5,
}

const done: BugTriageState = {
  bugId: 'b',
  issueId: row.id,
  state: 'done',
  step: null,
  stepLabel: null,
  message: null,
}

test('the bug list names the testers bug, never the triage issue, and shows what a developer reads first', () => {
  const cols = backlogColumns()
  assert.deepEqual(
    cols.map((c) => c.header),
    [
      'Bug ID',
      'Title',
      'Category',
      'Severity',
      'Priority',
      'Assigned to',
      'Status',
      'AI confidence',
    ],
  )
  const html = renderToStaticMarkup(
    <Table
      columns={cols}
      rows={[row, { ...row, id: 'two', assignee: { id: 'u', name: 'Vikas K' }, duplicateCount: 0 }]}
      rowKey={(r) => r.id}
      rowHref={(r) => `/app/admin/triage/${r.id}`}
    />,
  )
  assert.match(html, /BUG-2026-00101/)
  assert.match(html, /\+7 duplicates/)
  assert.match(html, /Checkout fails when paying with UPI/)
  assert.match(html, /Functional/)
  // The person's P1 wins over the recommended P2; severity falls back to the recommendation.
  assert.match(html, /P1 high/)
  assert.match(html, /High/)
  assert.match(html, /Unassigned/)
  assert.match(html, /VK/)
  assert.match(html, /Needs information/)
  assert.match(html, /62%/)
  assert.doesNotMatch(html, /TRI-2026|suggested|Payments|25 Nov 2026|P2 medium/)
  assert.match(html, /href="\/app\/admin\/triage\/cissuebbbbbbbbbbbbbbbbbb1"/)
})

test('the insights give the five counts, singular and plural, and say so when nothing is triaged', () => {
  const html = renderToStaticMarkup(
    <InsightLines
      summary={{ triaged: 40, fixNow: 12, duplicates: 18, invalid: 1, deferred: 9, awaiting: 24 }}
    />,
  )
  assert.match(html, /<strong>12<\/strong> bugs should be fixed immediately/)
  assert.match(html, /<strong>18<\/strong> possible duplicate bugs detected/)
  assert.match(html, /<strong>1<\/strong> bug is invalid or cannot be reproduced/)
  assert.match(html, /<strong>9<\/strong> bugs can be deferred to the next release/)
  assert.match(html, /<strong>24<\/strong> bugs awaiting your approval for final triage/)
  const none = renderToStaticMarkup(
    <InsightLines
      summary={{ triaged: 0, fixNow: 0, duplicates: 0, invalid: 0, deferred: 0, awaiting: 0 }}
    />,
  )
  assert.match(none, /Nothing has been triaged in this project yet/)
})

test('a report waiting in line shows an empty bar, and the batch shows how many finished', () => {
  const waiting = { ...done, state: 'running' as const, step: 2 as const, stepLabel: 'Waiting' }
  const html = renderToStaticMarkup(<TriageProgress state={waiting} />)
  assert.match(html, /<progress[^>]*max="3"[^>]*value="0"/)
  assert.match(html, /Waiting in line/)
  const batch = renderToStaticMarkup(<TriageBatchProgress progress={{ done: 3, total: 7 }} />)
  assert.match(batch, /<progress[^>]*max="7"[^>]*value="3"/)
  assert.match(batch, /3 of 7 reports triaged/)
  assert.equal(renderToStaticMarkup(<TriageBatchProgress progress={null} />), '')
})

test('defaults: open statuses, recommended order, page 1', () => {
  const q = parseWorkspaceQuery({ projectId: P })
  assert.equal(q.apiStatus, OPEN)
  assert.equal(q.apiSort, 'fixOrder')
  assert.equal(q.filtered, false)
  assert.deepEqual(apiQuery({ ...q, projectId: P }), {
    projectId: P,
    q: undefined,
    status: OPEN,
    severity: undefined,
    priority: undefined,
    category: undefined,
    sort: 'fixOrder',
    order: undefined,
    page: 1,
    limit: 25,
  })
})

test('a closed status forces last-reported order', () => {
  for (const status of ['FIXED', 'all', 'FIXED,RETESTING,VERIFIED', LIVE]) {
    const q = parseWorkspaceQuery({ projectId: P, status })
    assert.equal(q.apiSort, 'lastReportedAt', status)
  }
  assert.equal(parseWorkspaceQuery({ projectId: P, status: 'all' }).apiStatus, undefined)
  // An open-only choice keeps the recommended order.
  assert.equal(parseWorkspaceQuery({ projectId: P, status: 'REOPENED' }).apiSort, 'fixOrder')
  // A chosen sort is not overridden.
  const q = parseWorkspaceQuery({
    projectId: P,
    status: 'FIXED',
    sort: 'firstReportedAt',
    order: 'asc',
  })
  assert.equal(q.apiSort, 'firstReportedAt')
})

test('values that do not parse are dropped', () => {
  const q = parseWorkspaceQuery({
    projectId: 'not-a-cuid',
    status: 'NEW,BOGUS',
    severity: 'SEVERE',
    priority: 'P9',
    sort: 'priority',
    order: 'sideways',
    page: '-3',
  })
  assert.equal(q.projectId, undefined)
  assert.equal(q.apiStatus, OPEN)
  assert.equal(q.severity, undefined)
  assert.equal(q.priority, undefined)
  assert.equal(q.apiSort, 'fixOrder')
  assert.equal(q.order, undefined)
  assert.equal(q.page, 1)
  const ok = parseWorkspaceQuery({
    projectId: P,
    search: '  BUG-12 ',
    severity: 'HIGH',
    priority: 'P0',
    page: '3',
  })
  assert.deepEqual(
    [ok.search, ok.severity, ok.priority, ok.page, ok.filtered],
    ['BUG-12', 'HIGH', 'P0', 3, true],
  )
})

test('Triage all offers the keys above its button, the chosen one selected, and warns about one that failed its test', () => {
  const html = (aiKeys: Parameters<typeof TriageAllButton>[0]['aiKeys'], s = summary) =>
    renderToStaticMarkup(
      <TriageAllButton
        projectId={P}
        back="/app/admin/projects/p?section=triage"
        summary={s}
        aiKeys={aiKeys}
      />,
    )
  const keys = {
    ok: true as const,
    chosenId: 'b',
    keys: [
      {
        id: 'a',
        label: 'Mine',
        kind: 'personal' as const,
        model: 'm1',
        status: 'working' as const,
      },
      {
        id: 'b',
        label: 'Shared',
        kind: 'organisational' as const,
        model: 'm2',
        status: 'failed' as const,
      },
    ],
  }
  const withKeys = html(keys)
  assert.match(withKeys, /name="keyId"/)
  assert.match(withKeys, /<option value="b" selected="">Shared · m2 \(last test failed\)<\/option>/)
  assert.match(withKeys, /<option value="a">Mine · m1<\/option>/)
  assert.ok(
    withKeys.indexOf('name="keyId"') < withKeys.indexOf('Triage all ('),
    'the picker sits above the button',
  )
  assert.match(html({ ok: true, chosenId: null, keys: [] }), /You have no AI key yet/)
  // Keys that could not be read say nothing wrong about the person's keys, and the question does not point at a picker.
  assert.doesNotMatch(html(null), /no AI key yet|name="keyId"|chosen above/)
  // No key chosen yet: the picker must be filled in before it submits.
  assert.match(html({ ...keys, chosenId: null }), /<select[^>]*required/)
  assert.match(
    html({ ok: false, message: 'AI Studio could not be reached.' }),
    /could not be reached/,
  )
  // Nothing new, updated or failed: only Fresh triage is left, still with the picker.
  const settled = html(keys, { ...summary, notTriaged: 0, changed: 0, failed: 0 })
  assert.match(settled, /Fresh triage/)
  assert.doesNotMatch(settled, /Triage all \(/)
  assert.match(settled, /name="keyId"/)
  // No reports at all: nothing to offer.
  assert.equal(html(keys, { ...summary, reports: 0, notTriaged: 0 }), '')
  // Fresh triage sits to the left of Triage all.
  assert.ok(withKeys.indexOf('Fresh triage') < withKeys.indexOf('Triage all ('))
})

test('Fresh triage takes every report again and says what it will redo', () => {
  assert.equal(allReports(summary), 10) // 7 in issues and 3 new
  assert.equal(
    freshTriageQuestion(summary, true),
    'Triage all 10 reports again from scratch using the AI key chosen above? The 4 already triaged will be analysed again too.',
  )
  assert.match(freshTriageQuestion(summary, false), /using your AI key\?/)
})
