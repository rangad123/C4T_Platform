/**
 * Bug triage lives inside each project: the project page's "Bug triage" tab,
 * not a sidebar entry. Who sees it mirrors the API's triageScope.
 */
import './css-modules-stub'
import './server-only-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { seesProjectTriage } from '@/components/triage/workspace/ProjectTriage'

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
