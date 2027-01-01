import type { Metadata } from 'next'
import { CtaBanner, ResourceCard, Section, Tag } from '@/components/ds'
import { DeepBand } from '@/components/sections/blocks'
import { JsonLd } from '@/components/seo/JsonLd'
import { BlogSearchBox } from '@/components/ds/marketing/BlogSearchBox'
import { buildMetadata } from '@/lib/seo/metadata'
import { breadcrumbFor } from '@/lib/seo/structured-data'
import { publicFetchOrNull, publicFetchPage } from '@/lib/api/public'
import { CASE_STUDY_CATEGORY_SLUG } from '@/lib/blog/collections'
import type { BlogCategorySummary, BlogPostSummary } from '@/lib/blog/types'
import { BLOG_INDEX, CLOSING_CTA } from '@/content'

const PATH = '/company/blog'
const PAGE_SIZE = 12
/** The API's cap on `search` (`publicListPostsQuery`). */
const SEARCH_MAX = 120

export const metadata: Metadata = buildMetadata(PATH)

function pageHref(params: { category?: string; search?: string; page?: number }): string {
  const sp = new URLSearchParams()
  if (params.category) sp.set('category', params.category)
  if (params.search) sp.set('search', params.search)
  if (params.page && params.page > 1) sp.set('page', String(params.page))
  const qs = sp.toString()
  return qs ? `${PATH}?${qs}` : PATH
}

/**
 * The blog index — rewritten to read from the database instead of
 * `content/blog.ts` (see the plan: the static typed-module blog is retired
 * entirely, replaced by this admin-editable one, at the same URL).
 *
 * The hero band and closing CTA are untouched from the original static
 * page — only the content between them is now dynamic.
 */
export default async function BlogIndexPage({
  searchParams,
}: {
  searchParams: Promise<{
    category?: string | string[]
    search?: string | string[]
    page?: string | string[]
  }>
}) {
  const raw = await searchParams
  /*
    Held to the API's own limits (category 100, search 120). A longer one, a
    pasted link say, was a 422 and the whole page became the error screen; cut
    to length it just finds nothing, or what the first 120 characters find.
  */
  const params = {
    category: filterValue(raw.category, 100),
    search: filterValue(raw.search, SEARCH_MAX),
  }
  const page = Math.max(1, Number.parseInt(firstValue(raw.page) ?? '1', 10) || 1)
  const hasFilters = Boolean(params.category ?? params.search)

  /*
    Case studies have their own page and their own strips, so the browse list
    leaves them out: a post shows up in one section of the site, not two.
    A search is the exception. Someone typing a name is looking for that post
    wherever it lives, and hiding it from them would read as "not found".
  */
  const [{ data: posts, meta }, allCategories] = await Promise.all([
    publicFetchPage<BlogPostSummary>('blog/posts', {
      query: {
        category: params.category,
        search: params.search,
        collection: params.search ? undefined : 'articles',
        page,
        limit: PAGE_SIZE,
      },
      next: { tags: ['blog-posts'] },
    }),
    publicFetchOrNull<BlogCategorySummary[]>('blog/categories', {
      next: { tags: ['blog-categories'] },
    }),
  ])
  /*
    Only categories with at least one published post become a pill here. The
    filter itself was never broken — of 21 categories, 19 have zero posts, so
    picking almost any pill correctly showed "no posts" and read as the filter
    failing. A pill that always empties the grid is worse than no pill.
  */
  const categories = (allCategories ?? []).filter(
    (category) => category.postCount > 0 && category.slug !== CASE_STUDY_CATEGORY_SLUG,
  )

  // The public list is ordered featured-first — on an unfiltered first page,
  // a featured post (if any) is the opening item. Pulled out for its own
  // horizontal treatment and dropped from the grid below so it isn't shown
  // twice.
  const featured = page === 1 && !hasFilters && posts[0]?.isFeatured ? posts[0] : undefined
  const gridPosts = featured ? posts.slice(1) : posts

  return (
    <>
      <JsonLd schema={breadcrumbFor(PATH, 'Blog')} />

      <Section>
        {/*
          A heading, not the hero that used to stand here.
          
          The banner cost most of a screen to say "Blog" to someone who had
          just clicked Blog. This says the same thing in one line, at the top
          of the same container as the filters, so the page starts where its
          content does.

          `BLOG_INDEX.eyebrow` rather than a typed-in string: copy comes from
          the content module, and this is the word the nav, the breadcrumb and
          the JSON-LD already use for this page.
        */}
        <h1 className="c4t-display-md" style={{ margin: '0 0 var(--space-7)' }}>
          {BLOG_INDEX.eyebrow}
        </h1>

        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 'var(--space-5)',
            marginBottom: 'var(--space-8)',
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-2)' }}>
            <Tag active={!params.category} href={pageHref({ search: params.search })}>
              All
            </Tag>
            {categories.map((category) => (
              <Tag
                key={category.slug}
                active={params.category === category.slug}
                href={pageHref({ category: category.slug, search: params.search })}
              >
                {category.name}
              </Tag>
            ))}
          </div>
          <BlogSearchBox defaultValue={params.search} />
        </div>

        {posts.length === 0 ? (
          <p className="c4t-body-lg" style={{ margin: 0, color: 'var(--text-secondary)' }}>
            {hasFilters
              ? 'No posts match your search. Try a different term or clear the filter.'
              : BLOG_INDEX.emptyState}
          </p>
        ) : (
          <>
            {featured ? (
              <div style={{ marginBottom: 'var(--space-8)' }}>
                <ResourceCard
                  layout="horizontal"
                  type="Article"
                  category={featured.category?.name}
                  title={featured.title}
                  description={featured.excerpt ?? undefined}
                  date={featured.publishedAt ? formatDate(featured.publishedAt) : undefined}
                  readTime={`${featured.readingTimeMinutes} min read`}
                  author={featured.author ?? undefined}
                  href={`${PATH}/${featured.slug}`}
                  image={
                    featured.featuredImageUrl
                      ? { src: featured.featuredImageUrl, alt: featured.title }
                      : undefined
                  }
                />
              </div>
            ) : null}

            {gridPosts.length > 0 ? (
              <div
                /*
                  Sized by the card, not by a column count. Four fixed
                  columns made each card ~285px, which is narrower than the
                  category and date lines it has to carry -- both are mono
                  uppercase with wide tracking, so both wrapped mid-phrase and
                  the header became six lines of shouting above the title.

                  `auto-fill` also means one post does not stretch across the
                  whole row: it takes a single track and the rest stay empty.
                */
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(min(320px, 100%), 1fr))',
                  gap: 'var(--space-grid-gap)',
                }}
              >
                {gridPosts.map((post) => (
                  <ResourceCard
                    key={post.slug}
                    type="Article"
                    category={post.category?.name}
                    title={post.title}
                    description={post.excerpt ?? undefined}
                    date={post.publishedAt ? formatDate(post.publishedAt) : undefined}
                    readTime={`${post.readingTimeMinutes} min read`}
                    author={post.author ?? undefined}
                    href={`${PATH}/${post.slug}`}
                    image={
                      post.featuredImageUrl
                        ? { src: post.featuredImageUrl, alt: post.title }
                        : undefined
                    }
                  />
                ))}
              </div>
            ) : null}

            {meta && meta.totalPages > 1 ? (
              <nav
                aria-label="Pagination"
                style={{
                  display: 'flex',
                  // Every page gets a button, so a long blog must wrap on a phone.
                  flexWrap: 'wrap',
                  justifyContent: 'center',
                  gap: 'var(--space-3)',
                  marginTop: 'var(--space-9)',
                }}
              >
                {Array.from({ length: meta.totalPages }, (_, i) => i + 1).map((n) => (
                  <a
                    key={n}
                    href={pageHref({ category: params.category, search: params.search, page: n })}
                    className="c4t-page-btn"
                    aria-current={n === page ? 'page' : undefined}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      minWidth: 40,
                      height: 40,
                      borderRadius: 'var(--radius-sm)',
                      border: '1px solid var(--border-default)',
                      background: n === page ? 'var(--surface-inverse)' : 'var(--surface-canvas)',
                      color: n === page ? 'var(--text-inverse)' : 'var(--text-primary)',
                      textDecoration: 'none',
                      fontSize: 'var(--type-body-sm-size)',
                    }}
                  >
                    {n}
                  </a>
                ))}
              </nav>
            ) : null}
          </>
        )}
      </Section>

      <DeepBand>
        <CtaBanner tone="inverse" style={{ background: 'transparent' }} {...CLOSING_CTA} />
      </DeepBand>
    </>
  )
}

/** A repeated query parameter arrives as an array; the first one counts. */
function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}

/** Trimmed and cut to `max`; an empty one is no filter. */
function filterValue(value: string | string[] | undefined, max: number): string | undefined {
  const text = firstValue(value)?.trim().slice(0, max)
  return text === '' ? undefined : text
}

/** `en-GB` and India time explicitly — see the note on the same helper in `[slug]/page.tsx`. */
function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  })
}
