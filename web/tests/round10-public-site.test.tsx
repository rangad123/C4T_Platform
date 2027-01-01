/**
 * Run with `npx tsx --test tests/round10-public-site.test.tsx`.
 *
 * Round 10, public-site lane: the blog pages, the sitemap, the demo-request
 * action, the careers page and the marketing shell, with the API stubbed.
 */
process.env.TZ = 'UTC' // the server's zone in production
import { api, renderPage, stub } from './page-harness'
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '@/lib/api/types'

api.reset()

// next.config's image hosts are not loaded under node; a plain <img> will do.
stub('next/image', {
  __esModule: true,
  default: ({ src, alt }: { src: string; alt: string }) => <img src={src} alt={alt} />,
})

// ── The public API, as the blog pages read it ───────────────────────────────
type Query = Record<string, unknown>
const unanswered = (query: Query): unknown => {
  void query
  throw new ApiError(500, {})
}
let publicReplies: Record<string, typeof unanswered> = {}
const asked: { path: string; query: Query }[] = []
function publicAnswer(path: string, query: Query = {}): unknown {
  asked.push({ path, query })
  const reply = publicReplies[path] ?? unanswered
  return reply(query)
}
stub('@/lib/api/public', {
  publicFetch: async (path: string, o?: { query?: Query }) => publicAnswer(path, o?.query),
  publicFetchOrNull: async (path: string, o?: { query?: Query }) => {
    try {
      return publicAnswer(path, o?.query)
    } catch {
      return null
    }
  },
  publicFetchPage: async (path: string, o?: { query?: Query }) =>
    publicAnswer(path, o?.query) as { data: unknown[] },
  publicFetchWithExtras: async (path: string, o?: { query?: Query }) =>
    publicAnswer(path, o?.query),
})

// ── The demo-request action's surroundings ──────────────────────────────────
stub('next/headers', { headers: async () => new Headers() })
let leadCalls: Record<string, unknown>[] = []
let leadReply = (body: Record<string, unknown>): Response => {
  void body
  return Response.json({ data: { id: 'l1' } }, { status: 201 })
}
globalThis.fetch = (async (_url: URL | string, init?: Parameters<typeof fetch>[1]) => {
  const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
  leadCalls.push(body)
  return leadReply(body)
}) as typeof fetch

beforeEach(() => {
  publicReplies = {}
  asked.length = 0
  leadCalls = []
  leadReply = () => Response.json({ data: { id: 'l1' } }, { status: 201 })
})

function post(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cjld2cjxh0000qzrmn831i7rn',
    slug: 'testing-at-night',
    title: 'Testing at night',
    excerpt: null,
    isFeatured: false,
    readingTimeMinutes: 3,
    // 00:30 on 25 December in India.
    publishedAt: '2026-12-24T19:00:00.000Z',
    category: { name: 'Old news', slug: 'old-news', isActive: false },
    author: null,
    featuredImageUrl: null,
    status: 'PUBLISHED',
    content: '<p>Body</p>',
    seoTitle: null,
    seoDescription: null,
    previousSlugs: [],
    tags: [],
    layout: 'STANDARD',
    secondaryImageUrl: null,
    galleryImages: [],
    ...overrides,
  }
}

async function renderPost(p: ReturnType<typeof post>): Promise<string> {
  publicReplies['blog/posts/testing-at-night'] = () => ({ data: p, redirectTo: null })
  publicReplies['blog/posts'] = () => ({ data: [] })
  const { default: BlogPostPage } = await import('@/app/(marketing)/company/blog/[slug]/page')
  return renderPage(
    BlogPostPage({
      params: Promise.resolve({ slug: 'testing-at-night' }),
      searchParams: Promise.resolve({}),
    }),
  )
}

test('a post in a retired category does not link to that category’s 404', async () => {
  const html = await renderPost(post())
  assert.ok(html.includes('Old news'), 'the category is still named')
  assert.ok(!html.includes('/company/blog/category/old-news'), 'no link, no breadcrumb item')
})

test('a post in a live category links to it', async () => {
  const html = await renderPost(
    post({ category: { name: 'Guides', slug: 'guides', isActive: true } }),
  )
  assert.ok(html.includes('href="/company/blog/category/guides"'))
})

test('a post is dated in India time, not the server’s', async () => {
  const html = await renderPost(post())
  assert.ok(html.includes('25 December 2026'), 'went live 00:30 IST on the 25th')
  assert.ok(!html.includes('24 December 2026'))
})

async function renderIndex(searchParams: Record<string, string>): Promise<string> {
  publicReplies['blog/posts'] = (query) => {
    // What the API does with a search over its 120-character cap.
    if (typeof query.search === 'string' && query.search.length > 120)
      throw new ApiError(422, { error: { code: 'VALIDATION_ERROR', message: 'Invalid' } } as never)
    return {
      data: [post({ isFeatured: false, category: null })],
      meta: { page: 1, limit: 12, total: 40, totalPages: 4, hasNext: true, hasPrev: false },
    }
  }
  publicReplies['blog/categories'] = () => []
  const { default: BlogIndexPage } = await import('@/app/(marketing)/company/blog/page')
  return renderPage(BlogIndexPage({ searchParams: Promise.resolve(searchParams) }))
}

test('a search longer than the API allows is cut to length, not a crash', async () => {
  const html = await renderIndex({ search: 'x'.repeat(200) })
  const sent = asked.find((a) => a.path === 'blog/posts')?.query.search
  assert.equal(sent, 'x'.repeat(120))
  assert.ok(html.includes('Testing at night'))
})

test('the blog index dates posts in India time and its pages wrap on a phone', async () => {
  const html = await renderIndex({})
  assert.ok(html.includes('25 December 2026'))
  assert.match(html, /aria-label="Pagination" style="[^"]*flex-wrap:wrap/)
  assert.ok(html.includes('minmax(min(320px, 100%), 1fr)'), 'a card fits a 320px phone')
})

test('the sitemap leaves out pages with nothing on them', async () => {
  publicReplies['blog/posts'] = () => ({ data: [post()], meta: { hasNext: false } })
  publicReplies['blog/categories'] = () => ({
    data: [
      { id: 'c1', name: 'Guides', slug: 'guides', description: null, postCount: 2 },
      { id: 'c2', name: 'Empty', slug: 'empty', description: null, postCount: 0 },
    ],
  })
  const { default: sitemap } = await import('@/app/sitemap')
  const urls = (await sitemap()).map((entry) => entry.url)
  assert.ok(urls.some((u) => u.endsWith('/company/blog/category/guides')))
  assert.ok(!urls.some((u) => u.endsWith('/company/blog/category/empty')), 'an empty category')
  for (const scaffold of ['/legal/cookies', '/legal/dpa', '/legal/accessibility-statement'])
    assert.ok(!urls.some((u) => u.endsWith(scaffold)), `${scaffold} is a "design pending" page`)
  assert.ok(
    urls.some((u) => u.endsWith('/legal/privacy')),
    'a written legal page stays',
  )
})

function leadForm(fields: Record<string, string> = {}): FormData {
  const data = new FormData()
  const all = {
    firstName: 'Asha',
    lastName: 'Rao',
    email: 'asha@example.com',
    phoneDialCode: '91',
    phoneNumber: '98765 43210',
    company: 'Acme',
    heardAbout: 'Facebook',
    message: 'Our checkout, on every phone you have.',
    honeypot: '',
    ...fields,
  }
  for (const [k, v] of Object.entries(all)) data.set(k, v)
  return data
}

test('a demo request with a retired heard-about answer still reaches the API', async () => {
  leadReply = (body) =>
    body.heardAbout
      ? Response.json(
          {
            error: {
              code: 'VALIDATION_ERROR',
              message: 'Pick one of the listed answers',
              details: [{ path: 'heardAbout', message: 'Pick one of the listed answers' }],
            },
          },
          { status: 422 },
        )
      : Response.json({ data: { id: 'l1' } }, { status: 201 })
  const { submitLead } = await import('@/app/(marketing)/book-a-demo/actions')
  const state = await submitLead({ status: 'idle' }, leadForm())
  assert.deepEqual(state, { status: 'success', delivered: true })
  assert.equal(leadCalls.length, 2)
  assert.equal(leadCalls[1]?.heardAbout, undefined)
  assert.equal(leadCalls[1]?.email, 'asha@example.com')
})

test('a refused demo request hands back what was typed', async () => {
  const { submitLead } = await import('@/app/(marketing)/book-a-demo/actions')
  const state = await submitLead({ status: 'idle' }, leadForm({ lastName: '' }))
  assert.equal(state.status, 'error')
  assert.equal(state.errors?.lastName, 'Enter your last name')
  assert.equal(state.values?.message, 'Our checkout, on every phone you have.')
  assert.equal(state.values?.phoneNumber, '98765 43210')
  assert.equal(leadCalls.length, 0)
})

test('careers sends a would-be tester to tester sign-up, not the demo form', async () => {
  const { default: CareersPage } = await import('@/app/(marketing)/company/careers/page')
  const html = await renderPage(CareersPage())
  const link = html.match(/<a[^>]*href="([^"]*)"[^>]*>(?:(?!<\/a>).)*Become a tester/)
  assert.equal(link?.[1], '/register?role=tester')
})

test('the skip link comes before the navigation', async () => {
  const { MarketingShell } = await import('@/components/sections/MarketingShell')
  const html = await renderPage(<MarketingShell>page</MarketingShell>)
  const firstLink = html.match(/<a [^>]*>/)?.[0] ?? ''
  assert.ok(firstLink.includes('href="#main"'), `first link was ${firstLink}`)
})

test('the footer offers no newsletter sign-up while there is nowhere to send one', async () => {
  const { MarketingShell } = await import('@/components/sections/MarketingShell')
  const html = await renderPage(<MarketingShell>page</MarketingShell>)
  const footer = html.match(/<footer[\s\S]*<\/footer>/)?.[0] ?? ''
  assert.ok(footer.includes('mailto:'), 'the footer itself still renders')
  assert.ok(!footer.includes('<form'), 'the newsletter form is back')
})
