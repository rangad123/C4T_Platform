/**
 * Renders a whole signed-in page (an async Server Component) under node, with
 * the API and the session stubbed. Import this BEFORE the page module, and
 * load the page with a dynamic `import()` so the stubs are in place first.
 *
 * `api.reply(path, value)` answers a read; a path with no reply fails the way
 * a down API does (`serverFetch` throws, `serverFetchOrNull` returns null), so
 * a test names only what it means to succeed.
 */
import './css-modules-stub'
import './server-only-stub'
import Module from 'node:module'
import type { ReactElement } from 'react'
import { renderToReadableStream } from 'react-dom/server'
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime'

const req = Module.createRequire(__filename)

const replies = new Map<string, unknown>()
const pathOf = (path: string) => path.split('?')[0]!

function answer(path: string, query?: Record<string, unknown>): unknown {
  const key = pathOf(path)
  if (!replies.has(key)) throw new Error(`API down: ${key}`)
  const value = replies.get(key)
  // A function reply sees the whole request, so a test can refuse what the API refuses.
  if (typeof value === 'function')
    return Reflect.apply(value, undefined, [fullPath(path, query)]) as unknown
  return value
}

function fullPath(path: string, query?: Record<string, unknown>): string {
  if (!query) return path
  const url = new URL(path, 'http://api.test/')
  for (const [k, v] of Object.entries(query))
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v))
  return `${url.pathname.slice(1)}${url.search}`
}

/** A list reply with its `meta`, from `api.page`. A plain read sees only the rows. */
class PageReply {
  readonly data: unknown[]
  readonly meta: unknown
  constructor(data: unknown[], meta: unknown) {
    this.data = data
    this.meta = meta
  }
}
const rowsOf = (value: unknown) => (value instanceof PageReply ? value.data : value)

export const api = {
  reply(path: string, value: unknown) {
    replies.set(pathOf(path), value)
  },
  /** A page of `rows` out of `total`, as a paginated list endpoint answers. */
  page(path: string, rows: unknown[], total: number, page = 1, limit = rows.length || 1) {
    const totalPages = Math.max(1, Math.ceil(total / limit))
    replies.set(
      pathOf(path),
      new PageReply(rows, {
        page,
        limit,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      }),
    )
  },
  /** What a Server Action's `actionFetch` does; succeeds with nothing by default. */
  write: (path: string, options: { method?: string; body?: unknown }): unknown => {
    void path
    void options
    return undefined
  },
  reset() {
    replies.clear()
    api.write = () => undefined
  },
}

export const viewer = {
  id: 'u1',
  role: 'TESTER',
  firstName: 'Tess',
  lastName: 'Ter',
  email: 't@example.com',
  permissions: [] as string[],
}

export function stub(specifier: string, exports: Record<string, unknown>) {
  const filename = req.resolve(specifier)
  req.cache[filename] = {
    id: filename,
    filename,
    loaded: true,
    exports,
  } as unknown as (typeof req.cache)[string]
}

stub('@/lib/api/server', {
  serverFetch: async (path: string, options?: { query?: Record<string, unknown> }) =>
    rowsOf(answer(path, options?.query)),
  serverFetchOrNull: async (path: string, options?: { query?: Record<string, unknown> }) => {
    try {
      return rowsOf(answer(path, options?.query))
    } catch {
      return null
    }
  },
  serverFetchPage: async (path: string, options?: { query?: Record<string, unknown> }) => {
    const value = answer(path, options?.query)
    if (value instanceof PageReply) return { data: value.data, meta: value.meta }
    // A reply of `{ data, meta }` is a page with its own meta (a list past its first page).
    if (value && !Array.isArray(value) && typeof value === 'object' && 'data' in value) {
      return value as { data: unknown[]; meta: unknown }
    }
    return { data: value as unknown[], meta: undefined }
  },
})

stub('@/lib/api/action-fetch', {
  actionFetch: async (path: string, options: { method?: string; body?: unknown } = {}) =>
    api.write(path, options),
})

// Outside a request these throw "static generation store missing".
stub('next/cache', { revalidatePath() {}, revalidateTag() {}, updateTag() {} })

stub('@/lib/auth/session', {
  getUser: async () => viewer,
  getUserOrUnknown: async () => viewer,
  requireUser: async () => viewer,
  requireRole: async () => viewer,
  requirePermission: async () => viewer,
  // Everyone may, except a sub-admin, who holds only `viewer.permissions`.
  hasPermission: (user: typeof viewer, code: string) =>
    user.role !== 'SUB_ADMIN' || user.permissions.includes(code),
})

// HRMS: the same API stub behind its own fetch, and a signed-in HR admin.
const hrViewer = { id: 'hr1', role: 'ADMIN', firstName: 'Hana', lastName: 'Ress' }
stub('@/lib/hrms/hr-action-fetch', {
  hrActionFetch: async (path: string, options: { method?: string; body?: unknown } = {}) =>
    api.write(path, options),
})
stub('@/lib/hrms/hr-session', {
  getHrEmployee: async () => hrViewer,
  requireHrEmployee: async () => hrViewer,
  requireHrRole: async () => hrViewer,
  requireCrmAccess: async () => hrViewer,
  requireCrmCapability: async () => hrViewer,
})
stub('@/lib/hrms/revalidate', { revalidateHrms() {} })

/**
 * Runs a Server Action and returns where it redirected to. `redirect()` works
 * by throwing; its digest carries the target URL.
 */
export async function redirectOf(action: () => Promise<unknown>): Promise<string> {
  try {
    await action()
  } catch (error) {
    const digest = (error as { digest?: unknown }).digest
    if (typeof digest === 'string' && digest.startsWith('NEXT_REDIRECT')) {
      return digest.split(';')[2]!
    }
    throw error
  }
  throw new Error('the action did not redirect')
}

const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} }

export async function renderPage(page: ReactElement | Promise<ReactElement>): Promise<string> {
  const stream = await renderToReadableStream(
    <AppRouterContext.Provider value={router as never}>{await page}</AppRouterContext.Provider>,
  )
  await stream.allReady
  return new Response(stream).text()
}
