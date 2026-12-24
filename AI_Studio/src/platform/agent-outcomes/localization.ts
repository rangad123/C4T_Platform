/**
 * The Localization Testing Agent's outcome, read from the `l10n-report` artifact its runs saved (the engine's ScanReport as JSON,
 * vendor/l10n-engine/packages/report/src/reporters.ts):
 *
 *   grid      page × locale, from the report's checkedScopes (`detector|locale|page[|viewport]`) and its findings. A row is the page as
 *             configured: the locale's own part of its address (the /de prefix, the lang= parameter) is taken out, so /de/about and
 *             /en/about are one row. A cell is "checked" (the checks ran there and found nothing) or "to-review" (it has findings). The
 *             newest run that checked a page in a locale decides that cell, so a problem an older run found and a newer run did not see
 *             again is not shown.
 *   findings  one row per problem: the findings of one check on one element with the same words in one locale are one row with every
 *             page it was seen on (`where`), so a missing lang attribute on 12 pages is one row, not 12. Each finding is the newest run's
 *             of its fingerprint. A row has severity, confidence, locale, element and the pictures kept. Findings are things to review. They never fail anything: no result here is a pass or a fail of the application. The
 *             engine's own records that a check could not run or could not reach part of a page are notes, not findings.
 *   notes     the latest run's only (the newest one that ended or saved a report): it saved no readable report, the problems its scan
 *             reported (scan.errors), and content it could not check. An older run's note says nothing about what is shown now.
 *
 * Every piece of text that came from a page or from the engine goes through the shared redaction before it is kept.
 */
import path from "node:path";
import { z } from "zod";
import { redactText } from "../../shared/redact-text.js";
import type { Platform } from "../bootstrap.js";
import type { Row } from "../db/db.js";
import type { JobRow } from "../repo.js";
import { TERMINAL_STATES } from "../repo.js";
import { counted, type AgentOutcomeModule } from "./types.js";

/** The artifact kind the localization adapter saves its report as. */
export const L10N_REPORT_KIND = "l10n-report";

export type L10nSeverity = "critical" | "major" | "minor" | "info";
export type CellStatus = "checked" | "to-review";

export interface L10nFindingRow {
    /** The fingerprint of the row's first finding (its most severe, then most sure, page). */
    id: string;
    jobId: string;
    /** The one-sentence description the engine wrote. */
    title: string;
    detector: string;
    category: string;
    severity: L10nSeverity;
    /** 0 to 1, as the engine measured it; `confidenceLabel` is the plain word. */
    confidence: number;
    confidenceLabel: "high" | "medium" | "low";
    /** Shown as a path (and query) when it is an address; null for a finding that names no page. */
    page: string | null;
    /** The grid row it belongs to: `page` without the locale's own part of the address. */
    route: string | null;
    /** Every page the problem was seen on, the row's own `page` first: the address opened and its grid row. */
    where: Array<{ page: string | null; route: string | null }>;
    locale: string;
    element: string | null;
    expected: string;
    actual: string;
    evidence: Array<{ kind: string; summary: string }>;
    steps: string[];
    /** The pictures that were kept (GET /api/artifacts/:id); one the report names that was not kept is counted in `missingShots`. */
    shots: string[];
    missingShots: number;
}

export interface GridCell {
    status: CellStatus;
    /** How many findings are to review in this cell. */
    findings: number;
}

export interface GridRow {
    page: string;
    cells: Record<string, GridCell>;
}

export interface LocalizationOutcome {
    runs: number;
    /** The locales of the newest run's scan (its baseline first), then any other that appears. */
    locales: string[];
    baselineLocale: string | null;
    pages: GridRow[];
    findings: L10nFindingRow[];
    /** Plain sentences about what did not run or could not be read, per run. */
    notes: Array<{ jobId: string; text: string }>;
}

const text = (max: number) => z.string().transform((s) => redactText(s, max));
const ReportSchema = z.object({
    schemaVersion: z.literal(1),
    scan: z.object({ config: z.record(z.string(), z.unknown()).optional(), errors: z.array(z.string()).max(1000).optional() }),
    verdict: z.object({ exitCode: z.union([z.literal(0), z.literal(1), z.literal(2)]) }),
    checkedScopes: z.array(z.string().max(2000)).max(100_000),
    findings: z.array(z.unknown()).max(20_000),
});
const FindingSchema = z.object({
    fingerprint: z.string().min(1).max(200),
    detector: text(100),
    category: text(60),
    subcategory: z.string().max(100).optional(),
    /** After the engine's re-check in a fresh browser: "reproduced" or "unconfirmed" (a page finding), else "detected". */
    status: z.string().max(40).optional(),
    locale: text(40),
    page: text(1000).optional(),
    element: text(300).optional(),
    severity: z.enum(["critical", "major", "minor", "info"]),
    confidence: z.number().min(0).max(1),
    description: text(500),
    expected: text(500),
    actual: text(500),
    evidence: z.array(z.object({ kind: z.string().max(40), summary: text(500) })).max(50),
    artifacts: z.array(z.string().max(500)).max(50),
    reproduction: z.array(text(300)).max(30),
});
type Report = z.infer<typeof ReportSchema> & { findings: Array<z.infer<typeof FindingSchema>> };

/** The report a run saved: the newest readable one; undefined when it saved none, null when what it saved cannot be read. */
async function reportOf(p: Platform, jobId: string): Promise<Report | undefined | null> {
    const rows = await p.sql.all<Row>(`SELECT path FROM artifacts WHERE job_id = ? AND kind = ? AND pruned_at IS NULL ORDER BY created_at DESC, ${p.sql.dialect.insertionOrder()} DESC`, jobId, L10N_REPORT_KIND);
    if (!rows.length) return undefined;
    for (const r of rows) {
        try {
            const got = ReportSchema.safeParse(JSON.parse((await p.store.getBytes(String(r.path))).toString("utf8")));
            if (!got.success) continue;
            // A finding that does not hold every field is left out, never shown half.
            const findings = got.data.findings.flatMap((f) => {
                const ok = FindingSchema.safeParse(f);
                return ok.success ? [ok.data] : [];
            });
            return { ...got.data, findings };
        } catch {
            continue;
        }
    }
    return null;
}

/** A page as the grid names it: an address as its path and query, anything else (a resource file) as it is. */
export function pageName(page: string | undefined): string | null {
    if (!page) return null;
    try {
        const u = new URL(page);
        return redactText(`${u.pathname}${u.search}` || "/", 500);
    } catch {
        return redactText(page, 500);
    }
}

/**
 * The page an address in `locale` stands for, as the grid names it: the engine opened `/<locale><page>` (path) or `<page>?<param>=<locale>`
 * (query), so that part is taken out again; a cookie strategy leaves the address as it is. Not an address: as it is.
 */
export function routeName(page: string | undefined, locale: string, strategy: unknown): string | null {
    if (!page) return null;
    let u: URL;
    try {
        u = new URL(page);
    } catch {
        return redactText(page, 500);
    }
    const s = (strategy ?? { kind: "path" }) as { kind?: unknown; param?: unknown };
    let p = u.pathname;
    if (s.kind === "path") {
        const parts = p.split("/");
        if (parts[1]?.toLowerCase() === locale.toLowerCase()) p = `/${parts.slice(2).join("/")}`;
    } else if (s.kind === "query" && typeof s.param === "string") u.searchParams.delete(s.param);
    return redactText(`${p}${u.search}` || "/", 500);
}

/** A checkedScopes entry `detector|locale|page[|viewport]` as its locale and page (its grid row when `strategy` is given); null when it is not one. */
export function scopeOf(scope: string, strategy?: unknown): { locale: string; page: string | null } | null {
    const parts = scope.split("|");
    if (parts.length < 3 || !parts[1]) return null;
    const rest = parts.slice(2);
    if (rest.length > 1 && /^\d+x\d+(?:@[a-z]+)?$/.test(rest.at(-1)!)) rest.pop();
    const locale = redactText(parts[1], 40);
    return { locale, page: strategy === undefined ? pageName(rest.join("|")) : routeName(rest.join("|"), locale, strategy) };
}

/** The engine's records that are about its own coverage, not the application (checks/src: index.ts runIn, shared.ts notChecked). */
const CHECK_ERROR = "check-error";
const NOT_CHECKED = "not-checked";

/** The engine's re-check of a page finding in a fresh browser (scan.ts replayStatic), in plain words. */
const RECHECK: Record<string, string> = {
    reproduced: "Checked again in a new browser window: it showed again.",
    unconfirmed: "Checked again in a new browser window: it did not show again, so it may come and go or depend on timing.",
};

/** "a; b; c; and 4 more": the first few, and how many were left out. */
const fewOf = (xs: readonly string[], max = 5) => `${xs.slice(0, max).join("; ")}${xs.length > max ? `; and ${xs.length - max} more` : ""}`;

const confidenceWord = (c: number): "high" | "medium" | "low" => (c >= 0.8 ? "high" : c >= 0.5 ? "medium" : "low");

/** A picture the report names (its path in the scan's folder) → the kept file; undefined when not kept. */
function shotResolver(p: Platform, jobId: string): (ref: string) => string | undefined {
    const byName = new Map(p.repo.listArtifacts({ jobId }).filter((a) => a.kind === "screenshot" && !a.pruned_at).map((a) => [path.posix.basename(String(a.path)), String(a.id)]));
    return (ref) => byName.get(path.posix.basename(ref));
}

async function localizationOutcome(p: Platform, jobs: readonly JobRow[]): Promise<LocalizationOutcome> {
    const rows = new Map<string, GridRow>();
    const findings = new Map<string, L10nFindingRow>();
    const notes: Array<{ jobId: string; text: string }> = [];
    // The latest run: the newest that ended or saved a report. Only its notes are kept (one still going and saving nothing has none yet).
    let latest: string | undefined;
    const note = (jobId: string, text: string) => {
        if (jobId === latest) notes.push({ jobId, text });
    };
    const decided = new Set<string>();
    const locales: string[] = [];
    let baselineLocale: string | null = null;
    const addLocale = (l: string) => {
        if (!locales.includes(l)) locales.push(l);
    };
    const cellOf = (page: string, locale: string): GridCell => {
        const row = rows.get(page) ?? { page, cells: {} };
        rows.set(page, row);
        return (row.cells[locale] ??= { status: "checked", findings: 0 });
    };

    // Newest run first: it decides each page × locale it checked.
    for (const job of jobs) {
        const rep = await reportOf(p, job.id);
        if (latest === undefined && (rep !== undefined || TERMINAL_STATES.includes(job.status))) latest = job.id;
        if (rep === undefined) {
            if (TERMINAL_STATES.includes(job.status)) note(job.id, "This run saved no localization report, so nothing from it is shown.");
            continue;
        }
        if (rep === null) {
            note(job.id, "This run's localization report could not be read, so nothing from it is shown.");
            continue;
        }
        const config = rep.scan.config ?? {};
        const configured = Array.isArray(config.locales) ? config.locales.filter((l): l is string => typeof l === "string").map((l) => redactText(l, 40)) : [];
        for (const l of configured) addLocale(l);
        if (baselineLocale === null && typeof config.baselineLocale === "string") baselineLocale = redactText(config.baselineLocale, 40);
        const strategy = config.localeStrategy ?? { kind: "path" };
        // Every problem the scan reported, whatever its exit code: the adapter adds one (findings left out of a report too large) to a
        // report that otherwise completed.
        const errors = (rep.scan.errors ?? []).map((e) => redactText(e, 300).replace(/[.\s]+$/, ""));
        if (rep.verdict.exitCode === 2 || errors.length) note(job.id, `The scan could not check everything it was asked to.${errors.length ? ` What went wrong: ${fewOf(errors)}.` : ""}`);

        const now = new Set<string>();
        for (const s of new Set(rep.checkedScopes)) {
            const at = scopeOf(s, strategy);
            if (!at?.page) continue;
            const k = `${at.page}|${at.locale}`;
            if (decided.has(k)) continue;
            now.add(k);
            addLocale(at.locale);
            cellOf(at.page, at.locale);
        }
        const resolve = shotResolver(p, job.id);
        const gaps = new Set<string>();
        for (const f of rep.findings) {
            const page = routeName(f.page, f.locale, strategy) ?? "(no page)";
            const k = `${page}|${f.locale}`;
            if (decided.has(k) || findings.has(f.fingerprint)) continue;
            // A check that threw is already one of scan.errors; content the checks could not enter is a gap in what was checked.
            if (f.subcategory === CHECK_ERROR) continue;
            if (f.subcategory === NOT_CHECKED) {
                gaps.add(f.description.replace(/[.\s]+$/, ""));
                continue;
            }
            now.add(k);
            addLocale(f.locale);
            const shots: string[] = [];
            let missing = 0;
            for (const a of f.artifacts) {
                const id = resolve(a);
                if (id) shots.push(id);
                else missing++;
            }
            findings.set(f.fingerprint, {
                id: f.fingerprint,
                jobId: job.id,
                title: f.description,
                detector: f.detector,
                category: f.category,
                severity: f.severity,
                confidence: f.confidence,
                confidenceLabel: confidenceWord(f.confidence),
                page: pageName(f.page),
                route: page === "(no page)" ? null : page,
                where: [],
                locale: f.locale,
                element: f.element ?? null,
                expected: f.expected,
                actual: f.actual,
                evidence: [...f.evidence.map((e) => ({ kind: e.kind, summary: e.summary })), ...(f.status && Object.hasOwn(RECHECK, f.status) ? [{ kind: "recheck", summary: RECHECK[f.status]! }] : [])],
                steps: f.reproduction,
                shots,
                missingShots: missing,
            });
            const cell = cellOf(page, f.locale);
            cell.status = "to-review";
            cell.findings++;
        }
        if (gaps.size) note(job.id, `Some content was not checked: ${fewOf([...gaps])}.`);
        for (const k of now) decided.add(k);
    }

    // The baseline locale first, the others as the scan listed them.
    const ordered = baselineLocale && locales.includes(baselineLocale) ? [baselineLocale, ...locales.filter((l) => l !== baselineLocale)] : locales;
    const RANK: Record<L10nSeverity, number> = { critical: 0, major: 1, minor: 2, info: 3 };
    return {
        runs: jobs.length,
        locales: ordered,
        baselineLocale,
        pages: [...rows.values()].sort((a, b) => a.page.localeCompare(b.page)),
        findings: grouped([...findings.values()].sort((a, b) => RANK[a.severity] - RANK[b.severity] || b.confidence - a.confidence || a.id.localeCompare(b.id))),
        notes,
    };
}

/**
 * The same problem on several pages as one row: one check (its version left out), on one element, with the same words, in one locale.
 * The first finding (in the order given: most severe, then most sure) is the row; the others add their page and pictures.
 */
function grouped(sorted: readonly L10nFindingRow[]): L10nFindingRow[] {
    const by = new Map<string, L10nFindingRow>();
    for (const f of sorted) {
        const k = JSON.stringify([f.detector.split("@")[0], f.category, f.locale, f.element, f.title]);
        const row = by.get(k);
        if (!row) {
            by.set(k, { ...f, where: [{ page: f.page, route: f.route }], shots: [...f.shots] });
            continue;
        }
        if (!row.where.some((w) => w.page === f.page)) row.where.push({ page: f.page, route: f.route });
        for (const s of f.shots) if (!row.shots.includes(s)) row.shots.push(s);
        row.missingShots += f.missingShots;
    }
    return [...by.values()];
}

export const outcome: AgentOutcomeModule<LocalizationOutcome> = {
    outcome: (ctx) => localizationOutcome(ctx.p, ctx.runs),
    runOutcome: async (ctx, jobId) => {
        const job = ctx.runs.find((j) => j.id === jobId);
        return job ? localizationOutcome(ctx.p, [job]) : undefined;
    },
    headline: (o) => {
        if (!o.pages.length && !o.findings.length) return null;
        const checked = o.pages.filter((p) => Object.keys(p.cells).length).length;
        return `${o.findings.length ? `${counted(o.findings.length, "finding")} to review` : "Nothing to review"}, ${counted(checked, "page")} in ${counted(checkedLocales(o).length, "language")}`;
    },
};

/** The locales some page was really checked in, in the outcome's order (a chosen locale whose every page failed to open is not one). */
export function checkedLocales(o: { locales: readonly string[]; pages: readonly GridRow[] }): string[] {
    const seen = new Set(o.pages.flatMap((p) => Object.keys(p.cells)));
    return o.locales.filter((l) => seen.has(l));
}
