/**
 * Run with `npx tsx --test tests/project-bug-filters.test.tsx`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseProjectBugFilters,
  projectBugApiQuery,
  projectBugsFiltered,
} from '@/components/bug-tracker/ProjectBugFilters'

test('drops values the API would refuse, so a hand-edited link shows the whole list', () => {
  const parsed = parseProjectBugFilters({
    bugStatus: 'NOPE',
    bugType: 'CRASH',
    bugFrom: '1 Dec',
    bugTo: '2026-12-01',
    bugSort: 'title',
    bugSearch: '   ',
  })
  assert.equal(parsed.bugStatus, undefined)
  assert.equal(parsed.bugType, 'CRASH')
  assert.equal(parsed.bugFrom, undefined)
  assert.equal(parsed.bugTo, '2026-12-01')
  assert.equal(parsed.bugSort, undefined)
  assert.equal(parsed.bugSearch, undefined)
})

test('asks the API for the whole of the last day, and newest first when only a sort field is set', () => {
  const query = projectBugApiQuery({ bugTo: '2026-12-01', bugSort: 'severity' })
  assert.equal(query.endDate, '2026-12-01T23:59:59.999Z')
  assert.equal(query.order, 'desc')
})

test('a sort alone does not count as filtering', () => {
  assert.equal(projectBugsFiltered({ bugSort: 'severity', bugOrder: 'asc' }), false)
  assert.equal(projectBugsFiltered({ bugSearch: 'login' }), true)
})
