export interface BugBack {
  /** Where the breadcrumb goes back to. */
  href: string
  /** True when that is the portal's all-bugs list rather than the bug's project. */
  toList: boolean
  /** The accepted `?from=`, to carry across the bug page's own tabs. */
  from: string | undefined
}

/**
 * Where a bug page's breadcrumb leads back to.
 *
 * A bug opened from a list carries that list's address in `?from=`, filters and
 * page included, so going back lands on the same view. Only two lists are
 * accepted: the bug's own project page in this portal, and this portal's
 * all-bugs list. Anything else (no `from`, a hand-edited address, another site)
 * falls back to the project's Bugs tab, the list the bug belongs to.
 */
export function bugBack(from: unknown, projectHref: string, listHref?: string): BugBack {
  // The fixed path prefix is what keeps this on-site: only the query string varies.
  // Not a string (absent, or `?from=a&from=b`, which arrives as an array) means none.
  const under = (path: string): boolean =>
    typeof from === 'string' && (from === path || from.startsWith(`${path}?`))
  if (typeof from === 'string' && under(projectHref)) return { href: from, toList: false, from }
  if (typeof from === 'string' && listHref && under(listHref)) {
    return { href: from, toList: true, from }
  }
  return { href: `${projectHref}?section=bugs`, toList: false, from: undefined }
}

/**
 * A `from` posted back by a bug page's form, kept only when it names a list in
 * this portal: a project page or the all-bugs list. A Server Action does not
 * know the bug's project, so this is the portal-level half of the check; the
 * value only ever lands in the bug page's own query string, where `bugBack`
 * checks it against the bug's project again.
 */
export function listFrom(
  from: unknown,
  portal: 'admin' | 'customer' | 'tester',
): string | undefined {
  if (typeof from !== 'string') return undefined
  return new RegExp(`^/app/${portal}/(projects/[a-z0-9]+|bugs)(\\?\\S*)?$`).test(from)
    ? from
    : undefined
}

/** `href` with the list it was opened from carried along, when there is one. */
export function bugHref(href: string, from: string | undefined): string {
  if (!from) return href
  return `${href}${href.includes('?') ? '&' : '?'}from=${encodeURIComponent(from)}`
}
