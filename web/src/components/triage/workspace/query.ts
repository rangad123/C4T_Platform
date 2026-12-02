import {
  BUG_SEVERITIES,
  BUG_TYPES,
  ISSUE_SORTS,
  OPEN_STATUSES,
  TRIAGE_ISSUE_STATUSES,
  TRIAGE_PRIORITIES,
  type BugSeverity,
  type BugType,
  type IssueSort,
  type TriageIssueStatus,
} from '@/lib/triage/types'

/** Pure: the workspace's URL → the backlog query. Values that do not parse are dropped. */

export type Portal = 'admin' | 'customer'

export const PAGE_SIZE = 25

export interface WorkspaceParams {
  projectId?: string
  search?: string
  status?: string
  severity?: string
  priority?: string
  category?: string
  sort?: string
  order?: string
  page?: string
  notice?: string
}

export interface WorkspaceQuery {
  projectId: string | undefined
  search: string | undefined
  /** What the status select shows: 'open' (default), 'all', a status, or a csv from a tile link. */
  status: string
  /** Sent to the API; undefined means every status. */
  apiStatus: string | undefined
  severity: BugSeverity | undefined
  /** A priority, or a csv from a tile link ("Critical or high" is P0,P1). */
  priority: string | undefined
  category: BugType | undefined
  /** What the sort select shows. */
  sort: IssueSort
  /** Sent to the API (fixOrder is replaced for closed statuses). */
  apiSort: IssueSort
  order: 'asc' | 'desc' | undefined
  page: number
  filtered: boolean
}

const oneOf = <T extends string>(list: readonly T[], v: string | undefined): T | undefined =>
  v !== undefined && (list as readonly string[]).includes(v) ? (v as T) : undefined

export function parseWorkspaceQuery(
  raw: WorkspaceParams | Record<string, string | string[] | undefined>,
): WorkspaceQuery {
  // A repeated param arrives as an array; the first one wins.
  const p = Object.fromEntries(
    Object.entries(raw).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]),
  ) as WorkspaceParams
  const projectId = p.projectId && /^c[a-z0-9]{24}$/.test(p.projectId) ? p.projectId : undefined
  const typed = p.search?.trim().slice(0, 200)
  const search = typed === '' ? undefined : typed

  let status = 'open'
  let statuses: readonly TriageIssueStatus[] | null = OPEN_STATUSES
  if (p.status === 'all') {
    status = 'all'
    statuses = null
  } else if (p.status && p.status !== 'open') {
    const parts = p.status.split(',').map((s) => s.trim())
    if (parts.length > 0 && parts.every((s) => oneOf(TRIAGE_ISSUE_STATUSES, s))) {
      status = parts.join(',')
      statuses = parts as TriageIssueStatus[]
    }
  }
  const apiStatus = statuses ? statuses.join(',') : undefined

  const sort = oneOf(ISSUE_SORTS, p.sort) ?? 'fixOrder'
  const onlyOpen = statuses?.every((s) => (OPEN_STATUSES as readonly string[]).includes(s)) === true
  const forced = sort === 'fixOrder' && !onlyOpen
  const order = p.order === 'asc' || p.order === 'desc' ? p.order : undefined
  const severity = oneOf(BUG_SEVERITIES, p.severity)
  const priorities = p.priority?.split(',').map((s) => s.trim())
  const priority = priorities?.every((s) => oneOf(TRIAGE_PRIORITIES, s))
    ? priorities.join(',')
    : undefined
  const category = oneOf(BUG_TYPES, p.category)
  const n = Number.parseInt(p.page ?? '1', 10)

  return {
    projectId,
    search,
    status,
    apiStatus,
    severity,
    priority,
    category,
    sort,
    apiSort: forced ? 'lastReportedAt' : sort,
    order,
    page: Number.isFinite(n) ? Math.max(1, n) : 1,
    filtered:
      search !== undefined ||
      severity !== undefined ||
      priority !== undefined ||
      category !== undefined ||
      status !== 'open',
  }
}

/** The API query for GET /v1/triage/issues. */
export function apiQuery(q: WorkspaceQuery & { projectId: string }) {
  return {
    projectId: q.projectId,
    q: q.search,
    status: q.apiStatus,
    severity: q.severity,
    priority: q.priority,
    category: q.category,
    sort: q.apiSort,
    order: q.order,
    page: q.page,
    limit: PAGE_SIZE,
  }
}

/** The project's Bug triage tab with these params (empty values left out). */
export function workspaceHref(
  portal: Portal,
  params: Record<string, string | number | undefined>,
): string {
  const { projectId, ...rest } = params
  if (!projectId) return `/app/${portal}/projects`
  const sp = new URLSearchParams({ section: 'triage' })
  for (const [k, v] of Object.entries(rest)) if (v !== undefined && v !== '') sp.set(k, String(v))
  return `/app/${portal}/projects/${projectId}?${sp.toString()}`
}
