import 'server-only'
import { serverFetch, serverFetchOrNull, serverFetchPage } from '@/lib/api/server'
import { ApiError, type PageMeta } from '@/lib/api/types'
import type { IssueListRow, TriageInsights } from '@/lib/triage/types'
import { apiQuery, type WorkspaceQuery } from './query'

/** A refused read is a state, never a crash: 403/404 → 'denied' ("You cannot see triage for this project."). */
export type Loaded<T> = { ok: T } | { error: 'denied' | 'unknown' }

async function guard<T>(fn: () => Promise<T>): Promise<Loaded<T>> {
  try {
    return { ok: await fn() }
  } catch (err) {
    if (err instanceof ApiError && (err.status === 403 || err.status === 404))
      return { error: 'denied' }
    return { error: 'unknown' }
  }
}

export interface WorkspaceData {
  insights: Loaded<TriageInsights>
  backlog: Loaded<{ items: IssueListRow[]; meta: PageMeta }>
  projectTitle: string | null
}

/** The workspace's reads, in parallel: insights, one backlog page, the project's title. */
export async function loadWorkspace(
  q: WorkspaceQuery & { projectId: string },
): Promise<WorkspaceData> {
  const [insights, backlog, project] = await Promise.all([
    loadInsights(q.projectId),
    guard(async () => {
      const res = await serverFetchPage<IssueListRow>('triage/issues', { query: apiQuery(q) })
      return {
        items: res.data,
        meta: res.meta ?? {
          page: 1,
          limit: res.data.length,
          total: res.data.length,
          totalPages: 1,
          hasNext: false,
          hasPrev: false,
        },
      }
    }),
    serverFetchOrNull<{ title: string }>(`projects/${q.projectId}`),
  ])
  return { insights, backlog, projectTitle: project?.title ?? null }
}

/** The Overview counts alone (the project page's Bug triage tab). */
export function loadInsights(projectId: string): Promise<Loaded<TriageInsights>> {
  return guard(() => serverFetch<TriageInsights>('triage/insights', { query: { projectId } }))
}
