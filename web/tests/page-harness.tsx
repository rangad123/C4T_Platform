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

function answer(path: string): unknown {
  const key = pathOf(path)
  if (!replies.has(key)) throw new Error(`API down: ${key}`)
  return replies.get(key)
}

export const api = {
  reply(path: string, value: unknown) {
    replies.set(pathOf(path), value)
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

function stub(specifier: string, exports: Record<string, unknown>) {
  const filename = req.resolve(specifier)
  req.cache[filename] = {
    id: filename,
    filename,
    loaded: true,
    exports,
  } as unknown as (typeof req.cache)[string]
}

stub('@/lib/api/server', {
  serverFetch: async (path: string) => answer(path),
  serverFetchOrNull: async (path: string) => {
    try {
      return answer(path)
    } catch {
      return null
    }
  },
  serverFetchPage: async (path: string) => {
    const data = answer(path) as unknown[]
    return { data, meta: undefined }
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
  hasPermission: () => true,
})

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
