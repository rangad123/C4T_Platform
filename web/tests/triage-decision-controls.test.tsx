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
    plan: { missing: [], requestInfo: null },
    regression: { rounds: [] },
    decisions: [],
    runs: [],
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
      <d.NextActions ctx={c} />
      <d.SeverityPriorityControls ctx={c} />
      <d.AssignControl ctx={c} />
      <d.RecommendationReview ctx={c} rec={c.detail.recommendations.latest[0]!} />
      <d.MatchReview ctx={c} match={c.detail.matches[0]!} />
      <d.ReportControls ctx={c} bugId="b1" />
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
  assert.match(out, /The suggestion \(P2, high severity\) stays in the activity/)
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
  assert.ok(!html(<d.NextActions ctx={moved} />).includes('cannot move to CONFIRMED'))
  // While the control is still there, the error stays in its panel only.
  const still = ctx(true, { panel: 'confirm', edit: 'confirm', error: msg })
  assert.equal(html(<d.DecisionNotice ctx={still} />), '')
  assert.ok(html(<d.NextActions ctx={still} />).includes('cannot move to CONFIRMED'))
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

// ─── Next-action bar ─────────────────────────────────────────────────────────

const primaries = (out: string) => out.split('c4t-btn--primary').length - 1

function at(
  platform: boolean,
  status: IssueDetail['issue']['status'],
  extra: Partial<DecisionContext> = {},
) {
  const c = ctx(platform, extra)
  c.detail = detail(platform, status)
  return c
}

test('the bar offers one primary decision per state, with the other legal moves beside it', async () => {
  const d = await load()
  const expect: [IssueDetail['issue']['status'], string | null][] = [
    ['NEW', 'Confirm issue'],
    ['NEEDS_INFO', 'Confirm issue'],
    ['IN_PROGRESS', 'Mark fixed'],
    ['REOPENED', 'Mark fixed'],
    ['FIXED', 'Send for retesting'],
    ['RETESTING', null],
    ['VERIFIED', null],
    ['NOT_A_BUG', null],
  ]
  for (const platform of [true, false]) {
    for (const [status, label] of expect) {
      const out = html(<d.NextActions ctx={at(platform, status)} />)
      assert.equal(
        primaries(out),
        label ? 1 : 0,
        `${status} (platform=${platform}) has one primary at most`,
      )
      if (label)
        assert.match(
          out,
          new RegExp(`c4t-btn--primary[^>]*>(?:(?!</a>|</button>).)*${label}`),
          status,
        )
    }
  }
  // REOPENED still offers Confirm (secondary) next to the primary Mark fixed.
  assert.match(html(<d.NextActions ctx={at(true, 'REOPENED')} />), /Confirm issue/)
  // Retesting: nothing to press, but Reopen stays reachable.
  assert.match(html(<d.NextActions ctx={at(false, 'RETESTING')} />), /Reopen issue/)
})

test('a confirmed, unassigned issue makes Assign the primary, in the bar instead of the aside', async () => {
  const d = await load()
  const c = at(true, 'CONFIRMED')
  const bar = html(<d.NextActions ctx={c} />)
  assert.ok(bar.includes('value="ASSIGN"'))
  assert.equal(primaries(bar), 1)
  assert.match(bar, /c4t-btn--primary[^>]*>(?:(?!<\/button>).)*Assign/)
  assert.equal(html(<d.AssignControl ctx={c} />), '', 'not twice')
  const assigned = at(true, 'CONFIRMED')
  assigned.detail = {
    ...assigned.detail,
    issue: { ...assigned.detail.issue, assignee: { id: 'u1', name: 'Priya PM' } },
  } as IssueDetail
  assert.ok(!html(<d.NextActions ctx={assigned} />).includes('value="ASSIGN"'))
  assert.ok(html(<d.AssignControl ctx={assigned} />).includes('value="ASSIGN"'))
  // A customer has no Assign: Mark fixed is the primary.
  assert.match(
    html(<d.NextActions ctx={at(false, 'CONFIRMED')} />),
    /c4t-btn--primary[^>]*>(?:(?!<\/button>).)*Mark fixed/,
  )
})

test('link, merge and edit sit under More actions, open while one of their modals is; customers get no empty menu', async () => {
  const d = await load()
  const closed = html(<d.NextActions ctx={at(true, 'NEW')} />)
  assert.match(closed, /<details[^>]*><summary>More actions<\/summary>/)
  for (const l of ['Link a report', 'Mark as duplicate', 'Edit issue'])
    assert.ok(closed.includes(l), l)
  assert.doesNotMatch(closed, /<details[^>]* open/)
  for (const edit of ['link', 'merge', 'edit'])
    assert.match(
      html(<d.NextActions ctx={at(true, 'NEW', { edit })} />),
      /<details[^>]* open/,
      edit,
    )
  assert.ok(!html(<d.NextActions ctx={at(false, 'NEW')} />).includes('More actions'))
})

test('the bar says where the issue stands, with the reason behind it', async () => {
  const d = await load()
  const c = at(false, 'REOPENED')
  c.detail = {
    ...c.detail,
    decisions: [
      { action: 'REOPEN', note: 'Old reason', createdAt: '2026-11-01T00:00:00.000Z' },
      { action: 'REOPEN', note: 'Still fails on Safari', createdAt: '2026-11-03T00:00:00.000Z' },
    ],
  } as unknown as IssueDetail
  assert.match(html(<d.NextActions ctx={c} />), /Reopened: Still fails on Safari/)
  const r = at(true, 'RETESTING')
  r.detail = {
    ...r.detail,
    regression: { rounds: [{ reports: [{ outcome: 'VERIFIED' }, { outcome: 'PENDING' }] }] },
  } as unknown as IssueDetail
  assert.match(html(<d.NextActions ctx={r} />), /Waiting for the retest: 1 of 2 reports verified\./)
  assert.match(html(<d.NextActions ctx={at(true, 'NEW')} />), /Waiting for a decision\./)
})

test('Run AI analysis: offered to the platform side, with why the last run stopped', async () => {
  const d = await load()
  assert.equal(html(<d.AnalyseControl ctx={ctx(false)} />), '')

  const c = ctx(true)
  assert.match(html(<d.AnalyseControl ctx={c} />), /Run AI analysis/)
  c.detail = {
    ...c.detail,
    runs: [
      { kind: 'INGEST', status: 'DONE', message: 'Not this one' },
      { kind: 'ANALYSE', status: 'BLOCKED', message: 'You have no AI key.' },
    ],
  } as unknown as IssueDetail
  const out = html(<d.AnalyseControl ctx={c} />)
  assert.match(out, /You have no AI key\./)
  assert.match(out, /Run AI analysis/)
  assert.doesNotMatch(out, /Not this one/)
})
