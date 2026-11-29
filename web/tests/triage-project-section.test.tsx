/**
 * Bug triage lives inside each project: the project page's "Bug triage" tab,
 * not a sidebar entry. Who sees it mirrors the API's triageScope.
 */
import './css-modules-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { ProjectTriagePanel, seesProjectTriage } from '@/components/triage/workspace/ProjectTriage'
import type { TriageInsights } from '@/lib/triage/types'

const P = 'cprojectaaaaaaaaaaaaaaaa1'
const pm = { id: 'upm', role: 'SUB_ADMIN' as const, permissions: [] }

test('the tab: a PM of the project, a sub-admin with bug.read, admins and customers see it; testers never', () => {
  assert.equal(seesProjectTriage(pm, ['upm']), true, 'PM who manages this project')
  assert.equal(seesProjectTriage(pm, ['someone-else']), false, 'sub-admin with neither')
  assert.equal(seesProjectTriage({ ...pm, permissions: ['bug.read'] }, []), true)
  assert.equal(seesProjectTriage({ id: 'a', role: 'ADMIN', permissions: [] }, []), true)
  assert.equal(seesProjectTriage({ id: 'c', role: 'CUSTOMER', permissions: [] }, []), true)
  // Even listed as a manager, a tester or plain user gets no triage.
  for (const role of ['TESTER', 'USER'] as const)
    assert.equal(seesProjectTriage({ id: 't', role, permissions: ['bug.read'] }, ['t']), false)
})

const counts: TriageInsights['counts'] = {
  open: 9,
  total: 12,
  newReports: 2,
  urgent: 3,
  duplicateReports: 5,
  needsReview: 4,
  recurredAfterFix: 0,
  fixed: 6,
  reopened: 1,
}
const insights: TriageInsights = {
  fixOrder: [],
  groups: [],
  counts,
  history: { areas: [], environments: [], recurring: [], windowDays: 90 },
}

test("the tab body shows the counts and opens this project's full triage", () => {
  for (const portal of ['admin', 'customer'] as const) {
    const html = renderToStaticMarkup(
      <ProjectTriagePanel insights={{ ok: insights }} portal={portal} projectId={P} />,
    )
    assert.match(html, /Bug triage/)
    assert.match(html, /12 issues · 17 reports · 5 duplicates grouped/)
    assert.match(html, /Needs a decision/)
    assert.match(html, />4</)
    assert.match(
      html,
      new RegExp(`href="/app/${portal}/triage\\?projectId=${P}"[^>]*>.*Open bug triage`),
    )
  }
})

test('a refused read says so instead of showing counts', () => {
  const html = renderToStaticMarkup(
    <ProjectTriagePanel insights={{ error: 'denied' }} portal="admin" projectId={P} />,
  )
  assert.match(html, /You cannot see triage for this project\./)
  assert.doesNotMatch(html, /Needs a decision/)
})

// The tab itself is checked in the browser (bt-nav shots.mjs); this pins the sidebar removal.
test('no sidebar links to triage, and the tester project page has none', () => {
  const app = path.join(__dirname, '../src/app/app')
  const read = (p: string) => fs.readFileSync(path.join(app, p), 'utf8')
  assert.doesNotMatch(read('tester/projects/[id]/page.tsx'), /triage/i)
  for (const p of ['admin/layout.tsx', 'customer/layout.tsx', 'tester/layout.tsx'])
    assert.doesNotMatch(read(p), /Bug triage|\/triage'/, p)
})
