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
import {
  TriagePriorityBadge,
  TriageSeverityBadge,
  TriageStatusBadge,
} from '@/components/triage/TriageBadges'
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

test('effective value: the person wins, else the engine value', () => {
  assert.equal(effectiveValue('P1', 'P3'), 'P1')
  assert.equal(effectiveValue(null, 'P3'), 'P3')
  assert.equal(effectiveValue(undefined, 'LOW'), 'LOW')
})

test('badges render the label alone, with no "suggested" marker', () => {
  const priority = renderToStaticMarkup(createElement(TriagePriorityBadge, { priority: 'P1' }))
  assert.match(priority, /P1 high/)
  assert.match(
    renderToStaticMarkup(createElement(TriageSeverityBadge, { severity: 'CRITICAL' })),
    /Critical/,
  )
  assert.doesNotMatch(priority, /suggested/)
  assert.match(
    renderToStaticMarkup(createElement(TriageStatusBadge, { status: 'IN_PROGRESS' })),
    /In progress/,
  )
})
