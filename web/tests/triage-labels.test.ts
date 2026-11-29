/**
 * Run with `npx tsx --test tests/triage-*.test.ts tests/triage-*.test.tsx`.
 * Labels, tones, the effective value with its "suggested" marker, and points.
 */
import './css-modules-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import {
  PRIORITY_LABELS,
  SEVERITY_LABELS,
  STATUS_LABELS,
  effectiveValue,
  statusLabel,
} from '@/lib/triage/labels'
import { formatPoints, firstAndMore } from '@/lib/triage/format'
import {
  TriagePriorityBadge,
  TriageSeverityBadge,
  TriageStatusBadge,
} from '@/components/triage/TriageBadges'
import { AiMark } from '@/components/triage/AiMark'
import { BUG_SEVERITIES, TRIAGE_ISSUE_STATUSES, TRIAGE_PRIORITIES } from '@/lib/triage/types'

const TONES = new Set(['neutral', 'brand', 'accent', 'success', 'warning', 'error', 'info'])

test('every status, priority and severity has a label and a known tone', () => {
  for (const [values, map] of [
    [TRIAGE_ISSUE_STATUSES, STATUS_LABELS],
    [TRIAGE_PRIORITIES, PRIORITY_LABELS],
    [BUG_SEVERITIES, SEVERITY_LABELS],
  ] as const) {
    for (const v of values) {
      const entry = (map as Record<string, { label: string; tone: string }>)[v]
      assert.ok(entry, `${v} has a label`)
      assert.ok(entry.label.length > 0 && entry.label !== v, `${v} reads in words`)
      assert.ok(TONES.has(entry.tone), `${v} tone`)
    }
  }
  assert.equal(STATUS_LABELS.NEEDS_INFO.label, 'Needs information')
  assert.equal(STATUS_LABELS.NOT_A_BUG.label, 'Not a bug')
  // An enum the web does not know yet renders plainly.
  assert.deepEqual(statusLabel('SOMETHING_NEW'), { label: 'SOMETHING_NEW', tone: 'neutral' })
})

test('effective value: the person wins; the engine value is "suggested" exactly when the person has not decided', () => {
  assert.deepEqual(effectiveValue('P1', 'P3'), { value: 'P1', suggested: false })
  assert.deepEqual(effectiveValue(null, 'P3'), { value: 'P3', suggested: true })
  assert.deepEqual(effectiveValue(undefined, 'LOW'), { value: 'LOW', suggested: true })
})

test('points use the true minus sign', () => {
  assert.equal(formatPoints(-10), '−10')
  assert.equal(formatPoints(40), '+40')
  assert.equal(formatPoints(0), '0')
  assert.ok(!formatPoints(-5).includes('-'))
})

test('areas: the first two, then "+n"; a dash when empty', () => {
  assert.equal(firstAndMore([]), '—')
  assert.equal(firstAndMore(['Payments']), 'Payments')
  assert.equal(firstAndMore(['Payments', 'UPI', 'Cart', 'Login']), 'Payments, UPI +2')
})

test('badges render the label, and the "suggested" marker only when asked', () => {
  const decided = renderToStaticMarkup(createElement(TriagePriorityBadge, { priority: 'P1' }))
  const suggested = renderToStaticMarkup(
    createElement(TriagePriorityBadge, { priority: 'P1', suggested: true }),
  )
  assert.match(decided, /P1 high/)
  assert.doesNotMatch(decided, /suggested/)
  assert.match(suggested, /P1 high.*suggested/)
  assert.match(
    renderToStaticMarkup(
      createElement(TriageSeverityBadge, { severity: 'CRITICAL', suggested: true }),
    ),
    /Critical.*suggested/,
  )
  assert.match(
    renderToStaticMarkup(createElement(TriageStatusBadge, { status: 'IN_PROGRESS' })),
    /In progress/,
  )
})

test('AiMark says AI and its state; accepted names the person; the model sits in the title', () => {
  const proposed = renderToStaticMarkup(
    createElement(AiMark, {
      state: 'PROPOSED',
      model: 'fake/model',
      promptVersion: 'triage-analyse/2',
    }),
  )
  assert.match(proposed, /AI suggestion/)
  assert.match(proposed, /not yet confirmed/)
  assert.match(proposed, /title="Model: fake\/model · Prompt: triage-analyse\/2"/)
  assert.match(
    renderToStaticMarkup(createElement(AiMark, { state: 'ACCEPTED', actorName: 'Priya' })),
    /accepted by Priya/,
  )
  assert.match(renderToStaticMarkup(createElement(AiMark, { state: 'REJECTED' })), /rejected/)
})
