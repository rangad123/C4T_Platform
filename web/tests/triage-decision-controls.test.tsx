/**
 * Run with `npx tsx --test tests/triage-*.test.ts tests/triage-*.test.tsx`.
 * The decision controls as a customer and as the platform side: which forms
 * render, which modal opens, and where an error shows.
 */
import './css-modules-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Module from 'node:module'
import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import type { DecisionContext } from '@/lib/triage/decisions'
import type { IssueDetail } from '@/lib/triage/types'

// The controls import the 'use server' module, which pulls in `server-only`.
// Under node it would throw on import, so it is stubbed before the dynamic import below.
const req = Module.createRequire(__filename)
req.cache[req.resolve('server-only')] = { exports: {} } as (typeof req.cache)[string]
const load = () => import('@/components/triage/decisions')

const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} }
function html(el: ReactElement): string {
  return renderToStaticMarkup(
    <AppRouterContext.Provider value={router as never}>{el}</AppRouterContext.Provider>,
  )
}

function detail(platform: boolean, status: IssueDetail['issue']['status'] = 'NEW'): IssueDetail {
  return {
    issue: {
      id: 'iss1',
      reference: 'TRI-1',
      projectId: 'p1',
      title: 'Checkout fails',
      status,
      severity: null,
      priority: null,
      assignee: null,
      summary: null,
      rootCause: null,
      mergedIntoId: null,
    },
    reports: [
      { bugId: 'b1', reference: 'BUG-1', title: 'Pay button dead' },
      { bugId: 'b2', reference: 'BUG-2', title: 'Cannot pay' },
    ],
    recommendations: {
      latest: [{ id: 'r1', kind: 'ROOT_CAUSE', state: 'PROPOSED' }],
      history: [],
    },
    matches: [{ id: 'm1', kind: 'LIKELY_DUPLICATE', state: 'PROPOSED' }],
    can: { manage: true, platform },
    assessment: {
      recommended: { severity: 'HIGH', priority: 'P2', score: 47 },
      effective: { severity: 'HIGH', priority: 'P2', source: 'engine' },
    },
  } as unknown as IssueDetail
}

function ctx(platform: boolean, extra: Partial<DecisionContext> = {}): DecisionContext {
  return {
    detail: detail(platform),
    basePath: platform ? '/app/admin/triage' : '/app/customer/triage',
    assignees: [{ id: 'u1', name: 'Priya PM', kind: 'manager' }],
    ...extra,
  }
}

async function everything(c: DecisionContext): Promise<string> {
  const d = await load()
  return html(
    <>
      <d.DecisionNotice ctx={c} />
      <d.StatusActions ctx={c} />
      <d.SeverityPriorityControls ctx={c} />
      <d.AssignControl ctx={c} />
      <d.EditIssueControl ctx={c} />
      <d.RecommendationReview ctx={c} rec={c.detail.recommendations.latest[0]!} />
      <d.MatchReview ctx={c} match={c.detail.matches[0]!} />
      <d.ReportControls ctx={c} bugId="b1" />
      <d.LinkReportControl ctx={c} />
      <d.MergeIssueControl ctx={c} />
      <d.RequestInfoControl ctx={c} />
    </>,
  )
}

const PLATFORM_ACTIONS = [
  'SET_SEVERITY',
  'SET_PRIORITY',
  'ASSIGN',
  'ACCEPT_RECOMMENDATION',
  'REJECT_RECOMMENDATION',
  'ACCEPT_MATCH',
  'REJECT_MATCH',
]
const PLATFORM_LABELS = [
  'Set severity',
  'Set priority',
  'Assigned to',
  'Separate',
  'Link a report',
  'Mark as duplicate',
  'Request information',
  'Edit issue',
]

test('a customer sees only the status decisions: no severity, priority, assign, link, merge, separate or request-info', async () => {
  const out = await everything(ctx(false))
  for (const action of PLATFORM_ACTIONS)
    assert.ok(!out.includes(`value="${action}"`), `customer must not see ${action}`)
  for (const label of PLATFORM_LABELS)
    assert.ok(!out.includes(label), `customer must not see ${label}`)
  assert.match(out, /Confirm issue/)
  assert.match(out, /Mark not a bug/)
})

test('the platform side sees every control, and the recommendation it overrides', async () => {
  const out = await everything(ctx(true))
  for (const action of PLATFORM_ACTIONS)
    assert.ok(out.includes(`value="${action}"`), `platform sees ${action}`)
  for (const label of [...PLATFORM_LABELS, 'Confirm issue', 'Mark not a bug'])
    assert.ok(out.includes(label), `platform sees ${label}`)
  assert.match(out, /Recommended: P2, high severity \(score <span[^>]*>47<\/span>\)/)
  assert.match(out, /Priya PM/)
  assert.match(out, /Unassigned/)
})

test('a modal opens only for its own edit key', async () => {
  const closed = await everything(ctx(true))
  assert.ok(!closed.includes('value="NOT_A_BUG"'), 'Not a bug form is inside a closed modal')
  const open = await everything(ctx(true, { edit: 'not-a-bug' }))
  assert.ok(open.includes('value="NOT_A_BUG"'))
  assert.match(open, /Each report moves to Rejected with this reason/)
  assert.ok(!open.includes('value="SEPARATE_REPORT"'), 'other modals stay closed')
})

test('an error shows only in the panel that raised it, as text', async () => {
  const msg = 'Only an administrator or the project manager can assign an issue.'
  const out = await everything(ctx(true, { panel: 'assign', error: msg }))
  assert.equal(out.split(msg).length - 1, 1, 'shown exactly once')
  const d = await load()
  assert.ok(
    html(<d.AssignControl ctx={ctx(true, { panel: 'assign', error: msg })} />).includes(msg),
  )
  assert.ok(
    !html(<d.SeverityPriorityControls ctx={ctx(true, { panel: 'assign', error: msg })} />).includes(
      msg,
    ),
  )
  const nasty = await everything(ctx(true, { panel: 'status', error: '<script>alert(1)</script>' }))
  assert.ok(!nasty.includes('<script>alert(1)'))
  assert.ok(nasty.includes('role="alert"'))
})

test('Separate is hidden on the last report; a merged issue offers no decisions', async () => {
  const d = await load()
  const one = ctx(true)
  one.detail = { ...one.detail, reports: one.detail.reports.slice(0, 1) }
  assert.equal(html(<d.ReportControls ctx={one} bugId="b1" />), '')
  const merged = ctx(true)
  merged.detail = {
    ...detail(true, 'MERGED'),
    issue: { ...detail(true).issue, status: 'MERGED', mergedIntoId: 'iss2' },
  }
  const out = await everything(merged)
  assert.ok(!out.includes('<form'), 'no decision forms on a merged issue')
  assert.match(out, /merged into another one/)
  assert.ok(out.includes('/app/admin/triage/iss2'))
})

test('a success notice reads the fixed copy for its action', async () => {
  const d = await load()
  assert.match(
    html(<d.DecisionNotice ctx={ctx(true, { notice: 'SET_PRIORITY' })} />),
    /Priority saved\./,
  )
  assert.equal(html(<d.DecisionNotice ctx={ctx(true, { notice: 'whatever' })} />), '')
})

test('an error whose control is gone (the issue moved meanwhile) shows at the top instead of being lost', async () => {
  const d = await load()
  const msg =
    'This issue is CONFIRMED and cannot move to CONFIRMED. From here it can go to: IN_PROGRESS, FIXED, NOT_A_BUG, MERGED.'
  const moved = ctx(true, { panel: 'confirm', edit: 'confirm', error: msg })
  moved.detail = detail(true, 'CONFIRMED')
  assert.ok(html(<d.DecisionNotice ctx={moved} />).includes('cannot move to CONFIRMED'))
  assert.ok(!html(<d.StatusActions ctx={moved} />).includes('cannot move to CONFIRMED'))
  // While the control is still there, the error stays in its panel only.
  const still = ctx(true, { panel: 'confirm', edit: 'confirm', error: msg })
  assert.equal(html(<d.DecisionNotice ctx={still} />), '')
  assert.ok(html(<d.StatusActions ctx={still} />).includes('cannot move to CONFIRMED'))
  // A suggestion someone else already decided.
  const gone = ctx(true, { panel: 'rec-r1', error: 'This recommendation was already accepted.' })
  gone.detail = { ...gone.detail, recommendations: { latest: [], history: [] } }
  assert.match(html(<d.DecisionNotice ctx={gone} />), /already accepted/)
})

test('every visible control has a label that points at it (axe label / select-name)', async () => {
  for (const edit of [undefined, 'edit', 'not-a-bug']) {
    const out = await everything(ctx(true, { edit }))
    const fors = new Set([...out.matchAll(/<label[^>]*\bfor="([^"]+)"/g)].map((m) => m[1]))
    const controls = [...out.matchAll(/<(input|select|textarea)\b([^>]*)>/g)]
      .map((m) => m[2]!)
      .filter((attrs) => !/type="(hidden|submit|checkbox)"/.test(attrs))
    assert.ok(controls.length > 0)
    const ids = controls.map((attrs) => /\bid="([^"]+)"/.exec(attrs)?.[1])
    for (const [i, id] of ids.entries())
      assert.ok(id && fors.has(id), `unlabelled control (edit=${edit}): ${controls[i]}`)
    assert.equal(new Set(ids).size, ids.length, `ids are unique (edit=${edit})`)
  }
})
