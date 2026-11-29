/** Run with `npx tsx --test tests/triage-evidence.test.ts`. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { evidenceLabel, type EvidenceIndex } from '@/lib/triage/evidence'

const index: EvidenceIndex = {
  bugs: new Map([['bug1', 'BUG-12']]),
  attachments: new Map([['att1', { name: 'checkout.png', bugId: 'bug1' }]]),
  comments: new Map([['com1', { bugId: 'bug1' }]]),
  issues: new Map([['iss1', 'TRI-2026-00007']]),
}

test('a bug field ref names the report, the field in words and the quote', () => {
  assert.equal(
    evidenceLabel({ type: 'bug', id: 'bug1', field: 'stepsToReproduce', quote: 'Tap pay' }, index),
    'BUG-12, steps to reproduce: “Tap pay”',
  )
})

test('an attachment ref names the file and its report', () => {
  assert.equal(
    evidenceLabel({ type: 'attachment', id: 'att1' }, index),
    'Attachment checkout.png on BUG-12',
  )
})

test('a comment ref names the report it was written on', () => {
  assert.equal(
    evidenceLabel({ type: 'comment', id: 'com1', quote: 'Still broken' }, index),
    'Comment on BUG-12: “Still broken”',
  )
})

test('a test report ref reads in words', () => {
  assert.equal(evidenceLabel({ type: 'testReport', id: 'tr1' }, index), 'A test report')
})

test('an id the page does not know falls back to the type, without crashing', () => {
  assert.equal(
    evidenceLabel({ type: 'bug', id: 'nope', field: 'actualResult' }, index),
    'A report, actual result',
  )
  assert.equal(evidenceLabel({ type: 'attachment', id: 'nope' }, index), 'An attachment')
  assert.equal(evidenceLabel({ type: 'comment', id: 'nope' }, index), 'A comment')
  assert.equal(evidenceLabel({ type: 'profile', id: 'nope' }, index), 'Report data')
  assert.equal(evidenceLabel({ type: 'issue', id: 'iss1' }, index), 'TRI-2026-00007')
  // A type this web build does not know yet.
  assert.equal(evidenceLabel({ type: 'somethingNew' as never, id: 'x' }, index), 'A record')
})
