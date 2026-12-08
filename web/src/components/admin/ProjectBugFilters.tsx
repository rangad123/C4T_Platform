import { ListFilters } from '@/components/admin/ListFilters'
import type { TableColumn } from '@/components/ds/admin/Table'
import { formatDateTime } from '@/lib/admin/format'
import { BUG_SEVERITIES, BUG_STATUSES, BUG_TYPES, BUG_TYPE_OPTIONS } from '@/lib/domain/enums'

/**
 * A project page's Bugs tab filters.
 *
 * Every name carries a `bug` prefix: the same page carries other lists (Bug
 * triage reads `status` and `severity`, Testers reads `search`), and a bare
 * name would be claimed by whichever list read it first. The API filters, so
 * paging counts only the matching bugs.
 */
export interface ProjectBugFilterValues {
  bugSearch?: string
  bugStatus?: string
  bugSeverity?: string
  bugType?: string
  /** Logged on or after this day, `YYYY-MM-DD`. */
  bugFrom?: string
  /** Logged on or before this day, `YYYY-MM-DD`. */
  bugTo?: string
  bugSort?: string
  bugOrder?: string
}

const SORTS = [
  { value: 'createdAt', label: 'Logged' },
  { value: 'updatedAt', label: 'Last edited' },
  { value: 'severity', label: 'Severity' },
  { value: 'status', label: 'Status' },
  { value: 'reference', label: 'Bug ID' },
] as const

const DAY = /^\d{4}-\d{2}-\d{2}$/

function oneOf(list: readonly string[], value: string | undefined): string | undefined {
  return value && list.includes(value) ? value : undefined
}

/** Only known values pass; anything else means "no filter". */
export function parseProjectBugFilters(params: ProjectBugFilterValues): ProjectBugFilterValues {
  const search = params.bugSearch?.trim().slice(0, 120)
  return {
    bugSearch: search?.length ? search : undefined,
    bugStatus: oneOf(BUG_STATUSES, params.bugStatus),
    bugSeverity: oneOf(BUG_SEVERITIES, params.bugSeverity),
    bugType: oneOf(BUG_TYPES, params.bugType),
    bugFrom: params.bugFrom && DAY.test(params.bugFrom) ? params.bugFrom : undefined,
    bugTo: params.bugTo && DAY.test(params.bugTo) ? params.bugTo : undefined,
    bugSort: oneOf(
      SORTS.map((s) => s.value),
      params.bugSort,
    ),
    bugOrder: oneOf(['asc', 'desc'], params.bugOrder),
  }
}

/** The filters as `GET /bugs` query parameters. */
export function projectBugApiQuery(
  values: ProjectBugFilterValues,
): Record<string, string | undefined> {
  return {
    search: values.bugSearch,
    status: values.bugStatus,
    severity: values.bugSeverity,
    type: values.bugType,
    startDate: values.bugFrom ? `${values.bugFrom}T00:00:00.000Z` : undefined,
    // Inclusive: the whole of the last day.
    endDate: values.bugTo ? `${values.bugTo}T23:59:59.999Z` : undefined,
    sort: values.bugSort,
    order: values.bugSort ? (values.bugOrder ?? 'desc') : undefined,
  }
}

/** True when any filter (not just a sort) narrows the list. */
export function projectBugsFiltered(values: ProjectBugFilterValues): boolean {
  const { bugSearch, bugStatus, bugSeverity, bugType, bugFrom, bugTo } = values
  return [bugSearch, bugStatus, bugSeverity, bugType, bugFrom, bugTo].some(Boolean)
}

/** Copies the applied filters onto a link, so paging and breadcrumbs keep them. */
export function setProjectBugParams(sp: URLSearchParams, values: ProjectBugFilterValues): void {
  for (const [key, value] of Object.entries(values)) if (value) sp.set(key, value)
}

/** Every filter parameter set to undefined — what a Clear link removes. */
export const NO_BUG_FILTERS: ProjectBugFilterValues = {
  bugSearch: undefined,
  bugStatus: undefined,
  bugSeverity: undefined,
  bugType: undefined,
  bugFrom: undefined,
  bugTo: undefined,
  bugSort: undefined,
  bugOrder: undefined,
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
      search={{
        name: 'bugSearch',
        value: values.bugSearch,
        placeholder: 'Title, bug ID, description or reporter',
      }}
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
        {
          name: 'bugType',
          label: 'Type',
          options: BUG_TYPE_OPTIONS,
          value: values.bugType,
          allLabel: 'All types',
        },
      ]}
      texts={[
        { name: 'bugFrom', label: 'Logged from', type: 'date', value: values.bugFrom },
        { name: 'bugTo', label: 'Logged to', type: 'date', value: values.bugTo },
      ]}
      sort={{
        name: 'bugSort',
        orderName: 'bugOrder',
        options: SORTS,
        value: values.bugSort,
        order: values.bugOrder as 'asc' | 'desc' | undefined,
      }}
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
