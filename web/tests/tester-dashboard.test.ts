/**
 * Run with `npx tsx --test tests/tester-dashboard.test.ts`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dashboardAssignments } from '@/lib/projects/tester-dashboard'

const row = (status: string, n: number) => ({ status, project: { id: `p${n}` } })

test('counts every open invitation, not only the ones on the six cards', () => {
  const rows = [
    ...Array.from({ length: 6 }, (_, i) => row('DECLINED', i)),
    ...Array.from({ length: 5 }, (_, i) => row('ACCEPTED', 10 + i)),
    ...Array.from({ length: 3 }, (_, i) => row('INVITED', 20 + i)),
  ]
  const { cards, openInvitations } = dashboardAssignments(rows)
  assert.equal(openInvitations, 3)
  assert.equal(cards.length, 6)
  assert.deepEqual(
    cards.slice(0, 3).map((c) => c.status),
    ['INVITED', 'INVITED', 'INVITED'],
  )
  assert.ok(cards.every((c) => c.status !== 'DECLINED'))
})

test('shows live projects that sit behind newer declined or removed rows', () => {
  const rows = [
    ...Array.from({ length: 6 }, (_, i) => row(i % 2 ? 'REMOVED' : 'DECLINED', i)),
    row('ACCEPTED', 9),
    { status: 'INVITED', project: null },
  ]
  const { cards, openInvitations } = dashboardAssignments(rows)
  assert.deepEqual(
    cards.map((c) => c.status),
    ['ACCEPTED'],
  )
  assert.equal(openInvitations, 0)
})
