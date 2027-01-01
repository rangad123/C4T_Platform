import { notFound } from 'next/navigation'
import { DetailShell } from '@/components/admin/DetailShell'
import { Notice, type NoticeCopy } from '@/components/admin/Notice'
import { Panel } from '@/components/admin/Panel'
import { DescriptionList } from '@/components/admin/DescriptionList'
import { StatusBadge, RoleBadge } from '@/components/admin/StatusBadge'
import { Table, type TableColumn } from '@/components/ds/admin/Table'
import { Badge } from '@/components/ds/core/Badge'
import { Field } from '@/components/ds/forms/Field'
import { Select } from '@/components/ds/forms/Select'
import { Button } from '@/components/ds/core/Button'
import { SubmitButton } from '@/components/ds/core/SubmitButton'
import { EmptyState } from '@/components/ds/admin/EmptyState'
import { CountryLabel } from '@/components/admin/CountryFlag'
import { hasPermission, requirePermission } from '@/lib/auth/session'
import { AiStudioAccessPanel } from '@/components/admin/AiStudioAccessPanel'
import { serverFetch, serverFetchOrNull } from '@/lib/api/server'
import { ApiError } from '@/lib/api/types'
import { assignProjectAction, unassignProjectAction } from '@/lib/admin/manager-actions'
import { formatDate, personName, titleCase } from '@/lib/admin/format'

/**
 * `/app/admin/managers/[id]` — manager profile and the projects they oversee.
 *
 * The manager's own row comes from the users endpoint (the /v1/managers
 * list is for browsing; per-record lookups should re-use the richer user
 * record). The projects they manage come from the dedicated managers
 * endpoint, which is the only place this join lives.
 *
 * Assigning a project uses a single assign-form below the project list
 * (instead of a row-per-row select) because the API takes a managerId +
 * projectId pair and that is what the action forwards. A row-per-row
 * select would have to know the manager id in each row, which is just a
 * constant hidden input.
 */

interface ManagerRecord {
  id: string
  email: string
  firstName: string | null
  lastName: string | null
  role: string
  status: string
  phone: string | null
  countryCode: string | null
  timezone: string | null
  emailVerifiedAt: string | null
  lastLoginAt: string | null
  createdAt: string
  permissions: readonly { permission: { code: string; label: string; group: string } }[]
}

interface ManagerProject {
  project: {
    id: string
    reference: string
    title: string
    status: string
    priority: string
    organisation: { id: string; name: string } | null
    _count: { bugs: number; assignments: number }
  }
}

interface ProjectOption {
  id: string
  reference: string
  title: string
  status: string
}

const NOTICES: Record<string, NoticeCopy> = {
  'assign-saved': { tone: 'success', message: 'The project has been assigned to this manager.' },
  'unassign-saved': { tone: 'success', message: 'The project has been unassigned.' },
  'assign-duplicate': {
    tone: 'warning',
    message: 'This manager already has that project.',
  },
  'assign-forbidden': { tone: 'error', message: 'That assignment is not yours to change.' },
  'assign-missing': { tone: 'error', message: 'That manager or project no longer exists.' },
  'assign-failed': { tone: 'error', message: 'The assignment could not be saved. Try again.' },
}

export default async function ManagerDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{
    notice?: string
    edit?: string
    aiPreset?: string
    aiStudioNotice?: string
    aiStudioReason?: string
  }>
}) {
  const viewer = await requirePermission('manager.read')
  const { id } = await params
  const { notice, edit, aiPreset, aiStudioNotice, aiStudioReason } = await searchParams

  /**
   * Fetch the manager up front. 404 here means the URL is wrong — the
   * notFound() response is the correct one (it renders not-found.tsx, not
   * the error boundary).
   */
  let manager: ManagerRecord
  try {
    manager = await serverFetch<ManagerRecord>(`users/${id}`)
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) notFound()
    throw err
  }

  /**
   * The two additional reads are best-effort: a missing project list still
   * renders a useful page. Failures are surfaced inline rather than via an
   * overlay so the reader keeps the manager record.
   *
   * `assignable-projects` is its own endpoint rather than a second call to
   * `GET /projects` filtered client-side: that endpoint scopes results to
   * whatever the CALLER (not this manager) is allowed to browse, which for a
   * Sub-Admin restricted to their own assigned projects made this picker
   * wrongly show "no more projects to assign" for a manager who had every
   * project on the platform still available.
   */
  const [projectsResult, candidatesResult] = await Promise.all([
    serverFetchOrNull<ManagerProject[]>(`managers/${id}/projects`),
    serverFetchOrNull<ProjectOption[]>(`managers/${id}/assignable-projects`),
  ])

  const projects = projectsResult ?? []
  const projectsFailed = projectsResult === null
  const candidates = candidatesResult ?? []
  // The API refuses assign and unassign without manager.write.
  const canAssign = hasPermission(viewer, 'manager.write')

  const columns: readonly TableColumn<ManagerProject>[] = [
    {
      key: 'reference',
      header: 'Project',
      render: (row) => row.project.title,
      renderSecondary: (row) => row.project.reference,
    },
    {
      key: 'org',
      header: 'Organisation',
      render: (row) => row.project.organisation?.name ?? '—',
    },
    {
      key: 'status',
      header: 'Status',
      render: (row) => <StatusBadge status={row.project.status} />,
    },
    {
      key: 'priority',
      header: 'Priority',
      render: (row) => titleCase(row.project.priority),
    },
    {
      key: 'bugs',
      header: 'Bugs',
      align: 'right',
      render: (row) => row.project._count.bugs,
    },
    ...(canAssign
      ? [
          {
            key: 'unassign',
            header: '',
            align: 'right' as const,
            render: (row: ManagerProject) => (
              <form action={unassignProjectAction}>
                <input type="hidden" name="managerId" value={id} />
                <input type="hidden" name="projectId" value={row.project.id} />
                <SubmitButton variant="ghost" iconLeft="x" size="sm" pendingLabel="Unassigning…">
                  Unassign
                </SubmitButton>
              </form>
            ),
          },
        ]
      : []),
  ]

  const candidatesFailed = candidatesResult === null
  // Every project the API returned (it sends the newest 100). Only the first 50
  // were offered, and the hint sent the reader to the Projects page, which
  // cannot assign a manager.
  const candidateOptions = candidates.map((p) => ({
    value: p.id,
    label: `${p.reference} — ${p.title}`,
  }))

  return (
    <DetailShell
      crumbs={[
        { label: 'Managers', href: '/app/admin/managers' },
        { label: personName(manager) || manager.email },
      ]}
      eyebrow="Accounts"
      title={personName(manager) || manager.email}
      subtitle={manager.email}
      badges={
        <>
          <RoleBadge role={manager.role} />
          <StatusBadge status={manager.status} />
        </>
      }
    >
      <Notice code={notice} notices={NOTICES} />
      <Panel title="Personal details" description="What the platform knows about this manager.">
        <DescriptionList
          items={[
            { label: 'Name', value: personName(manager) || '—' },
            { label: 'Email', value: manager.email },
            { label: 'Phone', value: manager.phone ?? '—' },
            {
              label: 'Country',
              value: manager.countryCode ? <CountryLabel countryCode={manager.countryCode} /> : '—',
            },
            { label: 'Timezone', value: manager.timezone ?? '—' },
          ]}
        />
      </Panel>

      <AiStudioAccessPanel
        viewer={viewer}
        user={manager}
        pagePath={`/app/admin/managers/${manager.id}`}
        edit={edit}
        preset={aiPreset}
        notice={aiStudioNotice}
        reason={aiStudioReason}
      />

      {/*
        Deactivating a manager happens on their user record, and this is the
        route to it.

        A manager IS a user with a SUB_ADMIN role — this page already reads
        the user endpoint for everything above — so the status control, the
        reason field, the archive action and the last-admin guard all live
        there and are not worth a second copy here. Without this link the
        capability existed but nothing on the Managers section led to it,
        which read as managers being impossible to deactivate at all.
      */}
      <Panel
        title="Account details"
        description="Role, access and sign-in activity."
        actions={
          <Button href={`/app/admin/users/${manager.id}`} variant="secondary" size="sm">
            Manage account
          </Button>
        }
      >
        <DescriptionList
          items={[
            { label: 'Role', value: <RoleBadge role={manager.role} /> },
            { label: 'Status', value: <StatusBadge status={manager.status} /> },
            {
              label: 'Email verified',
              value: manager.emailVerifiedAt ? formatDate(manager.emailVerifiedAt) : 'Not verified',
            },
            {
              label: 'Last signed in',
              value: manager.lastLoginAt ? formatDate(manager.lastLoginAt) : 'Never',
            },
            { label: 'Account created', value: formatDate(manager.createdAt) },
            {
              label: 'Permissions',
              wide: true,
              value:
                manager.role === 'SUB_ADMIN' ? (
                  manager.permissions.length > 0 ? (
                    <span style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-2)' }}>
                      {manager.permissions.map((p) => (
                        <Badge key={p.permission.code} tone="neutral">
                          {p.permission.label}
                        </Badge>
                      ))}
                    </span>
                  ) : (
                    'No permissions granted yet.'
                  )
                ) : (
                  'Administrators implicitly hold every permission.'
                ),
            },
          ]}
        />
      </Panel>

      <Panel
        title="Projects overseen"
        description={
          projectsFailed
            ? 'The project list could not be loaded. The assignments still exist in the database — try refresh.'
            : `${projects.length} ${projects.length === 1 ? 'project' : 'projects'}.${canAssign ? ' Unassigning removes the manager from the project without affecting the project itself.' : ''}`
        }
      >
        {projectsFailed ? (
          <EmptyState
            icon="alert-triangle"
            title="Projects could not be loaded"
            description="Refresh in a moment."
          />
        ) : projects.length === 0 ? (
          <EmptyState
            icon="briefcase"
            title="No projects yet"
            description={
              canAssign
                ? 'Assign a project below to start this manager overseeing it.'
                : 'This manager is not overseeing any project.'
            }
          />
        ) : (
          <Table<ManagerProject>
            ariaLabel="Projects overseen"
            columns={columns}
            rows={projects}
            rowKey={(row) => row.project.id}
          />
        )}
      </Panel>

      {canAssign ? (
        <Panel
          title="Assign a project"
          description="Pick a project to add this manager to it. The list is filtered to projects they are not already on."
        >
          {candidatesFailed ? (
            <EmptyState
              icon="alert-triangle"
              title="Project list unavailable"
              description="The project search is unreachable. Try again in a moment."
            />
          ) : candidates.length === 0 ? (
            <EmptyState
              icon="briefcase"
              title="No more projects to assign"
              description="This manager is already overseeing every project on the platform. Create a new project to assign it."
              action={
                <Button href="/app/admin/projects/new" variant="secondary" iconLeft="plus">
                  New project
                </Button>
              }
            />
          ) : (
            <form action={assignProjectAction} style={formStyle}>
              <Field
                label="Project"
                htmlFor="projectId"
                hint={
                  candidates.length >= 100
                    ? 'The 100 newest projects this manager is not on.'
                    : `${candidates.length} ${candidates.length === 1 ? 'project' : 'projects'} this manager is not on.`
                }
              >
                <Select
                  id="projectId"
                  name="projectId"
                  defaultValue=""
                  placeholder="Pick a project"
                  options={candidateOptions}
                />
              </Field>
              <input type="hidden" name="managerId" value={id} />
              <div>
                <SubmitButton variant="primary" iconLeft="check" pendingLabel="Assigning…">
                  Assign
                </SubmitButton>
              </div>
            </form>
          )}
        </Panel>
      ) : null}
    </DetailShell>
  )
}

const formStyle = {
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 'var(--space-5)',
  maxWidth: 540,
}
