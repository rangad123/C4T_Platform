import 'server-only'
import { serverFetch, serverFetchOrNull, serverFetchPage } from '@/lib/api/server'
import { ApiError, type PageMeta } from '@/lib/api/types'
import type {
  IssueListRow,
  TriageActivityView,
  TriageAiKeys,
  TriageStateView,
} from '@/lib/triage/types'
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
  state: Loaded<TriageStateView>
  activity: Loaded<TriageActivityView>
  backlog: Loaded<{ items: IssueListRow[]; meta: PageMeta }>
}

/** The tab's reads, in parallel: where each report stands, and one page of issues. */
export async function loadWorkspace(
  q: WorkspaceQuery & { projectId: string },
): Promise<WorkspaceData> {
  const [state, activity, backlog] = await Promise.all([
    loadTriageState(q.projectId),
    guard(() =>
      serverFetch<TriageActivityView>('triage/activity', { query: { projectId: q.projectId } }),
    ),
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
  ])
  return { state, activity, backlog }
}

/** Where each report of the project stands, and what triage has done. */
export function loadTriageState(projectId: string): Promise<Loaded<TriageStateView>> {
  return guard(() => serverFetch<TriageStateView>('triage/state', { query: { projectId } }))
}

/** The keys the reader may run triage on. Null when they cannot be read. */
export function loadAiKeys(projectId: string): Promise<TriageAiKeys | null> {
  return serverFetchOrNull<TriageAiKeys>('triage/ai-keys', { query: { projectId } })
}
