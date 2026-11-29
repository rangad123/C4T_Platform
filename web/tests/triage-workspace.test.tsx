/**
 * The Bug triage workspace's Overview and backlog (PHASE_3_DESIGN §3).
 * Expected values come from the design's tables, not from running the code.
 */
import './css-modules-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { Table } from '@/components/ds/admin/Table'
import { TriageOverview } from '@/components/triage/workspace/TriageOverview'
import { backlogColumns } from '@/components/triage/workspace/backlog-columns'
import { apiQuery, parseWorkspaceQuery, FIX_ORDER_NOTE } from '@/components/triage/workspace/query'
import { countsLine, overviewTiles } from '@/components/triage/workspace/tiles'
import type { IssueListRow, TriageInsights } from '@/lib/triage/types'

const P = 'cprojectaaaaaaaaaaaaaaaa1'

// Every count distinct, so a tile showing the wrong field fails.
const counts: TriageInsights['counts'] = {
  open: 101,
  total: 11,
  newReports: 22,
  urgent: 33,
  duplicateReports: 44,
  needsReview: 55,
  recurredAfterFix: 66,
  fixed: 77,
  reopened: 88,
}

const insights: TriageInsights = {
  fixOrder: [],
  groups: [],
  counts,
  history: {
    areas: [{ area: 'Checkout', issueCount: 4, reportCount: 9, reopenedCount: 1 }],
    environments: [{ dimension: 'browser', value: 'Safari', issueCount: 3, reportCount: 5 }],
    recurring: [
      {
        issueId: 'cissueaaaaaaaaaaaaaaaaaa1',
        reference: 'TRI-2026-00009',
        count: 2,
        lastAt: '2026-11-20T10:00:00.000Z',
      },
    ],
    windowDays: 90,
  },
}

const OPEN = 'NEW,NEEDS_INFO,CONFIRMED,IN_PROGRESS,REOPENED'
const LIVE = 'NEW,NEEDS_INFO,CONFIRMED,IN_PROGRESS,FIXED,RETESTING,VERIFIED,REOPENED,NOT_A_BUG'

test('five tiles, the decision queue first; each shows its own count and links to a list that filters', () => {
  const tiles = overviewTiles(counts, 'admin', P)
  const ws = (qs: string) => `/app/admin/triage?projectId=${P}&${qs}`
  const expected: [string, number, string][] = [
    ['Needs a decision', 55, ws(`status=${encodeURIComponent(OPEN)}`)],
    ['Critical or high', 33, ws(`priority=${encodeURIComponent('P0,P1')}`)],
    ['Reopened', 88, ws('status=REOPENED')],
    ['Fixed or retesting', 77, ws(`status=${encodeURIComponent('FIXED,RETESTING,VERIFIED')}`)],
    ['New reports', 22, `/app/admin/bugs?projectId=${P}&status=NEW`],
  ]
  assert.deepEqual(
    tiles.map((t) => [t.label, t.value, t.href]),
    expected,
  )
  // Unique issues and duplicates are one line, not tiles.
  assert.equal(countsLine(counts), '11 issues · 55 reports · 44 duplicates grouped')
  assert.equal(countsLine({ ...counts, total: 1, duplicateReports: 0 }), '1 issue · 1 report')
  // The tile link parses back to the P0,P1 filter the API takes.
  assert.equal(parseWorkspaceQuery({ projectId: P, priority: 'P0,P1' }).priority, 'P0,P1')
  assert.equal(parseWorkspaceQuery({ projectId: P, priority: 'P0,P9' }).priority, undefined)
  // The customer portal links into its own pages.
  assert.ok(overviewTiles(counts, 'customer', P).every((t) => t.href.startsWith('/app/customer/')))
})

test('the Overview renders the tiles, then the three history lists inside one closed Patterns disclosure', () => {
  const html = renderToStaticMarkup(
    <TriageOverview insights={insights} portal="customer" projectId={P} />,
  )
  for (const n of [22, 33, 55, 77, 88]) assert.match(html, new RegExp(`>${n}<`))
  for (const n of [101, 11, 44, 66])
    assert.doesNotMatch(html, new RegExp(`>${n}<`), `${n} is not a tile`)
  assert.match(html, /<details[^>]*><summary>Patterns in the last 90 days<\/summary>/)
  assert.match(html, /Often affected areas/)
  assert.match(html, /Checkout/)
  assert.match(html, /Repeated environments/)
  assert.match(html, /Browser: Safari/)
  assert.match(html, /Came back/)
  assert.match(html, /href="\/app\/customer\/triage\/cissueaaaaaaaaaaaaaaaaaa1"/)
  assert.equal((html.match(/last 90 days/g) ?? []).length, 1, 'the window is said once')
})

test('an empty history list is hidden', () => {
  const html = renderToStaticMarkup(
    <TriageOverview
      insights={{
        ...insights,
        history: { areas: [], environments: [], recurring: [], windowDays: 90 },
      }}
      portal="admin"
      projectId={P}
    />,
  )
  assert.doesNotMatch(html, /Often affected areas|Repeated environments|Came back|Patterns/)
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
  areas: ['Payments', 'UPI', 'Cart', 'Login'],
  reporterCount: 3,
  duplicateCount: 7,
  recurrenceCount: 0,
  recommended: { severity: 'HIGH', priority: 'P2', score: 47, confidence: 62 },
  fixRank: 5,
}

test('the issue list renders its 8 columns from one row', () => {
  const cols = backlogColumns()
  assert.deepEqual(
    cols.map((c) => c.header),
    ['Issue', 'Status', 'Priority', 'Severity', 'Assigned to', 'Area', 'Reports', 'Last reported'],
  )
  const html = renderToStaticMarkup(
    <Table
      columns={cols}
      rows={[row]}
      rowKey={(r) => r.id}
      rowHref={(r) => `/app/admin/triage/${r.id}`}
    />,
  )
  assert.match(html, /Checkout fails when paying with UPI/)
  assert.match(html, /TRI-2026-00042 · #5/)
  // Severity: no person's value → the engine's, marked suggested. Priority: the person's P1, not the suggested P2.
  assert.match(html, /High<\/span><span class="suggested">suggested/)
  assert.match(html, /P1 high/)
  assert.doesNotMatch(html, /P2 medium/)
  assert.equal((html.match(/suggested</g) ?? []).length, 1)
  assert.doesNotMatch(html, /62%/, 'confidence stays on the issue page')
  assert.match(html, /Needs information/)
  assert.match(html, /Payments, UPI \+2/)
  // 7 duplicates + the first report = 8 reports, from 3 testers.
  assert.match(html, />8 · 3 testers</)
  assert.match(html, /Unassigned/)
  assert.doesNotMatch(html, /1 Nov 2026/, 'first reported is a sort, not a column')
  assert.match(html, /25 Nov 2026/)
  assert.match(html, /href="\/app\/admin\/triage\/cissuebbbbbbbbbbbbbbbbbb1"/)
})

test('an assigned row shows the name; a row without rank or areas shows the reference and a dash', () => {
  const html = renderToStaticMarkup(
    <Table
      columns={backlogColumns()}
      rows={[{ ...row, assignee: { id: 'u', name: 'Priya Shah' }, fixRank: null, areas: [] }]}
      rowKey={(r) => r.id}
    />,
  )
  assert.match(html, /Priya Shah/)
  assert.doesNotMatch(html, /Unassigned|#5/)
  assert.match(html, /—/)
})

test('defaults: open statuses, recommended order, page 1', () => {
  const q = parseWorkspaceQuery({ projectId: P })
  assert.equal(q.apiStatus, OPEN)
  assert.equal(q.apiSort, 'fixOrder')
  assert.equal(q.note, null)
  assert.equal(q.filtered, false)
  assert.deepEqual(apiQuery({ ...q, projectId: P }), {
    projectId: P,
    q: undefined,
    status: OPEN,
    severity: undefined,
    priority: undefined,
    sort: 'fixOrder',
    order: undefined,
    page: 1,
    limit: 25,
  })
})

test('a closed status forces last-reported order and says why', () => {
  for (const status of ['FIXED', 'all', 'FIXED,RETESTING,VERIFIED', LIVE]) {
    const q = parseWorkspaceQuery({ projectId: P, status })
    assert.equal(q.apiSort, 'lastReportedAt', status)
    assert.equal(q.note, FIX_ORDER_NOTE, status)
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
  assert.equal(q.note, null)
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
