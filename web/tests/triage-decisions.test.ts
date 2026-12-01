/**
 * Run with `npx tsx --test tests/triage-*.test.ts tests/triage-*.test.tsx`.
 * Which decision controls show (per role and status), the form parser, and
 * how a failed decision is reported. Expected values come from
 * PHASE_3_DESIGN.md §5, not from running the code.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '@/lib/api/types'
import {
  GENERIC_FAILURE,
  NOTE_REQUIRED,
  basePathFor,
  controlsFor,
  failureMessage,
  outcomeUrl,
  parseDecisionForm,
  runAnalysis,
  runDecision,
  type Control,
} from '@/lib/triage/decisions'
import {
  ISSUE_TRANSITIONS,
  TRIAGE_ISSUE_STATUSES,
  type IssueDetail,
  type TriageIssueStatus,
} from '@/lib/triage/types'

type Who = 'none' | 'customer' | 'platform'
const CAN: Record<Who, IssueDetail['can']> = {
  none: { manage: false, platform: false },
  customer: { manage: true, platform: false },
  platform: { manage: true, platform: true },
}

function shown(status: TriageIssueStatus, who: Who): Control[] {
  const detail = { can: CAN[who], issue: { status } as IssueDetail['issue'] }
  return [...controlsFor(detail)].sort()
}

// §5 table: status decision → statuses it is shown in.
const STATUS_TABLE: Record<string, TriageIssueStatus[]> = {
  CONFIRM: ['NEW', 'NEEDS_INFO', 'REOPENED', 'NOT_A_BUG'],
  NOT_A_BUG: ['NEW', 'NEEDS_INFO', 'CONFIRMED'],
  MARK_FIXED: ['CONFIRMED', 'IN_PROGRESS', 'REOPENED'],
  SEND_RETEST: ['FIXED'],
  REOPEN: ['FIXED', 'RETESTING', 'VERIFIED'],
  MERGE_ISSUE: ['NEW', 'NEEDS_INFO', 'CONFIRMED'],
  REQUEST_INFO: ['NEW', 'NEEDS_INFO'],
}
const CUSTOMER_FIVE = ['CONFIRM', 'NOT_A_BUG', 'MARK_FIXED', 'SEND_RETEST', 'REOPEN']
const ANY_BUT_MERGED = [
  'ASSIGN',
  'EDIT',
  'LINK_REPORT',
  'REVIEW_MATCH',
  'REVIEW_RECOMMENDATION',
  'SEPARATE_REPORT',
  'SET_PRIORITY',
  'SET_SEVERITY',
]

function expected(status: TriageIssueStatus, who: Who): string[] {
  if (who === 'none' || status === 'MERGED') return []
  const status_ = Object.keys(STATUS_TABLE).filter((a) => STATUS_TABLE[a]!.includes(status))
  if (who === 'customer') return status_.filter((a) => CUSTOMER_FIVE.includes(a)).sort()
  return [...status_, ...ANY_BUT_MERGED].sort()
}

for (const status of TRIAGE_ISSUE_STATUSES) {
  for (const who of ['none', 'customer', 'platform'] as const) {
    test(`controlsFor: ${who} on ${status}`, () => {
      assert.deepEqual(shown(status, who), expected(status, who))
    })
  }
}

test('customers never get more than their five, in any status', () => {
  for (const status of TRIAGE_ISSUE_STATUSES) {
    for (const c of shown(status, 'customer'))
      assert.ok(CUSTOMER_FIVE.includes(c), `${c} on ${status}`)
  }
  // Spot checks that a customer does get them where legal.
  assert.deepEqual(shown('NEW', 'customer'), ['CONFIRM', 'NOT_A_BUG'])
  assert.deepEqual(shown('FIXED', 'customer'), ['REOPEN', 'SEND_RETEST'])
})

test('every status button offered is a legal ISSUE_TRANSITIONS move (asking again for information keeps NEEDS_INFO)', () => {
  const TARGET: Record<string, TriageIssueStatus> = {
    CONFIRM: 'CONFIRMED',
    NOT_A_BUG: 'NOT_A_BUG',
    MARK_FIXED: 'FIXED',
    SEND_RETEST: 'RETESTING',
    REOPEN: 'REOPENED',
    MERGE_ISSUE: 'MERGED',
    REQUEST_INFO: 'NEEDS_INFO',
  }
  for (const status of TRIAGE_ISSUE_STATUSES) {
    for (const c of shown(status, 'platform')) {
      const to = TARGET[c]
      if (!to || (c === 'REQUEST_INFO' && status === 'NEEDS_INFO')) continue
      assert.ok(ISSUE_TRANSITIONS[status].includes(to), `${c} on ${status}`)
    }
  }
})

// ─── parseDecisionForm ───────────────────────────────────────────────────────

function form(fields: Record<string, string | string[]>): FormData {
  const f = new FormData()
  for (const [k, v] of Object.entries(fields)) for (const one of [v].flat()) f.append(k, one)
  return f
}

test('required notes: Not a bug and Separate refuse a blank reason with the fixed sentence', () => {
  assert.deepEqual(parseDecisionForm(form({ action: 'NOT_A_BUG', note: '   ' })), {
    ok: false,
    message: NOTE_REQUIRED,
  })
  assert.deepEqual(parseDecisionForm(form({ action: 'SEPARATE_REPORT', bugId: 'b1', note: '' })), {
    ok: false,
    message: NOTE_REQUIRED,
  })
  assert.equal(NOTE_REQUIRED, 'Say why, in a sentence.')
  assert.deepEqual(parseDecisionForm(form({ action: 'NOT_A_BUG', note: ' Works as designed ' })), {
    ok: true,
    input: { action: 'NOT_A_BUG', note: 'Works as designed' },
  })
  const ri = parseDecisionForm(form({ action: 'REQUEST_INFO', note: '', bugIds: ['b1'] }))
  assert.equal(ri.ok, false)
})

test('an unknown action, or VERIFY (not built), is refused before any request', () => {
  for (const action of ['DELETE_EVERYTHING', 'VERIFY', '']) {
    assert.deepEqual(parseDecisionForm(form({ action })), {
      ok: false,
      message: 'That decision is not available here.',
    })
  }
})

test('bugIds are narrowed: blanks dropped, duplicates removed, none ticked is refused', () => {
  assert.deepEqual(
    parseDecisionForm(
      form({ action: 'REQUEST_INFO', note: 'Which browser?', bugIds: ['b1', '', 'b2', 'b1'] }),
    ),
    {
      ok: true,
      input: { action: 'REQUEST_INFO', note: 'Which browser?', bugIds: ['b1', 'b2'] },
    },
  )
  assert.deepEqual(parseDecisionForm(form({ action: 'REQUEST_INFO', note: 'Which browser?' })), {
    ok: false,
    message: 'Tick at least one report.',
  })
})

test('values are narrowed to the enums; optional notes are left out when blank', () => {
  assert.equal(parseDecisionForm(form({ action: 'SET_PRIORITY', priority: 'P9' })).ok, false)
  assert.equal(parseDecisionForm(form({ action: 'SET_SEVERITY', severity: 'high' })).ok, false)
  assert.deepEqual(parseDecisionForm(form({ action: 'SET_PRIORITY', priority: 'P1', note: '' })), {
    ok: true,
    input: { action: 'SET_PRIORITY', priority: 'P1' },
  })
  assert.deepEqual(
    parseDecisionForm(form({ action: 'SET_SEVERITY', severity: 'HIGH', note: 'Blocks checkout' })),
    {
      ok: true,
      input: { action: 'SET_SEVERITY', severity: 'HIGH', note: 'Blocks checkout' },
    },
  )
  assert.deepEqual(parseDecisionForm(form({ action: 'ASSIGN', assigneeId: '' })), {
    ok: true,
    input: { action: 'ASSIGN', assigneeId: null },
  })
  assert.deepEqual(
    parseDecisionForm(form({ action: 'LINK_REPORT', bugId: 'b9', markDuplicate: 'on' })),
    {
      ok: true,
      input: { action: 'LINK_REPORT', bugId: 'b9', markDuplicate: true },
    },
  )
  assert.deepEqual(parseDecisionForm(form({ action: 'LINK_REPORT', bugId: 'b9' })), {
    ok: true,
    input: { action: 'LINK_REPORT', bugId: 'b9' },
  })
  assert.equal(parseDecisionForm(form({ action: 'MERGE_ISSUE' })).ok, false)
  assert.deepEqual(
    parseDecisionForm(form({ action: 'EDIT', title: 'T', summary: ' ', rootCause: 'Cache' })),
    {
      ok: true,
      input: { action: 'EDIT', title: 'T', summary: null, rootCause: 'Cache' },
    },
  )
})

// ─── failureMessage / runDecision / outcomeUrl ───────────────────────────────

const api = (status: number, message: string, details?: unknown) =>
  new ApiError(status, { error: { code: 'X', message, details }, requestId: 'r' })

test('failureMessage: a 403/409 sentence passes through, a 422 shows its first detail, 5xx and network are generic', () => {
  const s403 = 'Only an administrator or the project manager can assign an issue.'
  assert.equal(failureMessage(api(403, s403)), s403)
  assert.equal(
    failureMessage(api(409, 'That report is already in this issue.')),
    'That report is already in this issue.',
  )
  assert.equal(
    failureMessage(
      api(422, 'Validation failed', [
        { field: 'note', message: 'Say why, in a sentence.', code: 'too_small' },
      ]),
    ),
    'Say why, in a sentence.',
  )
  assert.equal(failureMessage(api(500, 'Prisma exploded at line 12')), GENERIC_FAILURE)
  assert.equal(failureMessage(api(502, 'Bad gateway')), GENERIC_FAILURE)
  assert.equal(failureMessage(new TypeError('fetch failed')), GENERIC_FAILURE)
})

test('failureMessage cuts at 240 characters', () => {
  const long = 'x'.repeat(500)
  const out = failureMessage(api(409, long))
  assert.equal(out.length, 240)
  assert.ok(out.endsWith('…'))
  assert.equal(failureMessage(api(409, 'y'.repeat(240))), 'y'.repeat(240))
})

const target = {
  basePath: '/app/admin/triage',
  issueId: 'iss1',
  projectId: 'p1',
  panel: 'not-a-bug',
  edit: 'not-a-bug',
}

test('runDecision: a bad form never reaches the API', async () => {
  let calls = 0
  const out = await runDecision(form({ action: 'NOT_A_BUG', note: '' }), 'iss1', async () => {
    calls++
  })
  assert.equal(calls, 0)
  assert.deepEqual(out, { kind: 'failed', message: NOTE_REQUIRED })
})

test('runDecision: posts the parsed body to the decisions route; success names the action', async () => {
  const seen: unknown[] = []
  const out = await runDecision(
    form({ action: 'SET_PRIORITY', priority: 'P1', note: 'Customer escalated' }),
    'iss1',
    async (p, b) => {
      seen.push(p, b)
    },
  )
  assert.deepEqual(seen, [
    'triage/issues/iss1/decisions',
    { action: 'SET_PRIORITY', priority: 'P1', note: 'Customer escalated' },
  ])
  assert.deepEqual(out, { kind: 'saved', action: 'SET_PRIORITY' })
})

test('runDecision: API failures become sentences, never throws; the issue 404 is "gone", another 404 is a sentence', async () => {
  const fails = (e: unknown) => async () => {
    throw e
  }
  const f = form({ action: 'CONFIRM' })
  assert.deepEqual(
    await runDecision(f, 'i', fails(api(409, 'This issue is FIXED and cannot move to CONFIRMED.'))),
    {
      kind: 'failed',
      message: 'This issue is FIXED and cannot move to CONFIRMED.',
    },
  )
  assert.deepEqual(await runDecision(f, 'i', fails(api(500, 'boom'))), {
    kind: 'failed',
    message: GENERIC_FAILURE,
  })
  assert.deepEqual(await runDecision(f, 'i', fails(new Error('ECONNREFUSED'))), {
    kind: 'failed',
    message: GENERIC_FAILURE,
  })
  assert.deepEqual(await runDecision(f, 'i', fails(api(404, 'Triage issue not found'))), {
    kind: 'gone',
  })
  assert.deepEqual(await runDecision(f, 'i', fails(api(404, 'Match not found'))), {
    kind: 'failed',
    message: 'Match not found',
  })
})

test('outcomeUrl: success is the clean issue URL with a notice (no edit, no error); failure keeps panel and modal', () => {
  assert.equal(
    outcomeUrl(target, { kind: 'saved', action: 'NOT_A_BUG' }),
    '/app/admin/triage/iss1?notice=NOT_A_BUG',
  )
  const failed = new URL(
    outcomeUrl(target, { kind: 'failed', message: 'Say why, in a sentence.' }),
    'http://x',
  )
  assert.equal(failed.pathname, '/app/admin/triage/iss1')
  assert.equal(failed.searchParams.get('panel'), 'not-a-bug')
  assert.equal(failed.searchParams.get('edit'), 'not-a-bug')
  assert.equal(failed.searchParams.get('error'), 'Say why, in a sentence.')
  assert.equal(
    outcomeUrl({ ...target, edit: '' }, { kind: 'failed', message: 'm' }).includes('edit='),
    false,
  )
  assert.equal(outcomeUrl(target, { kind: 'gone' }), '/app/admin/triage?projectId=p1&notice=gone')
})

test('the portal comes from the session role', () => {
  assert.equal(basePathFor('ADMIN'), '/app/admin/triage')
  assert.equal(basePathFor('SUB_ADMIN'), '/app/admin/triage')
  assert.equal(basePathFor('CUSTOMER'), '/app/customer/triage')
  assert.equal(basePathFor('TESTER'), null)
})

test('runAnalysis posts to the issue, and keeps the API sentence when refused', async () => {
  const paths: string[] = []
  const ok = await runAnalysis('iss1', async (path) => {
    paths.push(path)
  })
  assert.deepEqual(paths, ['triage/issues/iss1/analyse'])
  assert.deepEqual(ok, { kind: 'saved', action: 'ANALYSE' })
  const refused = await runAnalysis('iss1', async () => {
    throw api(403, 'You cannot start an analysis.')
  })
  assert.deepEqual(refused, { kind: 'failed', message: 'You cannot start an analysis.' })
})
