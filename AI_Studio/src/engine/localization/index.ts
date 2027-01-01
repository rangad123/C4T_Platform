/**
 * The Localization agent's engine: the key pages the crawl found, opened in each chosen language and compared (the vendored l10n engine,
 * vendor/l10n-engine, run in-process through its runScan). Rules only: no AI model is called. The result is one `l10n-report` artifact (the
 * engine's own report as JSON, its page text masked) plus the pictures its findings point at.
 *
 * The configuration is built here from the job and nothing else: no configuration file a person wrote, no pseudo-localization, no data
 * changes, no exploration of its own (the crawl's pages are the pages), Chromium only, no AI review. A browser that cannot start or a page that
 * does not open is an entry in the report's errors, never a finding about the application.
 */
// First: it must patch Playwright's selector registration before @l10n/report loads (see the file).
import "./name-safe-selectors.js";
import dns from "node:dns/promises";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { ConfigError, runScan, toJson, type ScanReport } from "@l10n/report";
import { throwIfAborted, type EngineContext, type EngineEvent } from "../context.js";
import { PNG_PICTURE_MAX_BYTES } from "../frames/shoot.js";
import { privateTargetsBlocked } from "../discovery/guard-proxy.js";
import { barePath, selectKeyPages } from "../a11y/specs.js";
import type { AppModel } from "../understanding/app-model.js";
import { isPrivateHost } from "../../platform/http/net-guard.js";
import { maskText } from "../../platform/secrets/redact-text.js";
import type { StorageState } from "../auth/storage-state.js";
import { checkLocalizationSettings, isLanguageTag, sameProblemKey, type LocalizationSettings } from "./settings.js";

export * from "./settings.js";

/** The artifact kind of the report and its file name. */
export const L10N_REPORT_KIND = "l10n-report";
export const L10N_REPORT_FILE = "l10n-report.json";
/** Pictures kept at most (a finding whose picture is left out keeps its text); the size limit is the platform's (frames/shoot.ts PNG_PICTURE_MAX_BYTES). */
export const MAX_PICTURES = 60;
/** The platform takes a text artifact up to 4 000 000 characters (agent-protocol/explore-sink.ts); the report stays under this. */
const MAX_REPORT_CHARS = 3_500_000;
/** At most one progress event this often (a scan of many pages and languages reports each page). */
const PROGRESS_GAP_MS = 2000;

export interface LocalizationDeps {
    /** The address the job tests: the scan starts here (its host is the whole scope). */
    url: string;
    /** Paths of the key pages, e.g. "/" and "/pricing", without a language prefix. */
    paths: string[];
    settings: unknown;
    sink: {
        saveTextArtifact(kind: string, name: string, content: string): Promise<void>;
        saveImageArtifact?(kind: "screenshot", name: string, bytes: Uint8Array): Promise<string | undefined>;
    };
    /** The run's secrets (sign-in details): hidden wherever they appear in the report. */
    secrets?: readonly string[];
    /** The run's saved sign-in, used in every browser the scan opens. */
    storageState?: StorageState;
    /** The project's API address, when it has one: in the scan's scope as in the crawl's. */
    apiBaseUrl?: string;
}

const firstLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\u001b\[[0-9;]*m/g, "").split("\n").find((l) => l.trim())?.trim().slice(0, 300) ?? "unknown error";

/**
 * Exact "ip:port" entries the engine may open for an address of the job (the target, the project's API). Private addresses only when this
 * run may open them (with the guard on the engine refuses them itself). Public ones only on a port other than 80 and 443: the engine opens
 * no other port of a public address unless it is named here.
 */
export async function allowPrivateFor(url: string): Promise<string[]> {
    const u = new URL(url);
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const port = u.port || (u.protocol === "https:" ? "443" : "80");
    const usualPort = port === "80" || port === "443";
    const addresses = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
    const named = addresses.filter((a) => (isPrivateHost(a) ? !privateTargetsBlocked() : !usualPort));
    return [...new Set(named.map((a) => (net.isIPv6(a) ? `[${a}]:${port}` : `${a}:${port}`)))];
}

/**
 * The engine adds the language to the address itself (/de/pricing, /pricing?lang=de): a crawled page that already has one (/en/pricing,
 * /pricing?lang=en) is given without it. A path's language is also one in another spelling of a chosen language: the crawl of an en-US
 * site records /en-US/pricing, and with en chosen the engine would otherwise open /de/en-US/pricing, which no site has.
 */
function pagesFor(paths: readonly string[], s: LocalizationSettings): string[] {
    const primary = (tag: string) => tag.split("-")[0]!.toLowerCase();
    const locales = new Set(s.locales.map((l) => l.toLowerCase()));
    const chosen = new Set(s.locales.map(primary));
    // Language, then an optional script and region (en-US, zh-Hant-TW, es-419): not a slug such as en-route.
    const tagShape = /^[A-Za-z]{2,3}(-[A-Za-z]{4})?(-(?:[A-Za-z]{2}|\d{3}))?$/;
    const ownLanguage = (seg: string) => locales.has(seg.toLowerCase()) || (tagShape.test(seg) && isLanguageTag(seg) && chosen.has(primary(seg)));
    const bare = paths.map((p) => {
        if (s.localeStrategy === "query") {
            const u = new URL(`http://x${p}`);
            u.searchParams.delete("lang");
            return `${u.pathname}${u.search}${u.hash}`;
        }
        if (s.localeStrategy !== "path") return p;
        const m = /^\/([^/?#]+)(.*)$/.exec(p);
        return m && ownLanguage(m[1]!) ? (m[2]!.startsWith("/") ? m[2]! : `/${m[2]!}`) : p;
    });
    return bare.length ? [...new Set(bare)] : ["/"];
}

/**
 * The pages the scan opens: the crawl's key pages as the crawl found them, their query and hash route kept (/item?id=4 and /#/basket are
 * pages of their own, /item and / are not). With a sign-in the scan opens every page signed in, so the account and dashboard pages a
 * visitor cannot open are picked too; without one, the pages found behind the sign-in are left out. A page reached only through a journey
 * is left to the other agents (the scan cannot replay it).
 */
export function localizationPaths(model: AppModel, o: { maxPages: number; perTypeScale: number; signedIn: boolean; gated?: ReadonlySet<string>; viaJourney?: ReadonlySet<string> }): string[] {
    // selectKeyPages leaves account and dashboard pages out of a signed-in crawl, as a visitor's browser cannot open them.
    const from = o.signedIn ? { ...model, authentication: { ...model.authentication, loggedIn: false } } : model;
    const paths = selectKeyPages(from, o.maxPages, o.perTypeScale).map(({ page }) => page.path || "/");
    // The visitor survey names a page as it found it (/orders/): compared without the trailing slash, but with its query and hash route,
    // so a sign-in-only /#/admin does not take / and every other /#/ page with it. A journey's end is a bare path (journeyEndPath).
    const page = (p: string) => p.replace(/\/+(?=$|[?#])/, "") || "/";
    const gated = new Set([...(o.gated ?? [])].map(page));
    return [...new Set(paths)].filter((p) => !o.viaJourney?.has(barePath(p)) && (o.signedIn || !gated.has(page(p))));
}

/**
 * tsx (the server's and the CLI's loader) compiles with esbuild's keepNames, which wraps functions in `__name(...)`. The engine sends
 * functions to the page as text, where `__name` does not exist, so every page would fail. Contexts opened by the scan get a stand-in.
 * The runner kit is bundled without keepNames and does not need it; the stand-in is harmless there. Scans may overlap, so it is counted.
 */
const NAME_STAND_IN = "globalThis.__name = globalThis.__name || ((f) => f);";
let standIns = 0;
let launchBefore: typeof chromium.launch | undefined;
async function withNameStandIn<T>(run: () => Promise<T>): Promise<T> {
    if (standIns++ === 0) {
        const original = chromium.launch;
        launchBefore = original;
        chromium.launch = async function (this: unknown, ...args: Parameters<typeof original>) {
            const browser = await original.apply(chromium, args);
            const open = browser.newContext.bind(browser);
            browser.newContext = async (...a: Parameters<typeof open>) => {
                const context = await open(...a);
                await context.addInitScript(NAME_STAND_IN);
                return context;
            };
            return browser;
        } as typeof original;
    }
    try {
        return await run();
    } finally {
        if (--standIns === 0 && launchBefore) chromium.launch = launchBefore;
    }
}

/** The engine's configuration for a job: only what the job says (see the file's comment). */
export async function localizationConfig(url: string, paths: readonly string[], s: LocalizationSettings, apiBaseUrl?: string): Promise<Record<string, unknown>> {
    const u = new URL(url);
    // The project's API (on another host or port) is reached as in the crawl: the pages that read their text from it are not left empty.
    const api = apiBaseUrl && URL.canParse(apiBaseUrl) && /^https?:$/.test(new URL(apiBaseUrl).protocol) && new URL(apiBaseUrl).origin !== u.origin ? apiBaseUrl : undefined;
    const hostOf = (x: string) => new URL(x).hostname.replace(/^\[|\]$/g, "");
    return {
        url: u.href,
        scope: [...new Set([hostOf(url), ...(api ? [hostOf(api)] : [])])],
        allowPrivate: [...new Set([...(await allowPrivateFor(url)), ...(api ? await allowPrivateFor(api) : [])])],
        // Fonts, scripts and translation files may come from any public host (a CDN); pages and frames stay on the scope (owner, L1).
        resourceHosts: "any-public",
        locales: s.locales,
        baselineLocale: s.baselineLocale,
        localeStrategy: s.localeStrategy === "query" ? { kind: "query", param: "lang" } : s.localeStrategy === "cookie" ? { kind: "cookie", name: "lang" } : { kind: "path" },
        pages: pagesFor(paths, s),
        explore: false,
        dataChangingAllowed: false,
    };
}

/**
 * The report with every free text the page gave masked (e-mail addresses, tokens, the run's secrets): the findings, their re-checks, the
 * checked scopes and the scan's own record (its configuration and coverage name pages and elements too). Ids, fingerprints and numbers
 * stay as they are.
 */
export function maskedReport(report: ScanReport, secrets: readonly string[]): ScanReport {
    const m = (s: string) => maskText(s, secrets);
    const walk = (v: unknown): unknown => (typeof v === "string" ? m(v) : Array.isArray(v) ? v.map(walk) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v);
    const evidence = (e: ScanReport["findings"][number]["evidence"][number]) => ({ ...e, summary: m(e.summary), ...(e.data !== undefined ? { data: walk(e.data) } : {}) });
    return {
        ...report,
        scan: { ...report.scan, target: m(report.scan.target), config: walk(report.scan.config) as Record<string, unknown>, coverage: walk(report.scan.coverage) as Record<string, unknown>, errors: report.scan.errors.map(m) },
        checkedScopes: report.checkedScopes.map(m),
        findings: report.findings.map((f) => ({
            ...f,
            ...(f.page !== undefined ? { page: m(f.page) } : {}),
            ...(f.element !== undefined ? { element: m(f.element) } : {}),
            description: m(f.description),
            expected: m(f.expected),
            actual: m(f.actual),
            reproduction: f.reproduction.map(m),
            sourceRefs: f.sourceRefs.map(m),
            evidence: f.evidence.map(evidence),
            verifications: f.verifications.map((v) => ({ ...v, evidence: v.evidence.map(evidence) })),
        })),
    };
}

/** The report as JSON within the platform's text limit: the last findings (least severe first to go) are left out, and the report says so. */
export function reportJson(report: ScanReport): string {
    let json = toJson(report);
    let keep = report.findings.length;
    while (json.length > MAX_REPORT_CHARS && keep > 0) {
        keep = Math.floor(keep * 0.8);
        const left = report.findings.length - keep;
        json = toJson({ ...report, scan: { ...report.scan, errors: [...report.scan.errors, `${left} lower-ranked finding(s) were left out because the report grew too large.`] }, findings: report.findings.slice(0, keep) });
    }
    return json;
}

/** Keeps the pictures the findings point at (a name is the file's own, unique per finding). Returns how many were kept. */
async function keepPictures(deps: LocalizationDeps, report: ScanReport, outDir: string): Promise<number> {
    if (!deps.sink.saveImageArtifact) return 0;
    const wanted = [...new Set(report.findings.flatMap((f) => f.artifacts))].filter((a) => /\.png$/i.test(a)).slice(0, MAX_PICTURES);
    let kept = 0;
    for (const rel of wanted) {
        // The report's paths are relative to the scan's folder and stay inside it.
        const file = path.resolve(outDir, rel);
        if (path.relative(outDir, file).startsWith("..")) continue;
        const bytes = await fs.readFile(file).catch(() => undefined);
        if (!bytes || bytes.byteLength > PNG_PICTURE_MAX_BYTES) continue;
        if (await deps.sink.saveImageArtifact("screenshot", path.basename(file), bytes).catch(() => undefined)) kept++;
    }
    return kept;
}

/**
 * Without the "text is cut off" findings about text kept for screen readers only (a "Skip to content" link in a 1x1 pixel box): cutting
 * it off is how such a box hides it from sight.
 */
export function withoutScreenReaderText(report: ScanReport): ScanReport {
    const tiny = (w: unknown, h: unknown) => typeof w === "number" && typeof h === "number" && w <= 1 && h <= 1;
    const hidden = (f: ScanReport["findings"][number]) =>
        f.evidence.some((e) => {
            const d = (e.data ?? {}) as { clientWidth?: unknown; clientHeight?: unknown; clipRect?: { left: number; right: number; top: number; bottom: number } };
            if (f.subcategory === "text-clipped") return tiny(d.clientWidth, d.clientHeight);
            return f.subcategory === "clipped-by-ancestor" && !!d.clipRect && tiny(d.clipRect.right - d.clipRect.left, d.clipRect.bottom - d.clipRect.top);
        });
    return { ...report, findings: report.findings.filter((f) => !hidden(f)) };
}

/** The engine's own records about its coverage (a check that threw, content it could not enter): the outcome's notes, not findings. */
const ABOUT_THE_SCAN = new Set(["check-error", "not-checked"]);

/**
 * The run log's last line: the findings to review as the Outcome tab counts them (the same problem on several pages or in several
 * languages is one), and every problem the scan reported (not only pages that did not open).
 */
export function doneEvent(report: ScanReport, pictures: number): EngineEvent {
    const findings = new Set(report.findings.filter((f) => !ABOUT_THE_SCAN.has(f.subcategory)).map(sameProblemKey)).size;
    const errors = report.scan.errors.length;
    return {
        stage: "validation",
        kind: "localization_done",
        level: findings || errors ? "warn" : "info",
        message: `Localization checks: ${findings} finding(s) to review${errors ? `, ${errors} problem(s) the scan reported` : ""}${pictures ? `, ${pictures} picture(s) kept` : ""}.`,
        data: { findings, errors, pictures, firstError: errors ? firstLine(report.scan.errors[0]) : undefined },
    };
}

/**
 * Runs the checks and keeps the report. Resolves with the report; throws with a plain sentence when the settings or the engine's input
 * are not usable, and as a cancelled job when the run was stopped.
 */
export async function runLocalizationChecks(ctx: EngineContext, deps: LocalizationDeps): Promise<ScanReport> {
    throwIfAborted(ctx.signal);
    const checked = checkLocalizationSettings(deps.settings);
    if (!checked.ok) throw new Error(`The localization checks did not run. ${checked.problem}`);
    const settings = checked.settings;
    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), "aitp-l10n-"));
    let last = 0;
    try {
        const config = await localizationConfig(deps.url, deps.paths, settings, deps.apiBaseUrl);
        ctx.emit({ stage: "validation", kind: "localization_started", message: `Localization checks: ${(config.pages as string[]).length} page(s) in ${settings.locales.length} language(s), compared with ${settings.baselineLocale}.` });
        let result;
        try {
            result = await withNameStandIn(() => runScan({
                config,
                outDir,
                ...(ctx.signal ? { signal: ctx.signal } : {}),
                includeEnvironment: false,
                llm: null,
                ...(deps.storageState ? { storageState: deps.storageState as { cookies?: unknown[]; origins?: unknown[] } } : {}),
                onProgress: (e) => {
                    const now = Date.now();
                    if (now - last < PROGRESS_GAP_MS && e.done !== e.total) return;
                    last = now;
                    const where = [e.locale, e.page].filter(Boolean).join(" ");
                    ctx.emit({ stage: "validation", kind: "localization_progress", message: e.total ? `Localization checks: ${e.done ?? 0} of ${e.total}${where ? ` (${where.slice(0, 120)})` : ""}` : `Localization checks: ${e.phase}`, data: { done: e.done, total: e.total } });
                },
            }));
        } catch (e) {
            // A stop is a cancelled job whatever reason the engine rejected with.
            throwIfAborted(ctx.signal);
            if (e instanceof ConfigError) throw new Error(`The localization checks could not start: ${e.problems.map((p) => maskText(p, deps.secrets ?? [])).join("; ").slice(0, 600)}`);
            throw e;
        }
        const report = withoutScreenReaderText(maskedReport(result.report, deps.secrets ?? []));
        const pictures = await keepPictures(deps, report, outDir);
        await deps.sink.saveTextArtifact(L10N_REPORT_KIND, L10N_REPORT_FILE, reportJson(report));
        ctx.emit(doneEvent(report, pictures));
        return report;
    } finally {
        await fs.rm(outDir, { recursive: true, force: true }).catch(() => undefined);
    }
}
