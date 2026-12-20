/**
 * Shared project knowledge (Knowledge & Caching Phase 1, DESIGN.md §2–§5): one row per page and access context that later explorations of
 * the project reuse, whoever starts them and whichever agent runs. It accumulates: a crawl upserts the pages it visited and leaves every
 * other row as it was, so a smaller run (another agent, fewer pages) forgets nothing. It holds only what a later crawl reuses (the
 * KnownPage shape of probe-reuse.ts plus identity and freshness); the application model stays the picture of each run and site memory
 * the AI's understanding.
 *
 * The rules:
 *  - rows have no person column: every reader filters by project id only, so every member of the project gets the same rows;
 *  - identity: project, origin, access context (`visitor`, `main:<12 hex>` of the main sign-in's username, `main:saved`), page key (the
 *    normalised masked URL), with route (urlPattern), locale, environment and detector version beside it;
 *  - freshness (engine/memory/knowledge.ts): a visit with the same fingerprints confirms a row, a different one replaces it and marks it
 *    changed, a page that answers 4xx/5xx is marked with why (401/403: refused for this access context, an access boundary kept as a fact,
 *    with no page content); a page not in the crawl is untouched. A stale row reaches the engine with reuses = MAX_REUSES, so its probes
 *    are tried again, and the wire shape (KnownPages, KnownApis) is unchanged;
 *  - never stored: credentials, cookies and storage state (no such column), `aria`/`text`/screenshots/timings, typed values, `rolePages`
 *    and the access-check crawls. What is stored is masked with the run's secrets and the shared patterns (redact-text.ts);
 *  - a row and its endpoints are served only to a crawl of the same access context: a visitor or another account never gets them.
 * Writing never throws (a failure is a warning for the job's events); reading a damaged row skips it.
 */
import { createHash } from "node:crypto";
import { normalizeUrl, urlPattern } from "../../engine/discovery/crawler.js";
import { pageKey as callsKeyOf } from "../../engine/discovery/network.js";
import { closedReason, DETECTOR, freshnessOf, localeOf } from "../../engine/memory/knowledge.js";
import { pageFingerprint, understandingFingerprint } from "../../engine/memory/distill.js";
import { MAX_REUSES, probesOf, type KnownApis, type KnownPage, type KnownPages, type PageProbes } from "../../engine/memory/probe-reuse.js";
import type { ApiEndpointModel, AppModel, PageModel } from "../../engine/understanding/app-model.js";
import { maskText, maskValue } from "../secrets/redact-text.js";
import { noStale, type KnowledgeStaleData, type StaleKind } from "./reuse-metrics.js";
import type { Sql } from "../db/sql.js";

/** Slot 77: page_knowledge and knowledge_claims (DESIGN.md §9). */
export const KNOWLEDGE_MIGRATION = `
CREATE TABLE page_knowledge (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    origin TEXT NOT NULL,
    access TEXT NOT NULL,                 -- visitor | main:<12 hex> | main:saved
    page_key TEXT NOT NULL,               -- normalizeUrl of the masked page URL
    route TEXT NOT NULL,                  -- urlPattern: path template, query names, hash route
    locale TEXT NOT NULL DEFAULT '',
    env TEXT NOT NULL DEFAULT 'chromium-desktop',
    detector INTEGER NOT NULL,
    page_type TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    depth INTEGER NOT NULL,
    status INTEGER NOT NULL,
    fp TEXT NOT NULL,
    ufp TEXT NOT NULL,
    structure_json TEXT NOT NULL,         -- headings, forms (no values), components, links: structure only
    probes_json TEXT,                     -- PageProbes; null when never probed or the row was too big
    apis_json TEXT NOT NULL DEFAULT '[]', -- endpoints the page caused, masked
    via_from TEXT,
    via_label TEXT,
    probed_at TEXT,
    reuses INTEGER NOT NULL DEFAULT 0,
    first_seen_at TEXT NOT NULL,
    validated_at TEXT NOT NULL,
    changed_at TEXT,
    stale_reason TEXT,
    job_id TEXT,
    size_bytes INTEGER NOT NULL,
    PRIMARY KEY (project_id, origin, access, page_key)
);
CREATE INDEX idx_page_knowledge_validated ON page_knowledge(project_id, validated_at);
CREATE TABLE knowledge_claims (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    claim_key TEXT NOT NULL,              -- discover:web:<origin>:<access>
    job_id TEXT NOT NULL REFERENCES generation_jobs(id) ON DELETE CASCADE,
    claimed_at TEXT NOT NULL,
    PRIMARY KEY (project_id, claim_key)
);
`;

/** A row is at most this big; a bigger one is kept without its probe results. */
export const MAX_ROW_BYTES = 32 * 1024;
/** Rows per project; the least recently confirmed go first. */
export const MAX_ROWS_PER_PROJECT = 2000;
const MAX_KNOWN_PAGES = 400;
const ENV = "chromium-desktop";

export type AccessContext = "visitor" | `main:${string}`;

/**
 * Who a crawl was signed in as: `visitor` without a sign-in; `main:<12 hex>` from the project and the main sign-in's username (the same
 * account whichever way it signed in); `main:saved` for a sign-in without a username (a saved session). Never the username itself.
 */
export function accessContextOf(projectId: string, a: { signedIn: boolean; username?: string; savedSession?: boolean }): AccessContext {
    if (!a.signedIn) return "visitor";
    const user = a.username?.trim();
    if (user) return `main:${createHash("sha256").update(`${projectId}\n${user}`).digest("hex").slice(0, 12)}`;
    return "main:saved";
}

export interface PageStructure {
    title: string;
    headings: string[];
    forms: unknown[];
    components: Array<{ role: string; name: string; locatorHint: string }>;
    links: string[];
}

export interface PageKnowledge {
    origin: string;
    access: AccessContext;
    pageKey: string;
    route: string;
    locale: string;
    env: string;
    detector: number;
    pageType: string;
    title: string;
    depth: number;
    status: number;
    fp: string;
    ufp: string;
    structure: PageStructure;
    probes?: PageProbes;
    apis: ApiEndpointModel[];
    via?: { from: string; label: string };
    probedAt?: string;
    reuses: number;
    firstSeenAt: string;
    validatedAt: string;
    changedAt?: string;
    staleReason?: string;
    jobId?: string;
}

/** One page of the project as every member sees it: its rows of every access context merged (PHASE_3_DESIGN §3.1). No content. */
export interface KnowledgePage {
    pageKey: string;
    path: string;
    title: string;
    route: string;
    /** Fresh only when every row of the page is. */
    state: "fresh" | "stale";
    /** The first stale row's reason; a refusal never names the account. */
    reason?: string;
    staleKind?: StaleKind;
    updatedAt: string;
    changedAt?: string;
    signedIn: boolean;
    visitor: boolean;
}

/** Counts per page (not per access context) for the project route. */
export interface KnowledgeCounts {
    pages: number;
    routes: number;
    /** Pages with a fresh row holding probe results a later crawl reuses. */
    reusable: number;
    fresh: number;
    stale: number;
    staleBy: Record<StaleKind, number>;
    signedIn: number;
    visitor: number;
    updatedAt: string | null;
    /** The job that last confirmed a row. */
    updatedByJob: string | null;
}

interface Row {
    origin: string;
    access: string;
    page_key: string;
    route: string;
    locale: string;
    env: string;
    detector: number;
    page_type: string;
    title: string;
    depth: number;
    status: number;
    fp: string;
    ufp: string;
    structure_json: string;
    probes_json: string | null;
    apis_json: string;
    via_from: string | null;
    via_label: string | null;
    probed_at: string | null;
    reuses: number;
    first_seen_at: string;
    validated_at: string;
    changed_at: string | null;
    stale_reason: string | null;
    job_id: string | null;
}

const COLUMNS =
    "origin, access, page_key, route, locale, env, detector, page_type, title, depth, status, fp, ufp, structure_json, probes_json, apis_json, via_from, via_label, probed_at, reuses, first_seen_at, validated_at, changed_at, stale_reason, job_id";

const emptyProbes = (): PageProbes => ({ revealed: [], revealedLinks: [], interactions: [], dialogs: [], menus: [], tables: [], conditional: [], validation: [] });
const emptyStructure = (): PageStructure => ({ title: "", headings: [], forms: [], components: [], links: [] });

function parse<T>(json: string | null, fallback: T): T {
    if (!json) return fallback;
    try {
        return JSON.parse(json) as T;
    } catch {
        return fallback;
    }
}

/** The page's path as the crawl shows it (pathname + query + hash route), from a page key. */
function pathOf(pageKey: string): string {
    try {
        const u = new URL(pageKey);
        return u.pathname + u.search + u.hash;
    } catch {
        return pageKey;
    }
}

/** Structure only: no field values, no probe results (those are in probes_json), no page text. */
function structureOf(p: PageModel): PageStructure {
    return {
        title: p.title ?? "",
        headings: (p.headings ?? []).slice(0, 12),
        forms: (p.forms ?? []).map((f) => ({
            ...(f.id ? { id: f.id } : {}),
            ...(f.action ? { action: f.action } : {}),
            ...(f.method ? { method: f.method } : {}),
            purpose: f.purpose,
            ...(f.submitLabel ? { submitLabel: f.submitLabel } : {}),
            fields: f.fields.map(({ validation: _v, ...field }) => field),
        })),
        components: (p.components ?? []).slice(0, 60).map((c) => ({ role: c.role, name: c.name, locatorHint: c.locatorHint })),
        links: [...new Set((p.links ?? []).map((l) => l.href))].slice(0, 60),
    };
}

const toKnowledge = (r: Row): PageKnowledge => ({
    origin: r.origin,
    access: r.access as AccessContext,
    pageKey: r.page_key,
    route: r.route,
    locale: r.locale,
    env: r.env,
    detector: Number(r.detector),
    pageType: r.page_type,
    title: r.title,
    depth: Number(r.depth),
    status: Number(r.status),
    fp: r.fp,
    ufp: r.ufp,
    structure: parse(r.structure_json, emptyStructure()),
    ...(r.probes_json ? { probes: parse<PageProbes>(r.probes_json, emptyProbes()) } : {}),
    apis: parse<ApiEndpointModel[]>(r.apis_json, []),
    ...(r.via_from !== null ? { via: { from: r.via_from, label: r.via_label ?? "" } } : {}),
    ...(r.probed_at ? { probedAt: r.probed_at } : {}),
    reuses: Number(r.reuses),
    firstSeenAt: r.first_seen_at,
    validatedAt: r.validated_at,
    ...(r.changed_at ? { changedAt: r.changed_at } : {}),
    ...(r.stale_reason ? { staleReason: r.stale_reason } : {}),
    ...(r.job_id ? { jobId: r.job_id } : {}),
});

export class KnowledgeStore {
    constructor(
        private readonly sql: Sql,
        private readonly now: () => Date = () => new Date(),
    ) {}

    /**
     * Upserts the crawl's `model.pages` (never `rolePages`) under `access`; rows of pages not in the crawl stay as they were. Masks with
     * `secrets` and the shared patterns. Idempotent for the same model (saveModel runs more than once per job). Never throws.
     */
    async recordCrawl(projectId: string, model: AppModel, o: { jobId: string; access: AccessContext; secrets: string[] }): Promise<{ added: number; validated: number; changed: number; gone: number; warning?: string }> {
        const out = { added: 0, validated: 0, changed: 0, gone: 0 };
        try {
            const pages = model.pages ?? [];
            if (!pages.length || !model.origin) return out;
            const at = this.now().toISOString();
            const secrets = o.secrets;
            const prepared = pages.map((p) => this.prepare(model, p, secrets)).filter((x): x is NonNullable<typeof x> => x !== null);
            await this.sql.tx(async (t) => {
                for (const x of prepared) {
                    const had = await t.get<{ fp: string; ufp: string; status: number; first_seen_at: string; changed_at: string | null; stale_reason: string | null; probes_json: string | null; probed_at: string | null; reuses: number }>(
                        "SELECT fp, ufp, status, first_seen_at, changed_at, stale_reason, probes_json, probed_at, reuses FROM page_knowledge WHERE project_id = ? AND origin = ? AND access = ? AND page_key = ?",
                        projectId,
                        model.origin,
                        o.access,
                        x.pageKey,
                    );
                    const same = had !== undefined && had.fp === x.fp && had.ufp === x.ufp && Number(had.status) === x.status;
                    if (x.closed) out.gone++;
                    else if (!had) out.added++;
                    else if (same) out.validated++;
                    else out.changed++;
                    // A visit that really probed the page clears a stale reason (a refresh asked for exactly that); one that took the earlier
                    // results, or did not probe it at all (a captcha page), keeps it, so the next crawl still probes it.
                    const probedNow = !x.reused && x.probes !== null;
                    const staleReason = x.closed ?? (same && !probedNow ? (had?.stale_reason ?? null) : null);
                    // Probe results: this crawl's when it has any, else the row's own (an unchanged page whose probes did not run).
                    const keepOld = same && x.probes === null && had?.probes_json;
                    const probesJson = keepOld ? had!.probes_json : x.probes === null ? null : JSON.stringify(x.probes);
                    const probedAt = keepOld ? had!.probed_at : x.probedAt;
                    const reuses = keepOld ? Number(had!.reuses) : x.reuses;
                    const structureJson = JSON.stringify(x.structure);
                    const apisJson = JSON.stringify(x.apis);
                    let size = Buffer.byteLength(structureJson) + Buffer.byteLength(apisJson) + (probesJson ? Buffer.byteLength(probesJson) : 0);
                    let probesStored = probesJson;
                    if (size > MAX_ROW_BYTES && probesStored) {
                        size -= Buffer.byteLength(probesStored);
                        probesStored = null;
                    }
                    if (size > MAX_ROW_BYTES) continue;
                    await t.run(
                        `INSERT INTO page_knowledge (project_id, ${COLUMNS}, size_bytes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                         ON CONFLICT (project_id, origin, access, page_key) DO UPDATE SET route = excluded.route, locale = excluded.locale, env = excluded.env,
                            detector = excluded.detector, page_type = excluded.page_type, title = excluded.title, depth = excluded.depth, status = excluded.status,
                            fp = excluded.fp, ufp = excluded.ufp, structure_json = excluded.structure_json, probes_json = excluded.probes_json, apis_json = excluded.apis_json,
                            via_from = excluded.via_from, via_label = excluded.via_label, probed_at = excluded.probed_at, reuses = excluded.reuses,
                            validated_at = excluded.validated_at, changed_at = excluded.changed_at, stale_reason = excluded.stale_reason, job_id = excluded.job_id,
                            size_bytes = excluded.size_bytes`,
                        projectId,
                        model.origin,
                        o.access,
                        x.pageKey,
                        x.route,
                        x.locale,
                        ENV,
                        x.detector,
                        x.pageType,
                        x.title,
                        x.depth,
                        x.status,
                        x.fp,
                        x.ufp,
                        structureJson,
                        probesStored,
                        apisJson,
                        x.via?.from ?? null,
                        x.via?.label ?? null,
                        probesStored ? probedAt : null,
                        probesStored ? reuses : 0,
                        had?.first_seen_at ?? at,
                        at,
                        had && !same ? at : (had?.changed_at ?? null),
                        staleReason,
                        o.jobId,
                        size,
                    );
                }
                // At most MAX_ROWS_PER_PROJECT rows: the least recently confirmed go first, never a row this crawl just wrote.
                const over = await t.all<{ origin: string; access: string; page_key: string }>(
                    "SELECT origin, access, page_key FROM page_knowledge WHERE project_id = ? ORDER BY validated_at DESC, origin, access, page_key LIMIT 100000 OFFSET ?",
                    projectId,
                    MAX_ROWS_PER_PROJECT,
                );
                for (const r of over) await t.run("DELETE FROM page_knowledge WHERE project_id = ? AND origin = ? AND access = ? AND page_key = ? AND validated_at < ?", projectId, r.origin, r.access, r.page_key, at);
            });
            return out;
        } catch (err) {
            return { ...out, warning: `What this exploration learned about its pages could not be kept for the next one (${err instanceof Error ? err.message : String(err)}).` };
        }
    }

    /** One page of the crawl as a row: masked, structure only, or null for a page without a usable address. */
    private prepare(model: AppModel, p: PageModel, secrets: string[]) {
        // A crawl without page understanding reads less of the page: kept, it would replace a current row and mark it changed.
        if ((p.discovery ?? 1) !== DETECTOR) return null;
        const pageKey = normalizeUrl(maskText(p.url, secrets), model.origin);
        if (!pageKey) return null;
        let route = pageKey;
        try {
            route = urlPattern(pageKey);
        } catch {
            // keep the key
        }
        const status = Number(p.status) || 0;
        const closed = closedReason(status);
        const path = new URL(pageKey).pathname;
        // Endpoints the page caused: by its probes' interactions, or seen on its load (usedIn). OpenAPI operations stay in the model.
        const caused = new Set((p.interactions ?? []).map((x) => `${x.method} ${x.path}`));
        const rawPath = (() => {
            try {
                return callsKeyOf(p.url);
            } catch {
                return p.path;
            }
        })();
        const apis = closed ? [] : (model.apis ?? []).filter((a) => a.source !== "openapi" && (caused.has(`${a.method} ${a.path}`) || (a.usedIn ?? []).includes(rawPath)));
        const via = model.navigation?.find((n) => n.to === p.path);
        return {
            pageKey,
            route,
            locale: localeOf(path),
            detector: DETECTOR,
            pageType: p.type,
            title: closed ? "" : maskText(p.title ?? "", secrets).slice(0, 200),
            depth: Number(p.depth) || 0,
            status,
            closed,
            // Fingerprints of the page as read (the next crawl compares them with the page it reads: probe-reuse.ts decide). Hashes only.
            fp: pageFingerprint(p),
            ufp: understandingFingerprint(p),
            structure: closed ? emptyStructure() : maskValue(structureOf(p), secrets),
            probes: closed || !p.probedAt ? null : maskValue(probesOf(p), secrets),
            probedAt: p.probedAt ?? null,
            reuses: p.reuses ?? 0,
            reused: p.reusedFrom !== undefined,
            apis: maskValue(apis, secrets),
            via: via && !closed ? { from: maskText(via.from, secrets), label: maskText(via.label, secrets) } : undefined,
        };
    }

    private async rows(projectId: string, where = "", ...params: Array<string | number>): Promise<Row[]> {
        return this.sql.all<Row>(`SELECT ${COLUMNS} FROM page_knowledge WHERE project_id = ?${where}`, projectId, ...params);
    }

    /** KnownPages for this origin and access: rows that still open, shallowest first, at most 400; a stale row carries reuses = MAX_REUSES. */
    async knownPages(projectId: string, origin: string, access: AccessContext): Promise<KnownPages | undefined> {
        const now = this.now();
        const rows = await this.rows(projectId, " AND origin = ? AND access = ? AND status < 400 ORDER BY depth, page_key", origin, access);
        const pages: KnownPage[] = [];
        for (const r of rows.slice(0, MAX_KNOWN_PAGES)) {
            const k = toKnowledge(r);
            const fresh = freshnessOf(k, now).fresh && k.probes !== undefined && k.probedAt !== undefined;
            const probes = k.probes ?? emptyProbes();
            const caused = new Set(probes.interactions.map((x) => `${x.method} ${x.path}`));
            pages.push({
                url: k.pageKey,
                path: pathOf(k.pageKey),
                type: k.pageType as KnownPage["type"],
                depth: k.depth,
                fp: k.fp,
                ufp: k.ufp,
                probedAt: k.probedAt ?? "",
                reuses: fresh ? k.reuses : MAX_REUSES,
                probes,
                apis: k.apis.filter((a) => caused.has(`${a.method} ${a.path}`)),
                ...(k.via ? { via: k.via } : {}),
            });
        }
        return pages.length ? { origin, pages } : undefined;
    }

    /** KnownApis: the captured endpoints of this origin and access's fresh rows (rows never hold OpenAPI operations), one per method and path. */
    async knownApis(projectId: string, origin: string, access: AccessContext): Promise<KnownApis | undefined> {
        const now = this.now();
        const seen = new Set<string>();
        const apis: ApiEndpointModel[] = [];
        for (const r of await this.rows(projectId, " AND origin = ? AND access = ? ORDER BY depth, page_key", origin, access)) {
            const k = toKnowledge(r);
            if (!freshnessOf(k, now).fresh) continue;
            for (const a of k.apis) {
                const key = `${a.method} ${a.path}`;
                if (seen.has(key)) continue;
                seen.add(key);
                apis.push(a);
            }
        }
        return apis.length ? { origin, apis } : undefined;
    }

    /**
     * The stale rows a crawl of this origin and access starts from, counted by why (freshnessOf's kind), with up to 20 paths;
     * undefined when none is stale. The job's `knowledge_stale` event (N2) carries it, so a refresh is told apart from expiry.
     */
    async staleOf(projectId: string, origin: string, access: AccessContext): Promise<KnowledgeStaleData | undefined> {
        const now = this.now();
        const reasons = noStale();
        const paths: string[] = [];
        let pages = 0;
        for (const r of await this.rows(projectId, " AND origin = ? AND access = ? ORDER BY depth, page_key", origin, access)) {
            const f = freshnessOf({ detector: Number(r.detector), staleReason: r.stale_reason ?? undefined, validatedAt: r.validated_at, status: Number(r.status) }, now);
            if (f.fresh) continue;
            pages++;
            reasons[f.kind]++;
            if (paths.length < 20) paths.push(pathOf(r.page_key));
        }
        return pages ? { pages, reasons, paths } : undefined;
    }

    /** The project's pages merged across access contexts, stale first, then by path (read only). */
    async pageList(projectId: string): Promise<KnowledgePage[]> {
        return (await this.merged(projectId)).map(({ page }) => page).sort((a, b) => (a.state === b.state ? (a.path < b.path ? -1 : a.path > b.path ? 1 : a.pageKey < b.pageKey ? -1 : 1) : a.state === "stale" ? -1 : 1));
    }

    /** Counts per page for every member alike. */
    async counts(projectId: string): Promise<KnowledgeCounts> {
        const merged = await this.merged(projectId);
        const staleBy = noStale();
        let fresh = 0;
        let reusable = 0;
        let updatedAt: string | null = null;
        let updatedByJob: string | null = null;
        for (const m of merged) {
            if (m.page.state === "fresh") fresh++;
            else staleBy[m.page.staleKind!]++;
            if (m.reusable) reusable++;
            if (updatedAt === null || m.page.updatedAt > updatedAt) {
                updatedAt = m.page.updatedAt;
                updatedByJob = m.jobId;
            }
        }
        return {
            pages: merged.length,
            routes: new Set(merged.map((m) => m.page.route)).size,
            reusable,
            fresh,
            stale: merged.length - fresh,
            staleBy,
            signedIn: merged.filter((m) => m.page.signedIn).length,
            visitor: merged.filter((m) => m.page.visitor).length,
            updatedAt,
            updatedByJob,
        };
    }

    private async merged(projectId: string): Promise<Array<{ page: KnowledgePage; reusable: boolean; jobId: string | null }>> {
        const now = this.now();
        const rows = await this.sql.all<{ origin: string; access: string; page_key: string; route: string; title: string; detector: number; stale_reason: string | null; validated_at: string; changed_at: string | null; status: number; probes_json_set: number; job_id: string | null }>(
            "SELECT origin, access, page_key, route, title, detector, stale_reason, validated_at, changed_at, status, CASE WHEN probes_json IS NULL THEN 0 ELSE 1 END AS probes_json_set, job_id FROM page_knowledge WHERE project_id = ? ORDER BY page_key, access",
            projectId,
        );
        const out = new Map<string, { page: KnowledgePage; reusable: boolean; jobId: string | null }>();
        for (const r of rows) {
            const f = freshnessOf({ detector: Number(r.detector), staleReason: r.stale_reason ?? undefined, validatedAt: r.validated_at, status: Number(r.status) }, now);
            // A refusal for one sign-in names no account (the access context is never shown).
            const reason = f.fresh ? undefined : f.kind === "refused" ? "refused for a sign-in" : f.reason;
            const staleKind = f.fresh ? undefined : f.kind;
            const signedIn = r.access !== "visitor";
            const m = out.get(r.page_key);
            if (!m) {
                out.set(r.page_key, {
                    page: { pageKey: r.page_key, path: pathOf(r.page_key), title: r.title, route: r.route, state: f.fresh ? "fresh" : "stale", ...(reason ? { reason, staleKind } : {}), updatedAt: r.validated_at, ...(r.changed_at ? { changedAt: r.changed_at } : {}), signedIn, visitor: !signedIn },
                    reusable: f.fresh && Number(r.probes_json_set) === 1,
                    jobId: r.job_id,
                });
                continue;
            }
            const pg = m.page;
            if (!f.fresh && pg.state === "fresh") {
                pg.state = "stale";
                pg.reason = reason;
                pg.staleKind = staleKind;
            }
            if (f.fresh && Number(r.probes_json_set) === 1) m.reusable = true;
            if (!pg.title && r.title) pg.title = r.title;
            if (r.validated_at > pg.updatedAt) {
                pg.updatedAt = r.validated_at;
                m.jobId = r.job_id;
            }
            if (r.changed_at && (!pg.changedAt || r.changed_at > pg.changedAt)) pg.changedAt = r.changed_at;
            if (signedIn) pg.signedIn = true;
            else pg.visitor = true;
        }
        return [...out.values()];
    }

    /** Marks one page (every access context's row of it) or, without a page key, every page of the project stale; returns rows changed. */
    async refresh(projectId: string, target: { pageKey?: string }, reason: string): Promise<number> {
        const r = target.pageKey
            ? await this.sql.run("UPDATE page_knowledge SET stale_reason = ? WHERE project_id = ? AND page_key = ?", reason, projectId, target.pageKey)
            : await this.sql.run("UPDATE page_knowledge SET stale_reason = ? WHERE project_id = ?", reason, projectId);
        return r.changes;
    }

    async pages(projectId: string): Promise<PageKnowledge[]> {
        return (await this.rows(projectId, " ORDER BY origin, access, depth, page_key")).map(toKnowledge);
    }

    /** Whether the project has any page knowledge yet (until it has, an API-only run takes its calls from the latest model). */
    async any(projectId: string): Promise<boolean> {
        return (await this.sql.get("SELECT 1 AS x FROM page_knowledge WHERE project_id = ? LIMIT 1", projectId)) !== undefined;
    }
}
