/** BT5 lifecycle: the job model, the bug-workflow hooks and decision propagation. */
import { setTriageHooks } from '../triage.service.js'
import { scheduleRun } from './runs.js'
import { onIssueStatusChanged } from './propagate.js'

export { scheduleRun, executeRun, settleStaleRuns } from './runs.js'
export { onBugCreated, onBugStatusChanged } from './hooks.js'
export { onIssueStatusChanged } from './propagate.js'

/** Plugs the lifecycle into BT1's decision and analyse paths. */
export function registerTriageHooks(): void {
  setTriageHooks({
    onIssueStatusChanged,
    // The route shows the run as RunView: the internal input hash stays out.
    scheduleRun: async (kind, t) => {
      const { inputHash: _inputHash, ...view } = await scheduleRun(kind, t)
      return view
    },
  })
}
