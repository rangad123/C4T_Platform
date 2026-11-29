/**
 * Run with `npx tsx --test tests/triage-jira.test.tsx`.
 * The Jira panel (P4J): what it offers per state, the hint sentence, the
 * form → route mapping, and that a ?panel=jira&error= sentence shows once,
 * in the panel (not also in DecisionNotice).
 */
import './css-modules-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Module from 'node:module'
import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import { ApiError } from '@/lib/api/types'
import type { DecisionContext } from '@/lib/triage/decisions'
import { checkedAgo, jiraHintSentence, runJira } from '@/lib/triage/jira'
import type { IssueDetail } from '@/lib/triage/types'

const req = Module.createRequire(__filename)
req.cache[req.resolve('server-only')] = { exports: {} } as (typeof req.cache)[string]
const loadPanel = () => import('@/components/triage/jira/JiraPanel')
const loadDecisions = () => import('@/components/triage/decisions')

const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} }
const html = (el: ReactElement) =>
  renderToStaticMarkup(
    <AppRouterContext.Provider value={router as never}>{el}</AppRouterContext.Provider>,
  )

const NOW = Date.parse('2026-12-03T12:00:00Z')

function detail(o: {
  connected?: boolean
  canExport?: boolean
  manage?: boolean
  rows?: Partial<IssueDetail['externalIssues'][number]>[]
  hint?: IssueDetail['jira']['hint']
  status?: IssueDetail['issue']['status']
}): IssueDetail {
  const rows = (o.rows ?? []).map((r) => ({
    bugId: 'b1',
    provider: 'JIRA_CLOUD',
    key: 'QA-1',
    url: 'https://acme.atlassian.net/browse/QA-1',
    status: 'EXPORTED',
    remoteStatus: null,
    remoteCategory: null,
    remoteResolvedAt: null,
    checkedAt: null,
    checkError: null,
    ...r,
  }))
  return {
    issue: {
      id: 'iss1',
      reference: 'TRI-1',
      projectId: 'p1',
      title: 'Checkout fails',
      status: o.status ?? 'CONFIRMED',
    },
    reports: [],
    recommendations: { latest: [], history: [] },
    matches: [],
    can: { manage: o.manage ?? true, platform: true },
    externalIssues: rows,
    jira: {
      connected: o.connected ?? true,
      canExport: o.canExport ?? true,
      keys: [...new Set(rows.map((r) => r.key))],
      hint: o.hint ?? null,
    },
  } as unknown as IssueDetail
}

const ctx = (d: IssueDetail, extra: Partial<DecisionContext> = {}): DecisionContext => ({
  detail: d,
  basePath: '/app/admin/triage',
  ...extra,
})

async function panel(c: DecisionContext) {
  const { JiraPanel } = await loadPanel()
  return html(<JiraPanel ctx={c} now={NOW} />)
}

test('not in Jira: Create and Link for someone who may export; nothing for a reader when not connected', async () => {
  const out = await panel(ctx(detail({})))
  assert.match(out, /Create Jira issue/)
  assert.match(out, /Link existing issue/)
  assert.ok(!out.includes('Check Jira now'))
  const reader = await panel(ctx(detail({ canExport: false, manage: false })))
  assert.ok(
    !reader.includes('Create Jira issue') && !reader.includes('Link existing issue'),
    'no create or link without the export rule',
  )
  assert.match(reader, /Not in Jira yet/)
  assert.equal(await panel(ctx(detail({ connected: false, manage: false, canExport: false }))), '')
  assert.match(
    await panel(ctx(detail({ connected: false, canExport: false }))),
    /Connect Jira in organisation settings/,
  )
})

test('in Jira: the key links out with the status and the last check; no second create', async () => {
  const out = await panel(
    ctx(
      detail({
        rows: [
          {
            remoteStatus: 'In Review',
            checkedAt: new Date(NOW - 2 * 3600_000).toISOString() as never,
          },
        ],
      }),
    ),
  )
  assert.match(out, /href="https:\/\/acme.atlassian.net\/browse\/QA-1"/)
  assert.match(out, /In Review · Checked 2 h ago/)
  assert.match(out, /Check Jira now/)
  assert.ok(!out.includes('Create Jira issue'))
})

test('a reader who may not export sees status and Check, but no Create or Link', async () => {
  const out = await panel(ctx(detail({ canExport: false, manage: false, rows: [{}] })))
  assert.match(out, /Check Jira now/)
  assert.ok(!out.includes('Create Jira issue'))
  assert.ok(!out.includes('Link existing issue'))
})

test('the hint states what Jira shows and offers no status change', async () => {
  const done = detail({
    hint: 'jiraDone',
    rows: [
      {
        remoteStatus: 'Done',
        remoteCategory: 'done',
        remoteResolvedAt: '2026-12-03T10:00:00Z' as never,
      },
    ],
  })
  assert.match(jiraHintSentence(done)!, /^Jira marks QA-1 Done on .+\.$/)
  assert.equal(
    jiraHintSentence(detail({ hint: 'jiraOpen', rows: [{}] })),
    'Jira shows QA-1 open again.',
  )
  assert.equal(jiraHintSentence(detail({ rows: [{}] })), null)
  const out = await panel(ctx(done))
  assert.ok(!/MARK_FIXED|REOPEN|VERIFY/.test(out), 'the panel never posts a status decision')
})

test('a ?panel=jira&error= sentence shows once, in the panel, not in DecisionNotice', async () => {
  const msg = 'This issue is already in Jira as QA-1.'
  const c = ctx(detail({}), { panel: 'jira', error: msg })
  const { JiraPanel } = await loadPanel()
  const d = await loadDecisions()
  const out = html(
    <>
      <d.DecisionNotice ctx={c} />
      <JiraPanel ctx={c} now={NOW} />
    </>,
  )
  assert.equal(out.split(msg).length - 1, 1, 'shown exactly once')
  assert.ok(out.indexOf(msg) > out.indexOf('data-panel="jira"'), 'inside the Jira panel')
})

test('a failed link shows its sentence once, in the open link dialog', async () => {
  const msg = 'QA-99 is not in the connected Jira project.'
  const out = await panel(ctx(detail({}), { panel: 'jira', error: msg, edit: 'jira-link' }))
  assert.match(out, /Link an existing Jira issue/)
  assert.equal(out.split(msg).length - 1, 1, 'shown exactly once')
})

test('runJira posts the right route and keeps the API 4xx sentence', async () => {
  const calls: [string, unknown][] = []
  const ok = async (path: string, body?: unknown) => void calls.push([path, body])
  const f = (o: Record<string, string>) => {
    const fd = new FormData()
    for (const [k, v] of Object.entries(o)) fd.set(k, v)
    return fd
  }
  assert.deepEqual(await runJira(f({ op: 'export' }), 'iss1', ok), {
    kind: 'saved',
    action: 'JIRA_EXPORT',
  })
  assert.deepEqual(await runJira(f({ op: 'link', key: ' qa-12 ' }), 'iss1', ok), {
    kind: 'saved',
    action: 'JIRA_LINK',
  })
  assert.deepEqual(await runJira(f({ op: 'check' }), 'iss1', ok), {
    kind: 'saved',
    action: 'JIRA_CHECK',
  })
  assert.deepEqual(calls, [
    ['bug-tracker/triage-issues/iss1/export', undefined],
    ['bug-tracker/triage-issues/iss1/link', { key: 'QA-12' }],
    ['bug-tracker/triage-issues/iss1/check', undefined],
  ])
  assert.equal((await runJira(f({ op: 'link', key: 'nope' }), 'iss1', ok)).kind, 'failed')
  assert.equal((await runJira(f({ op: 'delete' }), 'iss1', ok)).kind, 'failed')
  assert.equal(calls.length, 3, 'nothing posted for a bad form')
  const refuse = async () => {
    throw new ApiError(409, {
      error: { code: 'CONFLICT', message: 'This issue is already in Jira as QA-1.' },
    } as never)
  }
  assert.deepEqual(await runJira(f({ op: 'export' }), 'iss1', refuse), {
    kind: 'failed',
    message: 'This issue is already in Jira as QA-1.',
  })
})

test('checkedAgo', () => {
  assert.equal(checkedAgo(null, NOW), null)
  assert.equal(checkedAgo(new Date(NOW - 20_000).toISOString(), NOW), 'Checked just now')
  assert.equal(checkedAgo(new Date(NOW - 12 * 60_000).toISOString(), NOW), 'Checked 12 min ago')
  assert.equal(checkedAgo(new Date(NOW - 3 * 86_400_000).toISOString(), NOW), 'Checked 3 days ago')
})
