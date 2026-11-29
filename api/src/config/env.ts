import 'dotenv/config'
import { z } from 'zod'

/**
 * Fail fast on bad configuration. A missing secret should crash at boot, not
 * produce a 500 three days later on EC2.
 */
const bool = z.enum(['true', 'false']).transform((v) => v === 'true')

/**
 * An optional URL that tolerates the common dashboard footgun of a variable
 * left present-but-blank rather than actually removed — Render, Vercel and
 * friends all make it easy to add a key with an empty value. Without this,
 * `z.string().url().optional()` still rejects `""` (only a truly absent key
 * passes), which crashes the whole app at boot instead of the field's own
 * "just treat it as not configured" behaviour.
 */
const optionalUrl = () =>
  z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional())

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  // 'silent' is a real Pino level and is what the test suite uses.
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  API_PUBLIC_URL: z.string().url(),
  WEB_PUBLIC_URL: z.string().url(),
  /**
   * Where HRMS is reached from a browser, used to build password-reset links.
   * Production is its own hostname (https://hrms.crowd4test.com); locally the
   * same tree is served under a path, so the default carries the /hrms prefix
   * and both forms append /reset-password identically.
   */
  HRMS_PUBLIC_URL: z.string().url().default('http://localhost:3000/hrms'),
  CORS_ORIGINS: z
    .string()
    .default('')
    .transform((v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),

  /**
   * Pooled connection for runtime queries. On Neon, the `-pooler` endpoint.
   * Must include `?sslmode=require`.
   */
  DATABASE_URL: z
    .string()
    .min(1)
    .refine(
      (url) => !url.includes('neon.tech') || url.includes('sslmode='),
      'Neon connections require sslmode — append ?sslmode=require to DATABASE_URL',
    ),
  /**
   * Direct, unpooled connection. Used by Prisma Migrate only; the running app
   * never opens it. Read by Prisma straight from the environment rather than
   * through this config, but validated here so a missing value fails at boot
   * rather than during a deploy migration.
   */
  DIRECT_DATABASE_URL: z.string().min(1, 'DIRECT_DATABASE_URL is required (see .env.example)'),

  // RS256 key pair. Base64-encoded PEM is recommended; raw PEM with escaped
  // newlines also works. Generate with: npm run keys:generate
  JWT_PRIVATE_KEY: z.string().min(1, 'JWT_PRIVATE_KEY is required (run: npm run keys:generate)'),
  /// Optional — derived from the private key when omitted. Validated to match.
  JWT_PUBLIC_KEY: z.string().optional(),

  JWT_ACCESS_TTL: z.string().default('15m'),
  /// Hard ceiling on a session, regardless of activity.
  SESSION_ABSOLUTE_TTL: z.string().default('30d'),
  /// Sliding window — a session idle for longer than this lapses.
  SESSION_IDLE_TTL: z.string().default('7d'),

  COOKIE_DOMAIN: z.string().optional(),
  // Every env var is a string, never a real boolean — plain z.boolean() only
  // ever matches Zod's own default, and rejects the literal "true"/"false"
  // any .env file or dashboard actually sets it to. `bool` (used by
  // SMTP_SECURE below) parses the string first, then transforms.
  COOKIE_SECURE: bool.default('false'),
  /**
   * Cookie cross-site attribute. The default `lax` is right for `SameSite`
   * top-level navigation flows (clicking a link, opening a new tab). When the
   * API and web are on different domains, the browser silently drops cookies
   * marked `lax` across that boundary, so the API must set `none` to keep
   * sessions working in the cross-site deploy.
   *
   * Two flavours are supported:
   *  - `lax`  (default) — same-origin deploy, Vercel is the rewrite proxy.
   *  - `none` — cross-origin deploy, Vercel calls the API directly.
   *
   * Cookie `Secure` is required by browsers when `SameSite=None`, so the auth
   * controller forces `secure: true` whenever `COOKIE_SAME_SITE=none`. The
   * validation below refuses a `none` cookie without Secure.
   */
  COOKIE_SAME_SITE: z.enum(['lax', 'none']).default('lax'),
  /**
   * Path the refresh cookie is scoped to. Narrow by default so it is never sent
   * on ordinary API calls.
   *
   * MUST be changed when the Next.js app proxies this API through a rewrite:
   * the browser sees the response as coming from /api/v1/auth/..., so a cookie
   * scoped to /v1/auth is never sent back and refresh silently 401s forever.
   * In that setup, set REFRESH_COOKIE_PATH=/api/v1/auth.
   */
  REFRESH_COOKIE_PATH: z.string().startsWith('/').default('/v1/auth'),

  /**
   * Same purpose as REFRESH_COOKIE_PATH, for HRMS's own separate refresh
   * cookie (hrms_refresh) — see the note there. Default matches this API's
   * own direct route; set to /api/v1/hrms/auth once nginx proxies
   * hrms.crowd4test.com through /api/v1/ the same way it does for the
   * platform's own domain.
   */
  HRMS_REFRESH_COOKIE_PATH: z.string().startsWith('/').default('/v1/hrms/auth'),

  /**
   * Google OAuth. All three must be set together or Google sign-in stays off —
   * `/v1/auth/google` returns 503 rather than redirecting to a broken consent
   * screen. Credentials come from a Web application OAuth client in the Google
   * Cloud console.
   */
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  /**
   * Must match a redirect URI registered on the OAuth client EXACTLY, including
   * scheme, host, port and path. Google compares the string, not the resolved
   * address.
   *
   * Point it at THIS API, not the web app: `GET /v1/auth/google/callback` is
   * handled here, and there is no rewrite forwarding it from the web origin
   * (see the comment in web/next.config.ts). The callback itself redirects
   * the browser on to `WEB_PUBLIC_URL` once sign-in succeeds. Locally:
   *   http://localhost:4000/v1/auth/google/callback
   */
  GOOGLE_REDIRECT_URI: optionalUrl(),

  /**
   * Optional site-wide salt for legacy MySQL password digests (§2.8), for the
   * CodeIgniter pattern md5($pepper . $password). Leave unset unless the
   * legacy PHP source shows one. See lib/legacy-password.ts.
   */
  LEGACY_PASSWORD_PEPPER: z.string().optional(),

  /**
   * AES-256-GCM key for tester bank/payout details (`PaymentAccount.secure
   * Details`) — base64, must decode to exactly 32 bytes. Generate with:
   *   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   * Never stored in the database alongside the encrypted values. See
   * lib/payment-encryption.ts.
   */
  PAYMENT_ENCRYPTION_KEY: z
    .string()
    .min(1, 'PAYMENT_ENCRYPTION_KEY is required (see .env.example for how to generate one)')
    .refine((v) => {
      try {
        return Buffer.from(v, 'base64').length === 32
      } catch {
        return false
      }
    }, 'PAYMENT_ENCRYPTION_KEY must be base64 and decode to exactly 32 bytes'),

  /**
   * AES-256-GCM key for HrEmployee.secureFinancialDetails (PAN, bank account
   * number, account holder name). Same format and generation command as
   * PAYMENT_ENCRYPTION_KEY, deliberately a DIFFERENT key — HRMS is a fully
   * separate identity domain from the testing platform, so its encrypted
   * data must not be recoverable with the platform's key. See
   * lib/hrms/hr-encryption.ts.
   */
  HRMS_ENCRYPTION_KEY: z
    .string()
    .min(1, 'HRMS_ENCRYPTION_KEY is required (see .env.example for how to generate one)')
    .refine((v) => {
      try {
        return Buffer.from(v, 'base64').length === 32
      } catch {
        return false
      }
    }, 'HRMS_ENCRYPTION_KEY must be base64 and decode to exactly 32 bytes'),

  /**
   * HS256 secret for HRMS access/session tokens — NOT the platform's RS256
   * keypair. The platform uses RS256 so the Next.js frontend can hold only
   * the public key (see lib/keys.ts); HRMS tokens are never verified in
   * Next.js at all (proxy.ts does a cookie-presence check only, exactly like
   * the platform's own), so there is no "frontend could forge a token" risk
   * to design around, and a single shared secret is proportionate for an
   * internal-only tool. Generate with:
   *   node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"
   */
  HRMS_JWT_SECRET: z
    .string()
    .min(32, 'HRMS_JWT_SECRET is required and should be a long random string (see .env.example)'),

  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  LOCAL_STORAGE_DIR: z.string().default('./.uploads'),
  AWS_REGION: z.string().default('ap-south-1'),
  S3_BUCKET: z.string().optional(),
  /**
   * Optional custom endpoint for S3-compatible stores (Cloudflare R2, Backblaze
   * B2, MinIO, etc.). When set, the AWS SDK uses this URL instead of
   * `s3.<region>.amazonaws.com`. Leave it unset for real AWS S3.
   */
  S3_BUCKET_ENDPOINT: optionalUrl(),
  AWS_ACCESS_KEY_ID: z.string().optional(),
  AWS_SECRET_ACCESS_KEY: z.string().optional(),
  UPLOAD_MAX_BYTES: z.coerce.number().int().positive().default(52_428_800),
  UPLOAD_URL_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  /**
   * Public CDN/host for the one file class anyone on the internet may read
   * without a session — blog featured images (`FileScope.BLOG_FEATURED_IMAGE`).
   * Every other scope stays behind a short-lived signed URL; this is the sole
   * exception, because a blog post is read by anonymous visitors and
   * unfurl/crawler bots that never hold one. See `createPublicUrl` in
   * `lib/storage.ts`.
   */
  PUBLIC_ASSETS_BASE_URL: optionalUrl(),

  /**
   * How mail leaves the process.
   *
   * - `console` — logged, never sent. The development default.
   * - `ses`     — Amazon SES through the AWS SDK, authenticated by IAM: the
   *               same credential chain S3 already uses, so on EC2 it is the
   *               instance role and there is no mail secret to hold at all.
   *
   * There is deliberately no SMTP option. SES's SMTP endpoint would need a
   * separate long-lived username and password in this file, on top of the IAM
   * identity the machine already has — a second credential to store, leak and
   * rotate, buying nothing.
   */
  MAIL_DRIVER: z.enum(['console', 'ses']).default('console'),
  MAIL_FROM: z.string().default('Crowd4Test <no-reply@crowd4test.com>'),
  /**
   * SES is not necessarily in the same region as the bucket — it is verified
   * per region, and an account is taken out of the sandbox per region too.
   * Falls back to `AWS_REGION` when they do match.
   */
  SES_REGION: z.string().optional(),
  /**
   * An SES configuration set, if one exists. This is what routes bounce and
   * complaint events somewhere you can see them; without it, a hard bounce is
   * invisible here and only shows up as a falling reputation score.
   */
  SES_CONFIGURATION_SET: z.string().optional(),

  /**
   * Shared secret AI Studio (aistudio.crowd4test.com) presents as a bearer
   * token on the read-only `/v1/ai-studio/*` routes: organisations, their
   * projects and a people search. Unset, those routes answer 404. At least 32
   * characters; a shorter value is treated as unset. Generate with:
   *   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
   */
  AI_STUDIO_SERVICE_TOKEN: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  /** AI Studio's address from this server (e.g. http://127.0.0.1:4100) for AI bug triage on people's own AI keys. Unset: AI triage is off. */
  AI_STUDIO_INTERNAL_ORIGIN: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().url().optional(),
  ),

  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(900_000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(20),

  SEED_ADMIN_EMAIL: z.string().email().default('admin@crowd4test.com'),
  SEED_ADMIN_PASSWORD: z.string().min(8).default('ChangeMe!2026'),
})

const parsed = schema.safeParse(process.env)

if (!parsed.success) {
  console.error('Invalid environment configuration:')
  for (const issue of parsed.error.issues) {
    console.error(`  ${issue.path.join('.')}: ${issue.message}`)
  }
  process.exit(1)
}

export const env = parsed.data

export const isProduction = env.NODE_ENV === 'production'
export const isTest = env.NODE_ENV === 'test'

/**
 * Whether Google sign-in is configured. Checked at the route rather than at
 * boot: a deployment without Google credentials is a valid deployment, it just
 * offers password sign-in only.
 */
export const googleOAuthEnabled = Boolean(
  env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REDIRECT_URI,
)
if (env.AI_STUDIO_SERVICE_TOKEN && env.AI_STUDIO_SERVICE_TOKEN.length < 32) {
  // A warning, not a throw: one integration must not take the API down.
  console.warn(
    '[config] AI_STUDIO_SERVICE_TOKEN is shorter than 32 characters and is ignored, so the /v1/ai-studio routes answer 404. Generate a longer one.',
  )
}

// Guard rails that only matter in production.
if (isProduction) {
  if (env.STORAGE_DRIVER === 's3' && !env.S3_BUCKET) {
    throw new Error('S3_BUCKET is required when STORAGE_DRIVER=s3')
  }
  /**
   * A production server that sends Google a localhost callback is sending
   * every user who clicks "Continue with Google" back to their OWN machine.
   * Nothing errors: Google redirects, the browser fails to connect, and the
   * sign-in simply never completes — which is exactly how this shipped and
   * sat unnoticed, because the failure happens in the user's browser and
   * leaves no trace in the server's logs.
   *
   * A warning rather than a throw, for the same reason as the asset URL
   * below: Google sign-in is one way in, and password sign-in still works.
   * Taking the whole API down over it would be the worse failure.
   */
  if (env.GOOGLE_REDIRECT_URI && /localhost|127\.0\.0\.1/.test(env.GOOGLE_REDIRECT_URI)) {
    console.warn(
      `[config] GOOGLE_REDIRECT_URI points at ${env.GOOGLE_REDIRECT_URI} on a production server. Google will send users there after sign-in, so it will never complete. Set it to this deployment's own callback URL and register that URL in the Google console.`,
    )
  }
  /**
   * A WARNING, NOT A THROW — and that distinction cost a production outage.
   *
   * This was a boot guard. `PUBLIC_ASSETS_BASE_URL` is used by exactly one
   * thing: building a public URL for a blog post's featured image. When the
   * variable was missing on the deploy box, the whole API refused to start,
   * so sign-in, projects, bugs, payouts and every other endpoint went down
   * over a CDN address for marketing-site pictures.
   *
   * A missing value for one feature must degrade that feature, not the
   * service. `createPublicUrl` raises a clear error at the point of use, so
   * the failure lands on the request that actually needs it.
   *
   * The S3_BUCKET check above stays a throw: without it, EVERY upload and
   * download in the platform is broken, which is not one feature.
   */
  if (env.STORAGE_DRIVER === 's3' && !env.PUBLIC_ASSETS_BASE_URL) {
    console.warn(
      '[config] PUBLIC_ASSETS_BASE_URL is not set. Blog featured images will have no public URL; everything else works. Set it to the CDN (or bucket) origin serving public assets.',
    )
  }
  if (env.STORAGE_DRIVER === 'local') {
    throw new Error('STORAGE_DRIVER=local is not supported in production; use s3')
  }
  if (!env.COOKIE_SECURE) {
    throw new Error('COOKIE_SECURE must be true in production')
  }
  if (env.COOKIE_SAME_SITE === 'none' && !env.COOKIE_SECURE) {
    // Browsers reject `SameSite=None` without `Secure`, so this is a hard
    // error rather than a silent runtime failure. Caught at boot.
    throw new Error('COOKIE_SAME_SITE=none requires COOKIE_SECURE=true')
  }
  /**
   * A warning, on the same reasoning as the two above: mail is one feature,
   * and refusing to boot over it would take sign-in down with it.
   *
   * It is worth saying loudly, though. On the console driver everything
   * *works* — accounts are created, invitations are recorded, notifications
   * appear in the app — and the only symptom is that nobody outside the app
   * ever hears about any of it. That is a failure with no error attached to
   * it, which is the kind that survives longest in production.
   */
  if (env.MAIL_DRIVER === 'console') {
    console.warn(
      '[config] MAIL_DRIVER=console on a production server. No email is sent — verification, password resets and every notification are only written to the log. Set MAIL_DRIVER=ses.',
    )
  }
}
