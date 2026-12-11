/**
 * HTTP reuse for discovery GETs only (knowledge-cache Phase 2, design §6). Two things, nothing else:
 *   - where the project's OpenAPI document was last found, so an exploration tries that address first (engine/api/openapi.ts probeOpenApi);
 *     the document is still fetched and checked every run, only the guessing is saved;
 *   - the validator rules for the analysis's OpenAPI download (app-analysis.ts fetchOpenApi), a GET with no cookies and no authorization,
 *     so one answer is the same for every member of the project. A "not modified" answer reuses what was processed from the stored text.
 * Never used for signed-in reads, state-changing requests, checks that must be fresh, test traffic or page loads.
 */
import type { Repo } from "../repo.js";

/** A response's ETag and Last-Modified, as sent back in If-None-Match / If-Modified-Since; kept per source in app_sources (slot 78). */
export interface HttpValidators {
    etag: string | null;
    lastModified: string | null;
}

/** The address the project's latest exploration found its OpenAPI document at, or undefined. */
export function openApiHintOf(repo: Pick<Repo, "getLatestAppModel">, projectId: string): string | undefined {
    return repo.getLatestAppModel(projectId)?.openApi?.url || undefined;
}

/** Response headers a Vary may name without making the answer depend on who asked: the request sends these the same way every time. */
const CONSTANT_VARY = new Set(["accept", "accept-encoding"]);

/**
 * The validators of a 200 answer that may be kept, or null: none when the server said not to store it (`no-store`, `private`), when the
 * answer varies on anything but the constant request headers (`Vary: Cookie`, `Vary: *`), or when it has neither ETag nor Last-Modified.
 */
export function validatorsOf(res: Pick<Response, "status" | "headers">): HttpValidators | null {
    if (res.status !== 200) return null;
    const cc = (res.headers.get("cache-control") ?? "").toLowerCase();
    if (/(?:^|[\s,])(?:no-store|private)\b/.test(cc)) return null;
    const vary = (res.headers.get("vary") ?? "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
    if (vary.some((v) => !CONSTANT_VARY.has(v))) return null;
    const etag = res.headers.get("etag")?.trim() || null;
    const lastModified = res.headers.get("last-modified")?.trim() || null;
    return etag || lastModified ? { etag, lastModified } : null;
}

/** The request headers that ask "has it changed since?" for kept validators. */
export function conditionalHeaders(v: HttpValidators | null | undefined): Record<string, string> {
    return { ...(v?.etag ? { "if-none-match": v.etag } : {}), ...(v?.lastModified ? { "if-modified-since": v.lastModified } : {}) };
}
