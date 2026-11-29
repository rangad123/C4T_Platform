import type { CSSProperties } from 'react'

export type AvatarSize = 'sm' | 'md' | 'lg' | 'xl'

export interface AvatarProps {
  /** Person or organisation whose picture this is. */
  name: string
  /** Optional `fileId` (uploaded picture). When present, renders the picture. */
  fileId?: string | null
  /** Pixel size of the rendered square. Default `md` = 40px. */
  size?: AvatarSize
  /** Style override for the wrapper (margins, etc.). */
  style?: CSSProperties
  /**
   * Override the background tint of the initials fallback. Used by organisations
   * (always the same colour regardless of size) and by testers (deterministic
   * from email so the same person is always the same colour).
   */
  tint?: string
  /**
   * `circle` for a person, `rounded` for a thing.
   *
   * A product logo in a circle gets its corners cropped, and reads as somebody's
   * face at a glance. Projects and applications use `rounded`; people keep the
   * circle, which is why that is the default.
   */
  shape?: 'circle' | 'rounded'
  /**
   * Where the file-serving route lives. Defaults to the platform's.
   *
   * HRMS is the same app under a different hostname, where `proxy.ts` rewrites
   * every path under `/hrms` — so `/app/files/...` becomes `/hrms/app/files/...`
   * and 404s. HRMS passes `/files`, which resolves to its own route.
   */
  fileBasePath?: string
}

const SIZE_PX: Record<AvatarSize, number> = {
  sm: 28,
  md: 40,
  lg: 56,
  xl: 96,
}

/**
 * Avatar with a coloured-initials fallback.
 *
 * When `fileId` is absent the initials render over a deterministic background
 * colour, so two people with the same initials do not collide visually.
 * Initials are kept to two characters ("Alex Smith" → "AS") to fit the square
 * without overflow at every size.
 *
 * ── WHY A PLAIN `<img>` AND NOT `SiteImage`
 *
 * `SiteImage` wraps `next/image`, and the image optimizer cannot fetch a
 * private file. For a same-origin `src` it builds a mock request carrying no
 * headers, so the signed-URL mint runs without the session cookie and 403s,
 * and it does not follow the redirect that route returns. `SiteImage` exists
 * for the marketing photography — remote, public, `remotePatterns`-listed URLs
 * — which is a different problem from an authenticated per-user file. The
 * route at `/app/files/[fileId]` explains the mechanics in full.
 *
 * Dimensions are explicit and the box is a fixed square, so there is no layout
 * shift for the optimizer to have prevented.
 */
export function Avatar({
  name,
  fileId,
  size = 'md',
  style,
  tint,
  shape = 'circle',
  fileBasePath = '/app/files',
}: AvatarProps) {
  const px = SIZE_PX[size]
  const initials = pickInitials(name)
  // The per-user tint is only ever meant to separate two people who share
  // initials — it has no business showing through a real photo. Plenty of
  // "white background" uploads are actually transparent PNGs (background
  // removers, some export tools), and `object-fit: cover` leaves transparent
  // pixels transparent, so whatever sits behind them shows through. A real
  // photo gets a neutral mat instead, the same one an image sits on anywhere
  // else in the app.
  const background = fileId ? 'var(--surface-sunken)' : (tint ?? pickTint(name))

  return (
    <span
      aria-hidden={fileId ? 'false' : 'true'}
      style={{
        display: 'inline-flex',
        width: px,
        height: px,
        flex: '0 0 auto',
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: shape === 'circle' ? '50%' : 'var(--radius-control)',
        overflow: 'hidden',
        background,
        color: 'var(--ink-50)',
        fontWeight: 'var(--fw-semibold)',
        fontSize: Math.max(11, Math.round(px * 0.36)),
        lineHeight: 1,
        letterSpacing: '0.02em',
        textTransform: 'uppercase',
        userSelect: 'none',
        ...style,
      }}
    >
      {fileId ? (
        // eslint-disable-next-line @next/next/no-img-element -- see the note above
        <img
          src={`${fileBasePath}/${fileId}`}
          alt={name}
          width={px}
          height={px}
          loading="lazy"
          decoding="async"
          style={{
            display: 'block',
            width: '100%',
            height: '100%',
            // A face can be cropped to fill the circle; a logo cannot — crop a
            // wordmark and it stops being the logo. Things are contained.
            objectFit: shape === 'circle' ? 'cover' : 'contain',
          }}
        />
      ) : (
        initials
      )}
    </span>
  )
}

function pickInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return '?'
  const first = words[0]?.charAt(0) ?? ''
  const second = words.length > 1 ? (words[1]?.charAt(0) ?? '') : ''
  return (first + second).toUpperCase() || '?'
}

/*
 * Tokens only, each at least 4.5:1 against the --ink-50 initials (WCAG AA for
 * small text). The old raw hexes included three that failed (about 3.3–3.8:1),
 * which axe flagged on the sidebar's own avatar.
 */
const TINTS = [
  'var(--accent-base)',
  'var(--blue-500)',
  'var(--coral-700)',
  'var(--green-600)',
  'var(--red-500)',
  'var(--amber-600)',
  'var(--teal-700)',
  'var(--ink-700)',
]

function pickTint(seed: string): string {
  let h = 0
  for (let i = 0; i < seed.length; i++) {
    h = (h * 31 + seed.charCodeAt(i)) >>> 0
  }
  return TINTS[h % TINTS.length] ?? TINTS[0]!
}
