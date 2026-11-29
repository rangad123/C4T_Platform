import 'server-only'
import { serverFetch } from '@/lib/api/server'
import { ApiError } from '@/lib/api/types'
import { LiveGetForm, LiveFormStatus } from '@/components/admin/LiveGetForm'
import { Panel } from '@/components/admin/Panel'
import { EmptyState } from '@/components/ds/admin/EmptyState'
import { Field } from '@/components/ds/forms/Field'
import { Select } from '@/components/ds/forms/Select'
import { Input } from '@/components/ds/forms/Input'
import { Button } from '@/components/ds/core/Button'
import type { TriageReport } from '@/lib/triage/types'
import { TriageReportView } from './TriageReportView'

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * The "Triage" tab of the Reports pages, for both portals: a project picker plus an optional date window, then
 * GET /v1/triage/report. The API decides access (404 → a plain sentence) and the window (422 → its sentence).
 */
export function TriageReportSection({
  portal,
  projects,
  projectId,
  from,
  to,
}: {
  portal: 'admin' | 'customer'
  projects: readonly { id: string; reference: string; title: string }[]
  projectId?: string
  from?: string
  to?: string
}) {
  const base = `/app/${portal}/reports`
  const fromDay = from && DAY_RE.test(from) ? from : undefined
  const toDay = to && DAY_RE.test(to) ? to : undefined
  return (
    <Panel
      title="Triage report"
      description="How reports became issues, how fast they were confirmed, fixed and verified, and what the AI suggested. Counts only; no names or report text. Leave the dates empty for the last 90 days."
    >
      <LiveGetForm
        action={base}
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 'var(--space-3)',
          alignItems: 'flex-end',
          marginBottom: 'var(--space-6)',
        }}
      >
        <input type="hidden" name="section" value="triage" />
        <Field label="Project" htmlFor="rpt-t-projectId">
          <Select
            id="rpt-t-projectId"
            name="projectId"
            defaultValue={projectId ?? ''}
            placeholder="Choose a project"
            options={projects.map((p) => ({ value: p.id, label: `${p.reference} — ${p.title}` }))}
          />
        </Field>
        <Field label="From" htmlFor="rpt-t-from">
          <Input id="rpt-t-from" name="from" type="date" defaultValue={fromDay ?? ''} />
        </Field>
        <Field label="To" htmlFor="rpt-t-to">
          <Input id="rpt-t-to" name="to" type="date" defaultValue={toDay ?? ''} />
        </Field>
        <LiveFormStatus />
        {projectId || fromDay || toDay ? (
          <Button href={`${base}?section=triage`} variant="ghost" size="sm" iconLeft="x">
            Reset
          </Button>
        ) : null}
      </LiveGetForm>
      {projectId ? (
        <Loaded portal={portal} projectId={projectId} from={fromDay} to={toDay} />
      ) : (
        <EmptyState
          icon="briefcase"
          title="Choose a project"
          description="Pick a project above to see its triage report."
        />
      )}
    </Panel>
  )
}

async function Loaded({
  portal,
  projectId,
  from,
  to,
}: {
  portal: 'admin' | 'customer'
  projectId: string
  from?: string
  to?: string
}) {
  let report: TriageReport
  try {
    report = await serverFetch<TriageReport>('triage/report', {
      query: {
        projectId,
        ...(from ? { from: `${from}T00:00:00.000Z` } : {}),
        ...(to ? { to: `${to}T23:59:59.999Z` } : {}),
      },
    })
  } catch (err) {
    const denied = err instanceof ApiError && (err.status === 403 || err.status === 404)
    const refused = err instanceof ApiError && err.status === 422
    return (
      <EmptyState
        icon="alert-triangle"
        title="Could not load this report"
        description={
          denied
            ? 'You cannot see triage for this project.'
            : refused
              ? err.message
              : 'The service is unreachable. Refresh in a moment.'
        }
      />
    )
  }
  return (
    <TriageReportView
      report={report}
      workspaceHref={`/app/${portal}/triage?projectId=${projectId}`}
    />
  )
}
