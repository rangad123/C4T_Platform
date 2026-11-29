/**
 * Run with `npx tsx --test tests/triage-report.test.tsx`.
 * The Reports page "Triage" tab renders every block of GET /v1/triage/report, and offers no download.
 */
import './css-modules-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { TriageReportView } from '@/components/triage/report/TriageReportView'
import type { TriageReport } from '@/lib/triage/types'

const report: TriageReport = {
  window: { from: '2026-01-05T00:00:00.000Z', to: '2026-01-25T23:59:59.000Z' },
  intake: {
    reports: 701,
    issues: 502,
    autoAttached: 103,
    duplicateReports: 204,
    duplicateRate: 0.29,
  },
  byStatus: {
    NEW: 11,
    NEEDS_INFO: 12,
    CONFIRMED: 13,
    IN_PROGRESS: 14,
    FIXED: 15,
    RETESTING: 16,
    VERIFIED: 17,
    REOPENED: 18,
    NOT_A_BUG: 19,
    MERGED: 20,
  },
  byPriority: { P0: 21, P1: 22, P2: 23, P3: 24 },
  bySeverity: { CRITICAL: 31, HIGH: 32, MEDIUM: 33, LOW: 34 },
  flow: {
    medianHoursToConfirm: 3.5,
    medianDaysToFix: 4.5,
    medianDaysToVerify: null,
    reopenRate: 0.33,
    recurredAfterFix: 41,
  },
  decisions: {
    severityOverrides: 51,
    priorityOverrides: 52,
    notABug: 53,
    ai: [{ kind: 'ROOT_CAUSE', accepted: 54, rejected: 55, open: 56 }],
  },
  retest: { rounds: 61, verified: 62, reopened: 63, pending: 64, failedExecutions: 65 },
  repeatCatchers: [{ testCaseId: 'tc1', title: 'Pay with UPI', catches: 71 }],
  areas: [{ area: 'Checkout', issueCount: 81, reportCount: 82, reopenedCount: 83 }],
  jira: { issuesInJira: 91, doneInJira: 92, doneInJiraOpenHere: 93 },
  weekly: [{ weekStart: '2026-01-05T00:00:00.000Z', reports: 94, issues: 95, fixed: 96 }],
} as unknown as TriageReport

const html = renderToStaticMarkup(
  <TriageReportView report={report} workspaceHref="/app/admin/triage?projectId=p1" />,
)

test('every number of every block is on the page', () => {
  const numbers = [
    701,
    502,
    103,
    41,
    ...Array.from({ length: 10 }, (_, i) => 11 + i),
    21,
    22,
    23,
    24,
    31,
    32,
    33,
    34,
    51,
    52,
    53,
    54,
    55,
    56,
    61,
    62,
    63,
    64,
    65,
    71,
    81,
    82,
    83,
    91,
    92,
    93,
    94,
    95,
    96,
  ]
  for (const n of numbers) assert.match(html, new RegExp(`>${n}<`), String(n))
  assert.match(html, />204 \(29%\)</, 'duplicates and their rate in one tile')
  assert.match(html, /<summary[^>]*>Breakdown of open issues<\/summary>/)
  assert.match(html, /<summary[^>]*>Week by week<\/summary>/)
  assert.match(html, /Not reviewed/)
  assert.match(html, />33%</)
  assert.match(html, /3.5 hours/)
  assert.match(html, /4.5 days/)
  assert.match(html, /Median time to verify.*Not enough data/s)
  assert.match(html, /likely cause/)
  assert.match(html, /Pay with UPI/)
  assert.match(html, /Checkout/)
  assert.match(html, /5 Jan 2026/)
  assert.match(html, /href="\/app\/admin\/triage\?projectId=p1"/)
})

test('no download, CSV or export control', () => {
  assert.doesNotMatch(html, /download|csv|export/i)
})

test('empty repeat catchers and areas hide their tables', () => {
  const bare = renderToStaticMarkup(
    <TriageReportView report={{ ...report, repeatCatchers: [], areas: [] }} workspaceHref="/x" />,
  )
  assert.doesNotMatch(bare, /catches issues repeatedly/)
  assert.doesNotMatch(bare, /Areas with the most issues/)
})
