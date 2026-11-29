import 'server-only'
import { serverFetch, serverFetchOrNull } from '@/lib/api/server'
import { ApiError } from '@/lib/api/types'
import { buildEvidenceIndex } from './evidence'
import { controlsFor, type Assignee, type DecisionContext, type PickerRow } from './decisions'
import type { IssueDetail, IssueListRow } from './types'
import type { IssueViewData, Portal, TriageBugRead } from '@/components/triage/detail/types'

/** Member bug reads per page; beyond this a report links to its bug page instead. */
export const MAX_BUG_READS = 20

export interface IssueSearchParams {
  edit?: string
  panel?: string
  error?: string
  notice?: string
  find?: string
}

export type IssuePageLoad =
  | { kind: 'ok'; data: IssueViewData; ctx: DecisionContext; projectTitle: string | null }
  | { kind: 'missing' }
  | { kind: 'error' }

function one(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v
}

/** Reads the URL fields the decision controls use, as plain strings (React escapes them on render). */
export function issueSearchParams(
  raw: Record<string, string | string[] | undefined>,
): IssueSearchParams {
  const find = one(raw.find)?.trim()
  return {
    edit: one(raw.edit),
    panel: one(raw.panel),
    error: one(raw.error),
    notice: one(raw.notice),
    find: find === '' ? undefined : find,
  }
}

/**
 * Everything the issue page renders: GET /v1/triage/issues/:id, the member bug reads
 * (GET /v1/bugs/:id, with that route's own access checks), the assignees when the Assign
 * control shows, and, only when a picker is open, the link/merge picker rows. A 404 from the issue read means "not yours or gone".
 */
export async function loadIssuePage(
  id: string,
  portal: Portal,
  sp: IssueSearchParams,
): Promise<IssuePageLoad> {
  let detail: IssueDetail
  try {
    detail = await serverFetch<IssueDetail>(`triage/issues/${encodeURIComponent(id)}`)
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 403))
      return { kind: 'missing' }
    return { kind: 'error' }
  }

  const { projectId } = detail.issue
  const members = new Set(detail.reports.map((r) => r.bugId))
  const toRead = [...detail.reports]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(0, MAX_BUG_READS)
    .map((r) => r.bugId)

  const platform = detail.can.platform
  const [project, bugReads, assignees, linkRows, mergeRows] = await Promise.all([
    serverFetchOrNull<{ title: string }>(`projects/${projectId}`),
    Promise.all(toRead.map((bugId) => serverFetchOrNull<TriageBugRead>(`bugs/${bugId}`))),
    // The Assign control sits inline in the aside (not in a modal), so its people load whenever it shows.
    controlsFor(detail).has('ASSIGN')
      ? serverFetchOrNull<Assignee[]>(`triage/assignees?projectId=${projectId}`)
      : null,
    platform && sp.edit === 'link'
      ? serverFetchOrNull<{ id: string; reference: string; title: string }[]>(
          `bugs?${new URLSearchParams({ projectId, limit: '20', ...(sp.find ? { search: sp.find } : {}) })}`,
        )
      : null,
    platform && sp.edit === 'merge'
      ? serverFetchOrNull<IssueListRow[]>(
          `triage/issues?${new URLSearchParams({ projectId, limit: '20', ...(sp.find ? { q: sp.find } : {}) })}`,
        )
      : null,
  ])

  const bugs = new Map<string, TriageBugRead>()
  for (const b of bugReads) if (b) bugs.set(b.id, b)

  const pick = (rows: { id: string; reference: string; title: string }[]): PickerRow[] =>
    rows.map(({ id: rowId, reference, title }) => ({ id: rowId, reference, title }))

  const basePath = `/app/${portal}/triage`
  const data: IssueViewData = {
    detail,
    bugs,
    index: buildEvidenceIndex(detail, [...bugs.values()]),
    portalBase: `/app/${portal}`,
  }
  const ctx: DecisionContext = {
    detail,
    basePath,
    edit: sp.edit,
    panel: sp.panel,
    error: sp.error,
    notice: sp.notice,
    find: sp.find,
    assignees: assignees ?? undefined,
    linkCandidates: linkRows ? pick(linkRows.filter((r) => !members.has(r.id))) : undefined,
    mergeCandidates: mergeRows
      ? pick(mergeRows.filter((r) => r.id !== detail.issue.id))
      : undefined,
  }
  return { kind: 'ok', data, ctx, projectTitle: project?.title ?? null }
}
