import type { NextConfig } from 'next'
import { legacyRedirects } from './src/lib/seo/redirects'

const nextConfig: NextConfig = {
  reactStrictMode: true,

  experimental: {
    /**
     * The proxy buffers every request body it sees so a route can read it
     * after the proxy has, and by default it keeps only the first 10MB. The
     * upload routes accept files up to 50MB (screen recordings), so anything
     * bigger than 10MB reached `formData()` cut short and failed with a bare
     * 500 — the attachment simply never existed. Set above the 50MB file limit
     * with room for the multipart framing around it.
     */
    proxyClientMaxBodySize: '60mb',
    /**
     * A tester's sign-up form carries their resume (up to 5MB) through the
     * register Server Action, past the 1MB default. Other actions still never
     * carry files; uploads go through the Route Handlers.
     */
    serverActions: { bodySizeLimit: '6mb' },
  },

  /**
   * Where the build is written. `.next` unless told otherwise.
   *
   * The deploy script builds into `.next.new` and renames it into place, so
   * a build that dies halfway cannot damage the one currently being served.
   * `next start` runs without the variable and therefore reads `.next`, and
   * so does CI — this changes nothing for either.
   */
  distDir: process.env.NEXT_DIST_DIR ?? '.next',

  /**
   * Cache Components (Partial Prerendering) is deliberately NOT enabled.
   *
   * It is the direction Next.js is heading and will eventually be the default,
   * but turning it on makes every uncached data read inside an otherwise
   * prerenderable route a build error until it is explicitly cached or marked
   * dynamic. For a marketing site that is fully static and a dashboard that is
   * fully dynamic, it buys little today and costs a learning curve.
   *
   * Revisit when the dashboard needs a static shell with data streaming behind
   * Suspense. Enable with:  cacheComponents: true
   */
  // cacheComponents: true,

  images: {
    /**
     * Next 16 changed four next/image defaults that bite silently:
     *   - `qualities` defaults to [75] ONLY; other values are coerced
     *   - `minimumCacheTTL` went from 60s to 4 hours
     *   - 16 was removed from `imageSizes`
     *   - `images.domains` is deprecated in favour of `remotePatterns`
     */
    qualities: [75, 90],
    remotePatterns: [
      // Placeholder imagery during design. Agreement §5 makes sourcing real
      // media the Client's responsibility — remove this before launch.
      { protocol: 'https', hostname: 'images.unsplash.com' },
      { protocol: 'https', hostname: 'cdn.crowd4test.com' },
      // Blog featured images (`PUBLIC_ASSETS_BASE_URL`) — the interim direct-
      // to-bucket URL, until a CDN sits in front of it and this resolves to
      // cdn.crowd4test.com above instead. This prefix only: it is the one part
      // of the bucket that is public, and the only one a page displays.
      {
        protocol: 'https',
        hostname: 'crowd4test.s3.ap-south-1.amazonaws.com',
        pathname: '/blog_featured_image/**',
      },
    ],
  },

  /**
   * Cross-origin API access.
   *
   * The browser calls the API directly at `NEXT_PUBLIC_API_BASE/v1/*`. The
   * API allows CORS from this origin and the cookies are `SameSite=None;
   * Secure` so they survive the cross-origin boundary.
   *
   * No Next.js rewrite proxy is registered. A proxy only makes sense when
   * the API and the web are on the same domain, which is not the case in
   * the Vercel + Render deploy. The dev-local setup uses `API_BASE` of
   * `/api/v1` together with a local Express proxy to keep the same code
   * paths.
   *
   * If you ever move the API back to the same domain, change the rewrite
   * block in this file to the one in git history dated before this comment.
   */
  // No `rewrites` for /api/v1/* — intentionally absent.

  async redirects() {
    return legacyRedirects()
  },

  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'X-Frame-Options', value: 'DENY' },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=(), browsing-topics=()',
          },
        ],
      },
    ]
  },

  /**
   * Type errors fail the build. Next 16 dropped the built-in `eslint` config
   * key along with `next lint`, so linting is a separate step — `npm run check`
   * locally and the CI job.
   */
  typescript: { ignoreBuildErrors: false },

  poweredByHeader: false,
}

export default nextConfig
