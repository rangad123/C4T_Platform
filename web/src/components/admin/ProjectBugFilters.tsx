import { ListFilters } from '@/components/admin/ListFilters'
import type { TableColumn } from '@/components/ds/admin/Table'
import { formatDateTime } from '@/lib/admin/format'
import { BUG_SEVERITIES, BUG_STATUSES } from '@/lib/domain/enums'

/**
 * A project page's Bugs tab filters.
 *
 * `bugStatus` / `bugSeverity` rather than `status` / `severity`: the same page
 * carries other lists (Bug triage reads `status` and `severity`), and a bare
 * name would be claimed by whichever list read it first. The API filters, so
 * paging counts only the matching bugs.
 */
export interface ProjectBugFilterValues {
  bugStatus?: string
  bugSeverity?: string
}

/** Only known values pass; anything else means "no filter". */
export function parseProjectBugFilters(params: ProjectBugFilterValues): ProjectBugFilterValues {
  return {
    bugStatus: (BUG_STATUSES as readonly string[]).includes(params.bugStatus ?? '')
      ? params.bugStatus
      : undefined,
    bugSeverity: (BUG_SEVERITIES as readonly string[]).includes(params.bugSeverity ?? '')
      ? params.bugSeverity
      : undefined,
  }
}

export function ProjectBugFilters({
  action,
  hidden,
  clearHref,
  values,
}: {
  /** The project page's path. */
  action: string
  /** The tab, build and scope to keep while filtering. */
  hidden: Record<string, string | undefined>
  /** The unfiltered tab. */
  clearHref: string
  values: ProjectBugFilterValues
}) {
  return (
    <ListFilters
      action={action}
      hidden={hidden}
      clearHref={clearHref}
      selects={[
        {
          name: 'bugSeverity',
          label: 'Severity',
          options: BUG_SEVERITIES,
          value: values.bugSeverity,
          allLabel: 'All severities',
        },
        {
          name: 'bugStatus',
          label: 'Status',
          options: BUG_STATUSES,
          value: values.bugStatus,
          allLabel: 'All statuses',
        },
      ]}
    />
  )
}

/** When the bug record last changed, date and time. */
export function lastEditedColumn<T extends { updatedAt: string }>(): TableColumn<T> {
  return {
    key: 'edited',
    header: 'Last edited',
    align: 'right',
    render: (row) => formatDateTime(row.updatedAt),
  }
}
