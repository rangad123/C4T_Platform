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
export function bugBack(from: string | undefined, projectHref: string, listHref?: string): BugBack {
  // The fixed path prefix is what keeps this on-site: only the query string varies.
  const under = (path: string): boolean =>
    from !== undefined && (from === path || from.startsWith(`${path}?`))
  if (from && under(projectHref)) return { href: from, toList: false, from }
  if (from && listHref && under(listHref)) return { href: from, toList: true, from }
  return { href: `${projectHref}?section=bugs`, toList: false, from: undefined }
}

/** A bug page's address that remembers the list it was opened from. */
export function bugHref(bugPath: string, from: string): string {
  return `${bugPath}?from=${encodeURIComponent(from)}`
}
