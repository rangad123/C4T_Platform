/**
 * The Localization Testing Agent's outcome, read from the `l10n-report` artifact its runs saved (the engine's ScanReport as JSON,
 * vendor/l10n-engine/packages/report/src/reporters.ts):
 *
 *   grid      page × locale, from the report's checkedScopes (`detector|locale|page[|viewport]`) and its findings. A row is the page as
 *             configured: the locale's own part of its address (the /de prefix, the lang= parameter) is taken out, so /de/about and
 *             /en/about are one row. A cell is "checked" (the checks ran there and found nothing) or "to-review" (it has findings). The
 *             newest run that checked a page in a locale decides that cell, so a problem an older run found and a newer run did not see
 *             again is not shown.
 *   findings  one row per problem, not per element, page and language (engine/localization/problems.ts): a narrow button is one row with
 *             every page, language and text it was seen with. What only a translation shows is first, then what the source language shows
 *             too (`sourceToo`: not caused by the translation), then what a reader most likely does not see today (`quiet`: a few
 *             pixels over, or only with longer text; not counted as something to review). Each finding is the newest run's of its fingerprint. Findings are things to review: no
 *             result here is a pass or a fail of the application. The engine's own records that a check could not run or could not reach
 *             part of a page are notes, not findings.
 *   notes     the latest run's only (the newest one that ended or saved a report): it saved no readable report, the problems its scan
 *             reported (scan.errors), and content it could not check, in one note. An older run's note says nothing about what is shown now.
 *
 * Every piece of text that came from a page or from the engine goes through the shared redaction before it is kept.
 */
import path from "node:path";
import { z } from "zod";
import { DETECTORS } from "../../../vendor/l10n-engine/packages/report/src/catalogue.ts";
import { routeHash } from "../../engine/discovery/network.js";
import { isHidden, layoutOf, problemsOf, type Problem } from "../../engine/localization/problems.js";
import { L10N_REPORT_KIND } from "../../engine/localization/settings.js";
import { redactText } from "../../shared/redact-text.js";
import type { Platform } from "../bootstrap.js";
import type { Row } from "../db/db.js";
import type { JobRow } from "../repo.js";
import { TERMINAL_STATES } from "../repo.js";
import type { Severity } from "../reports/agent-report.js";
import { pagesCheckedNote, pagesNotCheckedNote } from "../testing-agents/rule-based.js";
import { counted, type WorkspaceOutcomeModule } from "./types.js";

export type L10nSeverity = "critical" | "major" | "minor" | "info";
/** The engine's severities on the platform's scale. */
export const L10N_SEVERITY: Record<L10nSeverity, Severity> = { critical: "critical", major: "high", minor: "medium", info: "low" };
export type CellStatus = "checked" | "to-review";

export interface L10nFindingRow {
    /** The fingerprint of the row's first finding (its most severe, then most sure, page). */
    id: string;
    jobId: string;
    /** The one-sentence description the engine wrote; for text that does not fit, what is wrong in plain words and the text (problems.ts). */
    title: string;
    /** What it means to a reader of the page; null when the title says it all. */
    what: string | null;
    /** What to do about it: the check's own advice. */
    fix: string | null;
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
    /** The row's own language (its first finding's). */
    locale: string;
    /** Every language it was seen in, the row's own first. */
    locales: string[];
    /** The source language shows it too (this row, or the same check on the same element of the same page): a layout problem, not a translation one. */
    sourceToo: boolean;
    /** A reader most likely sees nothing wrong today (problems.ts isQuiet): listed, not counted as something to review. */
    quiet: boolean;
    /** The texts that do not fit, once per text and language: a row of the same problem on several texts names them. */
    examples: Array<{ text: string; locale: string; page: string | null; element: string | null }>;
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
    /** Plain sentences about what did not run or could not be read, per run; `engine`: the engine's own words for content it could not read. */
    notes: Array<{ jobId: string; text: string; engine?: string }>;
}

const text = (max: number) => z.string().transform((s) => redactText(s, max));
const ReportSchema = z.object({
    schemaVersion: z.literal(1),
    // No cap on the errors: a check that throws on every page in every language writes one each, and a cap would hide every finding.
    scan: z.object({
        config: z.record(z.string(), z.unknown()).optional(),
        errors: z.array(z.string()).optional(),
        // The engine counts each page it opened and checked in a language (report/src/scan.ts coverage.pages).
        coverage: z.object({ pages: z.number().int().min(0).optional() }).passthrough().optional().catch(undefined),
    }),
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
    /** The engine's re-checks; the static replay's says why it could not look again ("did not reappear (HTTP 429)"). */
    verifications: z.array(z.object({ evidence: z.array(z.object({ summary: z.string().max(2000) }).passthrough()).max(20) }).passthrough()).max(20).optional().catch(undefined),
});
type Report = Omit<z.infer<typeof ReportSchema>, "findings"> & { findings: Array<z.infer<typeof FindingSchema>> };

/** The report a run saved: the newest readable one; undefined when it saved none, null when what it saved cannot be read. */
/** What the outcome reads: the database, the stored files, and the job's artifacts (a run's own sink has them too, job-runner.ts). */
type Reader = Pick<Platform, "sql" | "store" | "repo">;

async function reportOf(p: Reader, jobId: string): Promise<Report | undefined | null> {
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

/** A page as the grid names it: an address as its path, query and hash route (/#/basket is a page of its own), anything else (a resource file) as it is. */
export function pageName(page: string | undefined): string | null {
    if (!page) return null;
    try {
        const u = new URL(page);
        return redactText(`${u.pathname}${u.search}${routeHash(u.hash)}` || "/", 500);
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
    return redactText(`${p}${u.search}${routeHash(u.hash)}` || "/", 500);
}

/** A checkedScopes entry `detector|locale|page[|viewport]` as its locale and page (its grid row when `strategy` is given); null when it is not one. */
export function scopeOf(scope: string, strategy?: unknown): { locale: string; page: string | null } | null {
    const at = scopeParts(scope);
    return at && { locale: at.locale, page: strategy === undefined ? pageName(at.address) : routeName(at.address, at.locale, strategy) };
}

/** A checkedScopes entry as its locale and the address checked, as the engine wrote it. */
function scopeParts(scope: string): { locale: string; address: string } | null {
    const parts = scope.split("|");
    if (parts.length < 3 || !parts[1]) return null;
    const rest = parts.slice(2);
    if (rest.length > 1 && /^\d+x\d+(?:@[a-z]+)?$/.test(rest.at(-1)!)) rest.pop();
    return { locale: redactText(parts[1], 40), address: rest.join("|") };
}

/** The engine's records that are about its own coverage, not the application (checks/src: index.ts runIn, shared.ts notChecked). */
const CHECK_ERROR = "check-error";
const NOT_CHECKED = "not-checked";

/** The engine's re-check of a page finding in a fresh browser (scan.ts replayStatic), in plain words. */
const RECHECK: Record<string, string> = {
    reproduced: "Checked again in a new browser window: it showed again.",
    unconfirmed: "Checked again in a new browser window: it did not show again, so it may come and go or depend on timing.",
};

/**
 * The re-check line of a finding, or null. An unconfirmed finding whose page could not be opened again (the engine writes "it did not
 * reappear (HTTP 429)") was not looked at again at all: saying it may come and go would make a real problem look flaky.
 */
function recheckOf(f: z.infer<typeof FindingSchema>): string | null {
    if (!f.status || !Object.hasOwn(RECHECK, f.status)) return null;
    const why = f.status === "unconfirmed" ? (f.verifications ?? []).flatMap((v) => v.evidence).map((e) => /did not reappear \((.+)\)\s*$/.exec(e.summary)?.[1]).filter(Boolean).at(-1) : undefined;
    return why ? `It could not be checked again in a new browser window, because the page did not open again (${redactText(why, 200)}). Whether it shows again is not known.` : RECHECK[f.status]!;
}

/**
 * The re-check line of a row of several findings: their own line when they all say the same, else how many pages it showed again on and
 * which pages it did not (or could not be opened again).
 */
function groupRecheck(list: ReadonlyArray<{ page: string | null; line: string }>): string {
    if (new Set(list.map((x) => x.line)).size === 1) return list[0]!.line;
    const pages = (line?: string) => list.filter((x) => (line ? x.line === line : x.line !== RECHECK.reproduced && x.line !== RECHECK.unconfirmed)).map((x) => x.page ?? "(no page)");
    const shown = pages(RECHECK.reproduced).length;
    const notShown = [...new Set(pages(RECHECK.unconfirmed))];
    const unknown = [...new Set(pages())];
    // Several elements of one page are places, not pages.
    const places = new Set(list.map((x) => x.page)).size === list.length ? "pages" : "places";
    return [
        `Checked again in a new browser window: it showed again on ${shown} of these ${list.length} ${places}.`,
        notShown.length ? `It did not show again on ${fewOf(notShown)}, so there it may come and go or depend on timing.` : "",
        unknown.length ? `${fewOf(unknown)} could not be opened again, so whether it shows again there is not known.` : "",
    ].filter(Boolean).join(" ");
}

/** "a; b; c; and 4 more": the first few, and how many were left out. */
const fewOf = (xs: readonly string[], max = 5) => `${xs.slice(0, max).join("; ")}${xs.length > max ? `; and ${xs.length - max} more` : ""}`;

const confidenceWord = (c: number): "high" | "medium" | "low" => (c >= 0.8 ? "high" : c >= 0.5 ? "medium" : "low");

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** The pages the checks opened but did not read whole, in plain words; "" when there are none. One page in two languages is one page. */
function partsNote(rep: Report): string {
    const gaps = rep.findings.filter((f) => f.subcategory === NOT_CHECKED);
    const pages = (list: typeof gaps) => new Set(list.map((f) => routeName(f.page, f.locale, rep.scan.config?.localeStrategy))).size;
    // "leak-budget": the page has more text than the engine reads in its time (checks/src/leak.ts).
    const long = pages(gaps.filter((f) => f.actual === "leak-budget"));
    const other = pages(gaps.filter((f) => f.actual !== "leak-budget"));
    return [long ? `${counted(long, "long page")} ${long === 1 ? "was" : "were"} only read in part.` : "", other ? `Some content on ${counted(other, "page")} could not be read.` : ""].filter(Boolean).join(" ");
}

/**
 * What a run could not check, in one sentence: how many of its pages (one address in one language each) it did not check, by the report's
 * own count, which it read only in part, and what went wrong. Null when it opened and checked every page. The run's note and its Outcome's note are this sentence,
 * so the report says it once (compose.ts runLimitations). `extra`: what went wrong earlier in the run.
 */
function scanNote(rep: Report, extra: readonly string[] = []): string | null {
    const errors = [...extra, ...(rep.scan.errors ?? []).map((e) => redactText(e, 300).replace(/[.\s]+$/, ""))];
    if (!errors.length && rep.verdict.exitCode !== 2) return null;
    const parts = partsNote(rep);
    const what = `${parts && ` ${parts}`}${errors.length ? ` What went wrong: ${fewOf(errors)}.` : ""}`;
    const asked = strings(rep.scan.config?.pages).length * strings(rep.scan.config?.locales).length;
    const opened = rep.scan.coverage?.pages;
    return opened !== undefined && asked > opened ? pagesNotCheckedNote(asked - opened, asked, what) : `The scan could not check everything it was asked to.${what}`;
}

const bare = (p: string) => p.replace(/\/+(?=$|[?#])/, "") || "/";

/**
 * The configured page (one of the scan's `pages`) that an address the scan checked in `locale` stands for, and whether the address is
 * another language's (the site sent the browser on to it: /fr/x answered with /en-US/x). The engine opened `/<locale><page>` (path) or
 * `<page>?<param>=<locale>` (query) for each configured page (report/src/scan.ts urlFor). Undefined when no configured page matches.
 */
function configuredOf(page: string | undefined, locale: string, config: Record<string, unknown>): { page: string; other: boolean } | undefined {
    if (!page || !URL.canParse(page) || typeof config.url !== "string" || !URL.canParse(config.url)) return undefined;
    const u = new URL(page);
    if (u.origin !== new URL(config.url).origin) return undefined;
    const s = (config.localeStrategy ?? { kind: "path" }) as { kind?: unknown; param?: unknown };
    // The first candidate that is a configured page: another language's address before the address as it is.
    const configured = (candidates: string[], other: boolean) => ((p) => (p === undefined ? undefined : { page: p, other }))(candidates.map((c) => strings(config.pages).find((p) => bare(c) === bare(p))).find((p) => p !== undefined));
    if (s.kind === "path") {
        const [, first = "", ...rest] = u.pathname.split("/");
        const own = first.toLowerCase() === locale.toLowerCase();
        // The first segment is another language's only when it is a configured locale: /fr/about sent on to /about (the default
        // language without a prefix) was asked as /fr/about, not /fr/.
        const other = strings(config.locales).some((l) => l.toLowerCase() === first.toLowerCase());
        const whole = `${u.pathname}${u.search}`;
        const stripped = `/${rest.join("/")}${u.search}`;
        return configured(own ? [stripped] : other ? [stripped, whole] : [whole], !own);
    }
    if (s.kind === "query" && typeof s.param === "string") {
        const own = u.searchParams.get(s.param) === locale;
        u.searchParams.delete(s.param);
        return configured([`${u.pathname}${u.search}`], !own);
    }
    return configured([`${u.pathname}${u.search}`], false);
}

/**
 * The address the scan asked for in `locale` when the page it checked is another language's: the site sent the browser on to `page`.
 * Undefined when `page` is in `locale`'s own address, no configured page matches, or the locale is not in the address (cookie).
 */
function requestedFor(page: string | undefined, locale: string, config: Record<string, unknown>): string | undefined {
    const c = configuredOf(page, locale, config);
    if (!c?.other || typeof config.url !== "string") return undefined;
    const origin = new URL(config.url).origin;
    const s = (config.localeStrategy ?? { kind: "path" }) as { kind?: unknown; param?: unknown };
    let asked: string | undefined;
    if (s.kind === "path") asked = `${origin}/${locale}${c.page}`;
    else if (s.kind === "query" && typeof s.param === "string") {
        const a = new URL(c.page, origin);
        a.searchParams.set(s.param, locale);
        asked = a.href;
    }
    return asked && asked !== page ? redactText(asked, 1000) : undefined;
}

/** A picture the report names (its path in the scan's folder) → the kept file; undefined when not kept. */
function shotResolver(p: Reader, jobId: string): (ref: string) => string | undefined {
    const byName = new Map(p.repo.listArtifacts({ jobId }).filter((a) => a.kind === "screenshot" && !a.pruned_at).map((a) => [path.posix.basename(String(a.path)), String(a.id)]));
    return (ref) => byName.get(path.posix.basename(ref));
}

export const localizationOutcome = async (p: Reader, jobs: readonly JobRow[]): Promise<LocalizationOutcome> => (await readRuns(p, jobs)).outcome;

/**
 * The problems of `job` (isProblem) that its `earlier` runs (newest first) did not have: none of their findings has a fingerprint of theirs.
 * A page the run before could not check still counts with what an older run found there, and a problem fixed since is new when it is back.
 */
export async function newProblems(p: Reader, job: JobRow, earlier: readonly JobRow[]): Promise<L10nFindingRow[]> {
    const now = await readRuns(p, [job]);
    if (!now.outcome.findings.some(isProblem)) return [];
    const known = new Set((await readRuns(p, earlier)).problems.flatMap((x) => x.members.map((f) => f.fingerprint)));
    const fresh = new Set(now.problems.filter((x) => !x.members.some((f) => known.has(f.fingerprint))).flatMap((x) => x.members.map((f) => f.fingerprint)));
    return now.outcome.findings.filter((f) => isProblem(f) && fresh.has(f.id));
}

/** The outcome, and the findings behind each of its rows. */
async function readRuns(p: Reader, jobs: readonly JobRow[]): Promise<{ outcome: LocalizationOutcome; problems: Problem<Seen>[] }> {
    const rows = new Map<string, GridRow>();
    const findings = new Map<string, Seen>();
    const notes: LocalizationOutcome["notes"] = [];
    // The latest run: the newest that ended or saved a report. Only its notes are kept (one still going and saving nothing has none yet).
    let latest: string | undefined;
    const note = (jobId: string, text: string, engine?: string) => {
        if (jobId === latest) notes.push({ jobId, text, ...(engine ? { engine } : {}) });
    };
    const decided = new Set<string>();
    const decidedAsked = new Set<string>();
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
        const scanned = scanNote(rep) ?? partsNote(rep);
        const gaps = [...new Set(rep.findings.filter((f) => f.subcategory === NOT_CHECKED).map((f) => f.description.replace(/[.\s]+$/, "")))];
        if (scanned) note(job.id, scanned, gaps.length ? `${fewOf(gaps)}.` : undefined);

        const now = new Set<string>();
        // The configured page and language an address stands for: a newer run's check of /de/x decides an older run's row for the page
        // the site then sent /de/x on to (/en-US/x), and the other way round.
        const askedKey = (address: string | undefined, locale: string) => ((c) => c && `${bare(c.page)}|${locale}`)(configuredOf(address, locale, config));
        const nowAsked = new Set<string>();
        const isDecided = (k: string, asked: string | undefined) => decided.has(k) || (asked !== undefined && decidedAsked.has(asked));
        for (const s of new Set(rep.checkedScopes)) {
            const at = scopeOf(s, strategy);
            if (!at?.page) continue;
            const k = `${at.page}|${at.locale}`;
            const asked = askedKey(scopeParts(s)?.address, at.locale);
            if (isDecided(k, asked)) continue;
            now.add(k);
            if (asked) nowAsked.add(asked);
            addLocale(at.locale);
            cellOf(at.page, at.locale);
        }
        const resolve = shotResolver(p, job.id);
        for (const f of rep.findings) {
            const page = routeName(f.page, f.locale, strategy) ?? "(no page)";
            const k = `${page}|${f.locale}`;
            const askedAt = askedKey(f.page, f.locale);
            if (isDecided(k, askedAt) || findings.has(f.fingerprint)) continue;
            // Also left out when the run is saved (engine/localization/index.ts); here for the reports saved before that.
            if (isHidden(f)) continue;
            // A check that threw is already one of scan.errors; content the checks could not read is in the note above.
            if (f.subcategory === CHECK_ERROR || f.subcategory === NOT_CHECKED) continue;
            now.add(k);
            if (askedAt) nowAsked.add(askedAt);
            addLocale(f.locale);
            const shots: string[] = [];
            let missing = 0;
            for (const a of f.artifacts) {
                const id = resolve(a);
                if (id) shots.push(id);
                else missing++;
            }
            // A page the site sent the browser on to: the steps open the address asked for, which is what shows the problem.
            const asked = requestedFor(f.page, f.locale, config);
            const sentOn = asked ? `the site sends the browser on to ${f.page}` : "";
            cellOf(page, f.locale);
            findings.set(f.fingerprint, {
                ...f,
                jobId: job.id,
                shownPage: pageName(f.page),
                route: page === "(no page)" ? null : page,
                evidence: [
                    ...(asked ? [{ kind: "redirect", summary: `The scan asked for ${asked} in ${f.locale}; ${sentOn}.` }] : []),
                    ...f.evidence.map((e) => ({ kind: e.kind, summary: e.summary })),
                ],
                recheck: recheckOf(f),
                steps: asked ? f.reproduction.map((s) => (s === `Go to ${f.page}` ? `Go to ${asked} (${sentOn})` : s)) : f.reproduction,
                shots,
                missingShots: missing,
            });
        }
        for (const k of now) decided.add(k);
        for (const k of nowAsked) decidedAsked.add(k);
    }

    // The baseline locale first, the others as the scan listed them.
    const ordered = baselineLocale && locales.includes(baselineLocale) ? [baselineLocale, ...locales.filter((l) => l !== baselineLocale)] : locales;
    const RANK: Record<L10nSeverity, number> = { critical: 0, major: 1, minor: 2, info: 3 };
    const sorted = [...findings.values()].sort((a, b) => RANK[a.severity] - RANK[b.severity] || b.confidence - a.confidence || a.fingerprint.localeCompare(b.fingerprint));
    const problems = problemsOf(sorted, baselineLocale);
    for (const p of problems.filter((x) => !x.quiet))
        for (const at of new Set(p.members.map((f) => cellOf(f.route ?? "(no page)", f.locale)))) {
            at.status = "to-review";
            at.findings++;
        }
    const list = problems.map((p) => rowOf(p, baselineLocale));
    const outcome: LocalizationOutcome = {
        runs: jobs.length,
        locales: ordered,
        baselineLocale,
        pages: [...rows.values()].sort((a, b) => a.page.localeCompare(b.page)),
        // What only a translation shows first, then what the source language shows too, then what a reader most likely does not see.
        findings: [...list.filter((r) => !r.quiet && !r.sourceToo), ...list.filter((r) => !r.quiet && r.sourceToo), ...list.filter((r) => r.quiet)],
        notes,
    };
    return { outcome, problems };
}

/** One finding of a run as the outcome reads it. */
interface Seen extends Omit<z.infer<typeof FindingSchema>, "evidence"> {
    jobId: string;
    /** Its page as shown (pageName), and its grid row. */
    shownPage: string | null;
    route: string | null;
    evidence: Array<{ kind: string; summary: string }>;
    recheck: string | null;
    steps: string[];
    shots: string[];
    missingShots: number;
}

/**
 * A problem as one row: its first finding (the most severe, then the most sure; the source language's first when it shows it, as its text
 * is the one most readers know) with every page, language, text and picture of the others.
 */
function rowOf({ members: found, sourceToo, quiet }: Problem<Seen>, baseline: string | null): L10nFindingRow {
    const members = [...found.filter((m) => m.locale === baseline), ...found.filter((m) => m.locale !== baseline)];
    const f = members[0]!;
    const layout = layoutOf(f);
    // One page in two languages is one page: /de/about and /fr/about are both /about.
    const where: L10nFindingRow["where"] = [];
    for (const m of members) if (!where.some((w) => (w.route ?? w.page) === (m.route ?? m.shownPage))) where.push({ page: m.shownPage, route: m.route });
    const examples = new Map<string, L10nFindingRow["examples"][number]>();
    for (const m of members) {
        const text = layoutOf(m)?.text;
        if (text !== undefined && !examples.has(`${m.locale}|${text}`)) examples.set(`${m.locale}|${text}`, { text, locale: m.locale, page: m.shownPage, element: m.element ?? null });
    }
    const texts = new Set([...examples.values()].map((e) => e.text)).size;
    const rechecks = members.flatMap((m) => (m.recheck ? [{ page: m.shownPage, line: m.recheck }] : []));
    return {
        id: f.fingerprint,
        jobId: f.jobId,
        title: layout ? `${layout.title}: “${layout.text}”${texts > 1 ? ` and ${texts - 1} more` : ""}` : f.description,
        what: layout?.what ?? null,
        fix: adviceOf(f.detector),
        detector: f.detector,
        category: f.category,
        // Never ahead of what a reader does see.
        severity: quiet ? "info" : found[0]!.severity,
        confidence: f.confidence,
        confidenceLabel: confidenceWord(f.confidence),
        page: f.shownPage,
        route: f.route,
        where,
        locale: f.locale,
        locales: [...new Set(members.map((m) => m.locale))],
        sourceToo,
        quiet,
        examples: [...examples.values()],
        element: f.element ?? null,
        expected: f.expected,
        actual: f.actual,
        evidence: [...f.evidence, ...(rechecks.length ? [{ kind: "recheck", summary: groupRecheck(rechecks) }] : [])],
        steps: f.steps,
        shots: [...new Set(members.flatMap((m) => m.shots))],
        missingShots: members.reduce((n, m) => n + m.missingShots, 0),
    };
}

/** The engine's own advice for a check (its catalogue), by detector id without its version; null when it has none. */
function adviceOf(detector: string): string | null {
    const id = detector.split("@")[0]!;
    return Object.hasOwn(DETECTORS, id) ? DETECTORS[id]!.fix : null;
}

/** What a person is asked to look at: not what a reader most likely does not see. */
export const toReview = (o: Pick<LocalizationOutcome, "findings">): L10nFindingRow[] => o.findings.filter((f) => !f.quiet);

/**
 * The engine's line for a review candidate (vendor/l10n-engine/packages/report/src/verdict.ts REVIEW_CONFIDENCE, not imported: that file
 * loads the engine's core): a finding it is less than this sure of never fails its build, so it is one to consider.
 */
const REVIEW_CONFIDENCE = 0.5;
/** A problem: sure enough, one a reader sees, and not one the source language shows too (owner 2026-12-25, r9 q29: that one is to consider, not a translation problem). */
export const isProblem = (f: L10nFindingRow) => f.confidence >= REVIEW_CONFIDENCE && !f.sourceToo && !f.quiet;

export const outcome: WorkspaceOutcomeModule<LocalizationOutcome> = {
    outcome: (ctx) => localizationOutcome(ctx.p, ctx.runs),
    runOutcome: async (ctx, jobId) => {
        const job = ctx.runs.find((j) => j.id === jobId);
        return job ? localizationOutcome(ctx.p, [job]) : undefined;
    },
    headline: (o) => {
        const checked = o.pages.filter((p) => Object.keys(p.cells).length).length;
        if (!checked && !o.findings.length) return null;
        const n = toReview(o).length;
        const found = o.findings.some(isProblem) ? `${counted(n, "finding")} to review` : n ? `No problems found, ${counted(n, "finding")} to consider` : "Nothing to review";
        return `${found}, ${counted(checked, "page")} in ${counted(checkedLocales(o).length, "language")}`;
    },
    unresolved: (o) => (o.findings.some(isProblem) ? "problems" : checkedLocales(o).length ? null : "unclear"),
};

/**
 * How a Localization run that made no test ends (job-runner.ts), from the report it saved, as its Outcome reads it: found problems
 * (completed, found problems), found none or only what is to consider, as its report says (completed), part of it could not be checked (partly completed, with what went wrong),
 * or no page could be checked at all (failed, with why). `stageErrors`: what went wrong earlier in the run (the exploration).
 */
export async function localizationRunEnd(p: Reader, job: JobRow, stageErrors: readonly string[]): Promise<{ status: "COMPLETED" | "PARTIALLY_COMPLETED" | "FAILED"; error?: string }> {
    const rep = await reportOf(p, job.id);
    if (rep === undefined) return { status: "FAILED", error: stageErrors[0] ?? "The localization checks did not run: the exploration found no page to check." };
    if (rep === null) return { status: "FAILED", error: "The localization checks ran, but their report could not be read." };
    const o = await localizationOutcome(p, [job]);
    const errors = [...stageErrors, ...(rep.scan.errors ?? []).map((e) => redactText(e, 300).replace(/[.\s]+$/, ""))];
    if (!o.pages.some((r) => Object.keys(r.cells).length)) return { status: "FAILED", error: `No page could be checked in any language.${errors.length ? ` What went wrong: ${fewOf(errors)}.` : ""}` };
    const partly = scanNote(rep, stageErrors);
    if (partly) return { status: "PARTIALLY_COMPLETED", error: partly.slice(0, 900) };
    const n = toReview(o).length;
    return o.findings.some(isProblem) ? { status: "PARTIALLY_COMPLETED", error: pagesCheckedNote(n) } : { status: "COMPLETED" };
}

/** The locales some page was really checked in, in the outcome's order (a chosen locale whose every page failed to open is not one). */
export function checkedLocales(o: { locales: readonly string[]; pages: readonly GridRow[] }): string[] {
    const seen = new Set(o.pages.flatMap((p) => Object.keys(p.cells)));
    return o.locales.filter((l) => seen.has(l));
}
