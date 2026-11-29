/**
 * Shared page knowledge (Knowledge & Caching Phase 1): the freshness policy of a stored page row (platform/knowledge-store.ts) and the
 * small pure helpers its identity needs. Pure: no clock of its own, no database.
 *
 * Freshness per knowledge type (code constants, no settings):
 *  - page structure (fp/ufp): checked on every visit by ProbeReuse.decide (probe-reuse.ts); a changed page is probed again;
 *  - probe results: same fingerprints, younger than PROBE_TTL_DAYS, fewer than MAX_REUSES reuses in a row, spot checks pass (probe-reuse.ts);
 *  - a page row: written by the current detector, no stale reason (a refresh asked, a page that no longer opens), and confirmed by a
 *    visit within NOT_SEEN_DAYS (freshnessOf below). A stale row is still a crawl seed unless it no longer opens, but its probes are tried
 *    again (knowledge-store.ts hands it over with reuses = MAX_REUSES);
 *  - AI understanding, OpenAPI, requirements, schema: their own fingerprints, in their own stores (unchanged).
 */

/** A page row nobody confirmed for this long is stale: its probes are tried again. */
export const NOT_SEEN_DAYS = 30;
/** The page extraction a row was written by (PageModel.discovery). A row from another one is stale. */
export const DETECTOR = 2;

/** HTTP statuses that say this access context may not open the page (an access boundary, not a missing page). */
export const REFUSED_STATUSES: ReadonlySet<number> = new Set([401, 403]);

/** Why a page that answered `status` is not reusable, or undefined when it opened. */
export function closedReason(status: number): string | undefined {
    if (status < 400) return undefined;
    return REFUSED_STATUSES.has(status) ? `refused for this sign-in (HTTP ${status})` : `no longer opens (HTTP ${status})`;
}

/** Why a stored page row is stale, as one word. */
export type StaleKind = "refresh" | "notSeen" | "detector" | "gone" | "refused";
export const STALE_KINDS: readonly StaleKind[] = ["refresh", "notSeen", "detector", "gone", "refused"];

export function freshnessOf(
    r: { detector: number; staleReason?: string | undefined; validatedAt: string; status: number },
    now: Date,
): { fresh: true } | { fresh: false; kind: StaleKind; reason: string } {
    if (r.detector !== DETECTOR) return { fresh: false, kind: "detector", reason: `read by another version of the page reader (${r.detector})` };
    const closed = closedReason(r.status);
    if (closed) return { fresh: false, kind: REFUSED_STATUSES.has(r.status) ? "refused" : "gone", reason: closed };
    if (r.staleReason) return { fresh: false, kind: "refresh", reason: r.staleReason };
    const age = now.getTime() - Date.parse(r.validatedAt);
    if (!Number.isFinite(age) || age > NOT_SEEN_DAYS * 86_400_000) return { fresh: false, kind: "notSeen", reason: `not seen for more than ${NOT_SEEN_DAYS} days` };
    return { fresh: true };
}

const LOCALE = /^[a-z]{2}(-[A-Za-z]{2})?$/;

/** The locale a path's first segment names ("/de/shop" → "de", "/en-GB/" → "en-GB"), else "". */
export function localeOf(path: string): string {
    const first = String(path ?? "").split(/[?#]/)[0]!.split("/").filter(Boolean)[0] ?? "";
    return LOCALE.test(first) ? first : "";
}
