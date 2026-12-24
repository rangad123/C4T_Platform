import { env } from '@/lib/env'
import { SOCIAL_PROFILES } from '@/content/nav'
import { SITE_NAME } from './metadata'
import { getRoute, type RouteDef } from './routes'

/**
 * JSON-LD builders.
 *
 * `FAQPage` and `BreadcrumbList` are the two that reliably earn rich results
 * for a site shaped like this one. `Review` / `AggregateRating` is deliberately
 * absent — marking up reviews you cannot substantiate gets sites penalised, and
 * content.md already flags every testimonial as unverified.
 */

export function organizationJsonLd() {
  return {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: SITE_NAME,
    url: env.NEXT_PUBLIC_SITE_URL,
    logo: new URL('/images/logos/logo-without-text.png', env.NEXT_PUBLIC_SITE_URL).toString(),
    description:
      'AI-powered digital quality engineering combining AI agents with a vetted global community of expert testers.',
    foundingDate: '2015',
    address: {
      '@type': 'PostalAddress',
      streetAddress: 'No. 1692/B, 3rd Floor (302), 27th Main Road, Sector 2, HSR Layout',
      addressLocality: 'Bengaluru',
      addressRegion: 'Karnataka',
      postalCode: '560102',
      addressCountry: 'IN',
    },
    contactPoint: [
      {
        '@type': 'ContactPoint',
        contactType: 'sales',
        email: 'admin@crowd4test.com',
        telephone: '+91-96323-53367',
        availableLanguage: ['English'],
      },
    ],
    // `sameAs` is how Google reconciles this entity with its social accounts.
    // Derived from SOCIAL_PROFILES in content/nav.ts — the same array the footer
    // renders — so the markup and the visible links can never disagree. The
    // four URLs were supplied by the client and are confirmed; this previously
    // held two hand-written guesses.
    // The Telegram link is a private invite, not a public profile Google can reconcile.
    sameAs: SOCIAL_PROFILES.filter((profile) => profile.icon !== 'telegram').map(
      (profile) => profile.url,
    ),
  }
}

/**
 * ⚠ DELIBERATELY ABSENT: `aggregateRating`, `Review`, and any `award` or
 * `hasCredential` entry.
 *
 * Structured data is a machine-readable assertion. Google's guidelines treat
 * markup for content that is not visible, or not substantiable, as spam — and
 * the testimonial claims on this site are exactly the ones
 * flagged unverified in `content/home.ts`. Marking them up would turn a copy
 * problem into a manual-action risk on the whole domain. Add them only once the
 * evidence exists AND the claim is visible on the page.
 */

export function websiteJsonLd() {
  return {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: SITE_NAME,
    url: env.NEXT_PUBLIC_SITE_URL,
  }
}

export function serviceJsonLd(route: RouteDef) {
  return {
    '@context': 'https://schema.org',
    '@type': 'Service',
    name: route.title,
    description: route.description,
    url: new URL(route.path, env.NEXT_PUBLIC_SITE_URL).toString(),
    provider: { '@type': 'Organization', name: SITE_NAME, url: env.NEXT_PUBLIC_SITE_URL },
    areaServed: 'Worldwide',
  }
}

export function breadcrumbJsonLd(trail: { name: string; path: string }[]) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: trail.map((crumb, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: crumb.name,
      item: new URL(crumb.path, env.NEXT_PUBLIC_SITE_URL).toString(),
    })),
  }
}

/**
 * Derives a breadcrumb trail from a path using the route registry.
 *
 * `/services/crowd-testing` → Home › Services › Crowd Testing Services. Only
 * segments that are REGISTERED routes become crumbs, so a path with an
 * unbuilt intermediate segment yields a shorter trail rather than a crumb
 * pointing at a 404 — which is what Google penalises breadcrumb markup for.
 *
 * `leafName` overrides the last crumb. Registry titles are SEO titles ("Crowd
 * Testing Services — Real Users, Real Devices"), which are too long for a
 * breadcrumb; pass the item's own name instead.
 */
export function breadcrumbFor(path: string, leafName?: string) {
  const segments = path.split('/').filter(Boolean)
  const trail: { name: string; path: string }[] = [{ name: 'Home', path: '/' }]

  let accumulated = ''
  for (const segment of segments) {
    accumulated += `/${segment}`
    const route = getRoute(accumulated)
    if (route) trail.push({ name: route.title, path: accumulated })
  }

  const last = trail.at(-1)
  if (leafName && last?.path === path) last.name = leafName

  return breadcrumbJsonLd(trail)
}

/**
 * `BlogPosting`, not the more generic `Article` — Google's preferred, more
 * specific type for a blog post. Only ever called for an effectively-
 * published post (never a draft/scheduled/preview render): marking up an
 * article with no confirmed publication is an assertion that is not true
 * yet, the same reasoning the old static blog's page-local `articleJsonLd`
 * followed.
 */
function imageList(post: {
  featuredImageUrl: string | null
  secondaryImageUrl?: string | null
  galleryImages?: { url: string }[]
}): string[] | undefined {
  const urls = [
    post.secondaryImageUrl,
    post.featuredImageUrl,
    ...(post.galleryImages ?? []).map((image) => image.url),
  ].filter((url): url is string => Boolean(url))
  const unique = [...new Set(urls)]
  return unique.length > 0 ? unique : undefined
}

export function blogPostingJsonLd(post: {
  title: string
  excerpt: string | null
  slug: string
  publishedAt: string | null
  author: string | null
  featuredImageUrl: string | null
  secondaryImageUrl?: string | null
  galleryImages?: { url: string }[]
}) {
  const url = new URL(`/company/blog/${post.slug}`, env.NEXT_PUBLIC_SITE_URL).toString()
  return {
    '@context': 'https://schema.org',
    '@type': 'BlogPosting',
    headline: post.title,
    description: post.excerpt ?? undefined,
    /**
     * Every image the post actually shows, most representative first.
     *
     * `image` accepts an array, and schema.org asks for the images a reader
     * would recognise from the article. Emitting only the featured one
     * described a picture the reader may never see first: a GALLERY post
     * leads with its gallery, and a post with a second image has had one
     * chosen deliberately for sharing.
     */
    image: imageList(post),
    url,
    mainEntityOfPage: url,
    datePublished: post.publishedAt ?? undefined,
    dateModified: post.publishedAt ?? undefined,
    author: post.author
      ? { '@type': 'Person', name: post.author }
      : { '@type': 'Organization', name: SITE_NAME },
    publisher: { '@type': 'Organization', name: SITE_NAME },
  }
}

export function faqJsonLd(faqs: { question: string; answer: string }[]) {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: faqs.map((faq) => ({
      '@type': 'Question',
      name: faq.question,
      acceptedAnswer: { '@type': 'Answer', text: faq.answer },
    })),
  }
}
