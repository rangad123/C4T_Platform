/**
 * Cross-browser and responsive checks ("variants").
 *
 * A web test that is VALIDATED on desktop Chrome can be re-run on Firefox, Safari's engine (WebKit), a phone
 * and a tablet. The base validation is never touched: a variant run only adds a *compatibility result* per
 * (test, variant). A test that passes on Chrome but fails on another variant is a compatibility finding;
 * it does not change the test's own status.
 *
 * "Fails here" and "could not run here" are kept apart on purpose:
 *   passed       the script really ran and passed on that variant
 *   failed       the script really ran and failed (the failing step and evidence are kept)
 *   unavailable  the variant could not run at all (browser not installed or not startable) - says nothing about the app
 *   skipped      the test is not the kind of test that is repeated on other browsers (reason given)
 *
 * Nothing here is simulated: results come from the real Playwright runner, one project per variant.
 */
import { chromiumChoice } from "../discovery/browser.js";
import { BROWSER_START_FAILED, browserReady } from "../preflight/browser.js";
import { throwIfAborted, type EngineContext } from "../context.js";
import type { RenderContext } from "../generators/index.js";
import { localExecutor, renderWithAdapter, type ScriptExecutor } from "../frameworks/index.js";
import type { GenerationSink, GenerationSummary, TestHandle } from "../orchestrator.js";
import type { TestSpec } from "../spec/schema.js";
import { isTimingSpec } from "../performance/specs.js";
import { hasScreenshotStep } from "../visual/baseline.js";
import { ANSI, type RunEnv, type RunnerProject, type ScriptRun } from "./runner.js";
import { laneRounds, sharedLaneCount, testAccountLane } from "./lanes.js";
import { runTagOf, withFreshRunTag } from "../cleanup/helper.js";
import { makeRunTag } from "../testdata/generate.js";

// ── The fixed set of variants ───────────────────────────────────────────────

/**
 * Conditions (desktop Chrome under another setting): dark mode, another language and a far time zone, high contrast (forced colours),
 * reduced motion, and JavaScript off (content pages only). Same results as a browser variant: a test that fails only under a condition is a finding.
 */
export const CONDITION_VARIANT_IDS = ["dark", "locale", "high-contrast", "reduced-motion", "no-js"] as const;
/**
 * The Responsive UI agent's viewports (brief §4A, RESEARCH.md §2): eight width classes, all Chromium. A run of that agent checks them all by
 * default (testing-agents.ts agentRunOptions): the responsive engine (engine/responsive) measures every key page at each.
 */
export const RESPONSIVE_VIEWPORT_IDS = ["mobile-s", "mobile-m", "mobile-l", "tablet-p", "tablet-l", "laptop", "desktop-1440", "wide"] as const;
/**
 * The Responsive UI agent's screen sizes (Agent Workspace): the eight viewports, then the earlier phone and tablet sizes, kept so saved
 * settings stay valid. They are not on the browsers-and-sizes list a person picks from elsewhere (EXTRA_VARIANT_IDS).
 */
export const SIZE_VARIANT_IDS = [...RESPONSIVE_VIEWPORT_IDS, "phone-375", "tablet-768"] as const;
export type SizeVariantId = (typeof SIZE_VARIANT_IDS)[number];
export const isSizeVariant = (v: string): v is SizeVariantId => (SIZE_VARIANT_IDS as readonly string[]).includes(v);
/**
 * The sizes whose validated tests are re-run as scripts (and whose visual checks are pictured): one representative phone and tablet, and
 * the earlier sizes. Re-running every test at all eight would multiply the run for little; the responsive engine covers the rest.
 */
export const SCRIPT_SIZE_IDS: readonly SizeVariantId[] = ["mobile-m", "tablet-p", "phone-375", "tablet-768"];
export const VARIANT_IDS = ["chromium-desktop", "firefox", "webkit", "mobile-chrome", "tablet", ...SIZE_VARIANT_IDS, ...CONDITION_VARIANT_IDS] as const;
export type VariantId = (typeof VARIANT_IDS)[number];
/** The variants a user can ask for. chromium-desktop is the base run that already happens on every validation. */
export const EXTRA_VARIANT_IDS = ["firefox", "webkit", "mobile-chrome", "tablet", ...CONDITION_VARIANT_IDS] as const;
export type ExtraVariantId = (typeof EXTRA_VARIANT_IDS)[number];
/** What one run may repeat its tests on: the list a person picks from, and the Responsive UI agent's sizes. */
export type RunVariantId = ExtraVariantId | SizeVariantId;

export type BrowserName = "chromium" | "firefox" | "webkit";

export interface VariantDef {
    id: VariantId;
    /** Plain-language name shown in the UI. */
    label: string;
    description: string;
    browser: BrowserName;
    /** Playwright device profile the project starts from (user agent, touch, pixel density). */
    device: string;
    viewport: { width: number; height: number };
    /** Conditions on top of the device (Playwright `use` options). */
    use?: Record<string, string | boolean>;
    /** The responsive engine's context for a size (fixed at context creation, RESEARCH.md §2). */
    emulation?: { isMobile: boolean; hasTouch: boolean; deviceScaleFactor: number };
}

const size = (id: SizeVariantId, label: string, width: number, height: number, cls: "mobile" | "tablet" | "desktop", deviceScaleFactor: number): VariantDef => ({
    id,
    label,
    description: `A ${label.toLowerCase()} screen (${width} × ${height})${cls === "desktop" ? "" : " with touch"}.`,
    browser: "chromium",
    device: cls === "mobile" ? "Pixel 7" : cls === "tablet" ? "Galaxy Tab S4" : "Desktop Chrome",
    viewport: { width, height },
    emulation: { isMobile: cls !== "desktop", hasTouch: cls !== "desktop", deviceScaleFactor },
});

export const VARIANTS: Record<VariantId, VariantDef> = {
    "chromium-desktop": { id: "chromium-desktop", label: "Chrome (desktop)", description: "The main validation run.", browser: "chromium", device: "Desktop Chrome", viewport: { width: 1280, height: 800 } },
    firefox: { id: "firefox", label: "Firefox", description: "Mozilla's Firefox engine, on a desktop screen.", browser: "firefox", device: "Desktop Firefox", viewport: { width: 1280, height: 800 } },
    webkit: { id: "webkit", label: "Safari (WebKit)", description: "The engine behind Safari on Mac and iPhone, on a desktop screen.", browser: "webkit", device: "Desktop Safari", viewport: { width: 1280, height: 800 } },
    "mobile-chrome": { id: "mobile-chrome", label: "Phone", description: "A phone-sized screen (390 × 844) with touch and a mobile browser.", browser: "chromium", device: "Pixel 7", viewport: { width: 390, height: 844 } },
    tablet: { id: "tablet", label: "Tablet", description: "A tablet-sized screen (820 × 1180) with touch.", browser: "chromium", device: "Galaxy Tab S4", viewport: { width: 820, height: 1180 } },
    "mobile-s": size("mobile-s", "Small mobile", 320, 568, "mobile", 2),
    "mobile-m": size("mobile-m", "Standard mobile", 390, 844, "mobile", 3),
    "mobile-l": size("mobile-l", "Large mobile", 430, 932, "mobile", 3),
    "tablet-p": size("tablet-p", "Tablet portrait", 768, 1024, "tablet", 2),
    "tablet-l": size("tablet-l", "Tablet landscape", 1024, 768, "tablet", 2),
    laptop: size("laptop", "Laptop", 1280, 800, "desktop", 1),
    "desktop-1440": size("desktop-1440", "Large desktop", 1440, 900, "desktop", 1),
    wide: size("wide", "Wide desktop", 1920, 1080, "desktop", 1),
    "phone-375": { id: "phone-375", label: "Phone", description: "A phone-sized screen (375 × 812) with touch and a mobile browser.", browser: "chromium", device: "Pixel 7", viewport: { width: 375, height: 812 }, emulation: { isMobile: true, hasTouch: true, deviceScaleFactor: 2.625 } },
    "tablet-768": { id: "tablet-768", label: "Tablet", description: "A tablet-sized screen (768 × 1024) with touch.", browser: "chromium", device: "Galaxy Tab S4", viewport: { width: 768, height: 1024 }, emulation: { isMobile: true, hasTouch: true, deviceScaleFactor: 2.25 } },
    dark: { id: "dark", label: "Dark mode", description: "Chrome on a desktop screen, with the computer set to dark mode.", browser: "chromium", device: "Desktop Chrome", viewport: { width: 1280, height: 800 }, use: { colorScheme: "dark" } },
    locale: { id: "locale", label: "Another language and time zone", description: "Chrome on a desktop screen in German (de-DE), in the New Zealand time zone (about 12 hours ahead of London).", browser: "chromium", device: "Desktop Chrome", viewport: { width: 1280, height: 800 }, use: { locale: "de-DE", timezoneId: "Pacific/Auckland" } },
    "high-contrast": { id: "high-contrast", label: "High contrast", description: "Chrome on a desktop screen with forced colours and more contrast, as people with low vision set it.", browser: "chromium", device: "Desktop Chrome", viewport: { width: 1280, height: 800 }, use: { forcedColors: "active", contrast: "more" } },
    "reduced-motion": { id: "reduced-motion", label: "Reduced motion", description: "Chrome on a desktop screen, with the computer asking for less animation.", browser: "chromium", device: "Desktop Chrome", viewport: { width: 1280, height: 800 }, use: { reducedMotion: "reduce" } },
    "no-js": { id: "no-js", label: "JavaScript off", description: "Chrome on a desktop screen with JavaScript turned off. Only tests that open pages and read them are repeated here.", browser: "chromium", device: "Desktop Chrome", viewport: { width: 1280, height: 800 }, use: { javaScriptEnabled: false } },
};

/** Checks a page with JavaScript off can still answer: reading what it shows. */
const READING_CHECKS = new Set(["visible", "hidden", "text", "count", "url", "title"]);

/** Whether a test that is repeated at all fits this variant too (JavaScript off: content pages only). */
export function variantFits(v: RunVariantId, spec: TestSpec): { fits: true } | { fits: false; reason: string } {
    // A visual check is repeated on the Responsive UI agent's sizes only (variantEligibility `pictures`).
    if (isVisualCheck(spec) && !isSizeVariant(v)) return { fits: false, reason: VISUAL_NOT_REPEATED };
    if (isSizeVariant(v) && !SCRIPT_SIZE_IDS.includes(v)) return { fits: false, reason: SIZE_NOT_SCRIPTED };
    if (v !== "no-js") return { fits: true };
    const reading = spec.steps.every((s) => s.action === "navigate" || (s.action === "assert" && READING_CHECKS.has(s.check)));
    return reading ? { fits: true } : { fits: false, reason: "With JavaScript off only tests that open pages and read them are repeated; this one acts on the page." };
}

export const variantLabel = (v: string): string => (v in VARIANTS ? VARIANTS[v as VariantId].label : v);

/** Keep the requested variants that exist, once each, in the canonical order. */
export function normalizeVariants(requested: readonly string[] | undefined): ExtraVariantId[] {
    return EXTRA_VARIANT_IDS.filter((v) => requested?.includes(v));
}

// ── Which browsers this machine has ─────────────────────────────────────────

export type BrowserAvailability = Record<BrowserName, boolean>;
/** Injectable so tests (and other hosts) can say "WebKit is not installed here" without uninstalling it. */
export type DetectBrowsers = () => BrowserAvailability;

/**
 * Whether each browser this process would launch is there (preflight/browser.ts browserReady): for Chromium the runner's chosen Chrome or
 * Edge when it has one, else Playwright's headless shell or full Chromium, as the launch will use. A file test of Playwright's own Chromium
 * said "not installed" on runners that use the computer's Chrome (ROOT-CAUSE.md). INSTALLED_BROWSERS_OVERRIDE (comma list, e.g.
 * "chromium,firefox") replaces the check: the platform's tests use it to simulate a machine like the Docker image, which only has Chromium.
 */
export const detectBrowsers = (headless = true): BrowserAvailability => {
    const override = process.env.INSTALLED_BROWSERS_OVERRIDE;
    if (override !== undefined && override.trim() !== "") {
        const listed = override.split(",").map((s) => s.trim().toLowerCase());
        return { chromium: listed.includes("chromium"), firefox: listed.includes("firefox"), webkit: listed.includes("webkit") };
    }
    const ready = (engine: BrowserName, choice?: { channel?: string; executablePath?: string }) => {
        try {
            return browserReady(engine, choice, headless);
        } catch {
            return false;
        }
    };
    return { chromium: ready("chromium", chromiumChoice()), firefox: ready("firefox"), webkit: ready("webkit") };
};

export function variantAvailability(v: VariantId, browsers: BrowserAvailability): { available: boolean; reason?: string } {
    const def = VARIANTS[v];
    return browsers[def.browser] ? { available: true } : { available: false, reason: `${browserName(def.browser)} isn't available on the computer that runs this agent, so this check couldn't run.` };
}
const browserName = (b: BrowserName) => ({ chromium: "Chromium", firefox: "Firefox", webkit: "Safari's engine (WebKit)" })[b];

/** The variants as the UI needs them: what they are, and whether they can run here. */
export function publicVariants(browsers: BrowserAvailability) {
    return EXTRA_VARIANT_IDS.map((id) => ({ id, label: VARIANTS[id].label, description: VARIANTS[id].description, browser: VARIANTS[id].browser, ...variantAvailability(id, browsers) }));
}

// ── Which tests are re-run ──────────────────────────────────────────────────

const VISUAL_NOT_REPEATED = "Visual comparisons use one approved screenshot per browser and screen size, so they aren't repeated.";
const SIZE_NOT_SCRIPTED = "Tests are repeated on one phone and one tablet size; this size is checked by the page layout checks instead.";
const isVisualCheck = (spec: TestSpec) => spec.type === "visual" || hasScreenshotStep(spec);

/**
 * Only a validated, browser-dependent web test is worth repeating on another browser or screen size. `pictures` (a run on the Responsive
 * UI agent's sizes): a visual check is repeated too, whatever its desktop result, to picture its page at each size.
 */
export function variantEligibility(spec: TestSpec, validationStatus: string, opts: { pictures?: boolean } = {}): { eligible: true } | { eligible: false; reason: string } {
    if (spec.kind !== "web") return { eligible: false, reason: "Only web tests depend on the browser." };
    if (opts.pictures && isVisualCheck(spec)) return { eligible: true };
    if (validationStatus !== "VALIDATED") return { eligible: false, reason: "It hasn't passed in the main run yet, so there is nothing to compare." };
    if (spec.type === "accessibility" || spec.steps.some((s) => s.action === "assert" && s.check === "a11y")) return { eligible: false, reason: "Accessibility audits are checked once, in the main run." };
    if (isVisualCheck(spec)) return { eligible: false, reason: VISUAL_NOT_REPEATED };
    // Timed alone in the main run; re-runs beside other variants would only measure the crowd.
    if (isTimingSpec(spec)) return { eligible: false, reason: "Speed checks are measured once, in the main run." };
    if (spec.type === "security" || spec.tags.some((t) => /^(health|security)$/i.test(t))) return { eligible: false, reason: "Security and health checks don't depend on the browser." };
    return { eligible: true };
}

// ── Reading a variant run ───────────────────────────────────────────────────

export type CompatStatus = "passed" | "failed" | "unavailable" | "skipped";


/** Passed, failed, or "could not run here" - the last must never be reported as a failure of the application. */
export function classifyVariantRun(run: ScriptRun, variant: VariantId): { status: CompatStatus; reason?: string } {
    if (run.status === "passed") return { status: "passed" };
    const label = VARIANTS[variant].label;
    if (run.status === "error") return { status: "unavailable", reason: `${label} couldn't run this check: ${firstLine(run.error) || "the run produced no result"}` };
    if (run.steps.length === 0 && BROWSER_START_FAILED.test(run.error ?? "")) return { status: "unavailable", reason: `${label} couldn't be started on this computer: ${firstLine(run.error)}` };
    return { status: "failed", reason: failureReason(run) };
}

const firstLine = (s: string | undefined) => (s ?? "").replace(ANSI, "").split("\n").find((l) => l.trim())?.trim().slice(0, 300) ?? "";

function failureReason(run: ScriptRun): string {
    const step = run.steps.find((s) => s.status === "failed");
    return `${step ? `${step.title} - ` : ""}${firstLine(step?.error ?? run.error) || run.status}`.slice(0, 400);
}

/** The tests a level's own condition runs take (levels.ts conditionVariants): the key ones, critical and high priority. */
export const isKeyTest = (spec: TestSpec): boolean => spec.priority === "critical" || spec.priority === "high";

// ── Running the variants ────────────────────────────────────────────────────

export interface VariantTest {
    handle: TestHandle;
    spec: TestSpec;
    /** The test's own (base) validation status. Only VALIDATED tests are compared. */
    validationStatus: string;
    /** The stored script version the runs belong to, when known. */
    scriptId?: string | null;
    /** A hand-written test: its script is run as it is (never rendered from the spec). */
    custom?: { filename: string; content: string };
}

export interface VariantRecord {
    variant: RunVariantId;
    status: CompatStatus;
    reason?: string;
    /** The real Playwright result (absent for skipped / unavailable). */
    run?: ScriptRun;
}

export interface VariantDeps {
    scratchDir: string;
    /** Only the web part is used (base URL, credentials, headless). */
    env: RunEnv;
    render: RenderContext;
    workers: number;
    /** Where the scripts run. Default: the job's executor (`ctx.executor`), else this machine. */
    executor?: ScriptExecutor;
    detect?: DetectBrowsers;
    /** Shared helper modules the hand-written tests import (./helpers/<name>). */
    helpers?: Array<{ name: string; content: string }>;
    /** Where the results go; the platform stores each as an execution row tagged with its variant. */
    sink: Pick<GenerationSink, "counters"> & { recordVariant?: GenerationSink["recordVariant"] };
}

export interface VariantSummary {
    /** Tests that were really run on at least one variant (or would have been, had it been available). */
    checked: number;
    /** Tests that pass on desktop Chrome but failed on at least one variant: the compatibility findings. */
    differing: string[];
    /** Tests that passed everywhere they ran, with nothing unavailable. */
    clean: number;
    cells: Record<CompatStatus, number>;
    unavailable: Array<{ variant: RunVariantId; reason: string }>;
}

/**
 * Re-run the eligible tests on each requested variant and record every result. Ineligible web tests get a
 * "skipped" record with the reason so the compatibility view explains the gap instead of leaving it blank.
 */
export async function runVariantChecks(ctx: EngineContext, deps: VariantDeps, tests: VariantTest[], requested: readonly string[]): Promise<VariantSummary> {
    const variants: RunVariantId[] = [...normalizeVariants(requested), ...SIZE_VARIANT_IDS.filter((v) => requested.includes(v))];
    const pictures = variants.some(isSizeVariant);
    const summary: VariantSummary = { checked: 0, differing: [], clean: 0, cells: { passed: 0, failed: 0, unavailable: 0, skipped: 0 }, unavailable: [] };
    const startedAt = new Date().toISOString();
    const record = async (t: VariantTest, r: VariantRecord) => {
        summary.cells[r.status]++;
        await deps.sink.recordVariant?.(t.handle, t.scriptId ?? null, r, startedAt);
        ctx.emit({
            stage: "validation",
            kind: `variant_${r.status}`,
            level: r.status === "failed" ? "warn" : "info",
            message: `${t.spec.testId} on ${variantLabel(r.variant)}: ${r.status === "passed" ? "passed" : r.status}${r.reason ? ` (${r.reason.slice(0, 200)})` : ""}`,
            data: { testId: t.spec.testId, variant: r.variant, status: r.status },
        });
    };

    const eligible: VariantTest[] = [];
    for (const t of tests) {
        if (t.spec.kind !== "web") continue; // an API test has no browser; no row, no noise
        const e = variantEligibility(t.spec, t.validationStatus, { pictures });
        if (e.eligible) eligible.push(t);
        else for (const v of variants) await record(t, { variant: v, status: "skipped", reason: e.reason });
    }
    if (variants.length === 0 || eligible.length === 0) return summary;

    const browsers = deps.detect ? deps.detect() : detectBrowsers(deps.env.headless !== false);
    const runnable: RunVariantId[] = [];
    for (const v of variants) {
        const a = variantAvailability(v, browsers);
        if (a.available) {
            runnable.push(v);
            continue;
        }
        summary.unavailable.push({ variant: v, reason: a.reason! });
        for (const t of eligible) await record(t, { variant: v, status: "unavailable", reason: a.reason });
    }

    const perTest = new Map<string, CompatStatus[]>(eligible.map((t) => [t.spec.testId, []]));
    for (const t of eligible) for (let i = 0; i < summary.unavailable.length; i++) perTest.get(t.spec.testId)!.push("unavailable");

    if (runnable.length) {
        throwIfAborted(ctx.signal);
        ctx.emit({ stage: "validation", kind: "variants_started", message: `Checking ${eligible.length} test(s) on ${runnable.map(variantLabel).join(", ")}` });
        const script = (t: VariantTest) => {
            if (t.custom) return { testId: t.spec.testId, filename: t.custom.filename, content: withFreshRunTag(t.custom.content, runTagOf(t.spec), makeRunTag()), custom: true };
            // A test that makes records types a run tag of its own on each variant: the main run's (or the stored one) would meet "already exists".
            const s = renderWithAdapter(t.spec, "playwright", runTagOf(t.spec) ? { ...deps.render, runTag: makeRunTag() } : deps.render);
            return { testId: t.spec.testId, filename: s.filename, content: s.content };
        };
        // Variants that take the same tests run together, one Playwright project each (JavaScript off takes only content-page tests).
        const groups = new Map<string, { tests: VariantTest[]; variants: RunVariantId[] }>();
        for (const v of runnable) {
            const tests = eligible.filter((t) => variantFits(v, t.spec).fits);
            const key = tests.map((t) => t.spec.testId).join("|");
            if (!tests.length) continue;
            const g = groups.get(key) ?? { tests, variants: [] };
            g.variants.push(v);
            groups.set(key, g);
        }
        const byKey = new Map<string, ScriptRun>();
        const project = (v: RunVariantId): RunnerProject => ({ name: v, device: VARIANTS[v].device, viewport: VARIANTS[v].viewport, ...(VARIANTS[v].use ? { use: VARIANTS[v].use } : {}) });
        // Firefox and WebKit are heavy: never more than two at once on a small machine.
        const workers = Math.max(1, Math.min(deps.workers, 2));
        const runOn = async (tests: VariantTest[], variants: RunVariantId[]) => {
            const runs = await (deps.executor ?? ctx.executor ?? localExecutor).execute("playwright", { scratchDir: deps.scratchDir, scripts: tests.map(script), ...(deps.helpers?.length && tests.some((t) => t.custom) ? { helpers: deps.helpers } : {}) }, { run: deps.env }, { workers, signal: ctx.signal, projects: variants.map(project) });
            for (const r of runs) byKey.set(`${r.testId}|${r.variant}`, r);
        };
        for (const g of groups.values()) {
            // Tests that sign in as one account never run at the same time (./lanes.ts), on one browser or two: with such a test in the
            // group, each variant runs on its own, in rounds of at most one test per account.
            const lanes = g.tests.map((t) => testAccountLane(t));
            // A visual check writes its picture under one name whatever the size: two sizes in one run would compare with each other's.
            // A test that makes records too: one script per variant, so each types its own run tag.
            const apart = g.variants.length > 1 && g.tests.some((t) => isVisualCheck(t.spec) || runTagOf(t.spec));
            if (!apart && (lanes.every((l) => l === undefined) || (g.variants.length === 1 && !sharedLaneCount(lanes)))) await runOn(g.tests, g.variants);
            else for (const v of g.variants) for (const round of laneRounds(lanes, workers)) await runOn(round.map((i) => g.tests[i]!), [v]);
        }
        for (const t of eligible) {
            for (const v of runnable) {
                const fit = variantFits(v, t.spec);
                if (!fit.fits) {
                    await record(t, { variant: v, status: "skipped", reason: fit.reason });
                    continue;
                }
                const run = byKey.get(`${t.spec.testId}|${v}`);
                const c: { status: CompatStatus; reason?: string } = run ? classifyVariantRun(run, v) : { status: "unavailable", reason: `${variantLabel(v)} returned no result for this test.` };
                perTest.get(t.spec.testId)!.push(c.status);
                await record(t, { variant: v, status: c.status, reason: c.reason, run });
            }
        }
    }

    summary.checked = eligible.length;
    for (const t of eligible) {
        const s = perTest.get(t.spec.testId)!;
        if (s.includes("failed")) summary.differing.push(t.spec.testId);
        else if (s.every((x) => x === "passed")) summary.clean++;
    }
    await deps.sink.counters({ variantChecks: summary.cells.passed + summary.cells.failed, variantFailures: summary.cells.failed });
    ctx.emit({
        stage: "validation",
        kind: "variants_done",
        level: summary.differing.length ? "warn" : "info",
        message: `Browser and screen-size checks: ${summary.cells.passed} passed, ${summary.cells.failed} failed, ${summary.cells.unavailable} could not run, ${summary.cells.skipped} skipped${summary.differing.length ? `; ${summary.differing.length} test(s) behave differently from desktop Chrome` : ""}`,
        data: { ...summary.cells },
    });
    return summary;
}

// ── Job mode "variants": compatibility checks only, no re-validation ────────

export interface VariantsJobRequest {
    url: string;
    credentials?: { username?: string; password?: string; totpSecret?: string };
    /** Named test accounts, for tests that sign in as one of them (signed-in speed checks). */
    roles?: RunEnv["roles"];
    /** The project's test data sets, for tests that name one (rendered once per row). */
    dataSets?: RenderContext["dataSets"];
    /** Shared helper modules the hand-written tests import. */
    helpers?: Array<{ name: string; content: string }>;
}

/**
 * The job that runs when someone asks "check these tests on other browsers". The base status of every test is
 * left exactly as it was; only compatibility results are added.
 */
export async function runVariantsJob(ctx: EngineContext, req: VariantsJobRequest, tests: VariantTest[], variants: readonly string[], sink: GenerationSink, detect?: DetectBrowsers): Promise<GenerationSummary> {
    const summary: GenerationSummary = { model: null, testsGenerated: 0, testsValidated: 0, testsFailedValidation: 0, testsNeedingReview: 0, errors: [] };
    for (const [status, phase] of [["DISCOVERING", "discovery"], ["ANALYZING", "understanding"], ["PLANNING", "planning"], ["GENERATING", "generation"]] as const) await sink.phase(status, phase, "skipped");
    await sink.phase("VALIDATING", "validation", "running");
    const origin = new URL(req.url).origin;
    // The authenticator secret too: a test that types {{credentials.totp}} needs it on every browser, as in its main run.
    const creds = req.credentials?.username && req.credentials.password ? { username: req.credentials.username, password: req.credentials.password, ...(req.credentials.totpSecret ? { totpSecret: req.credentials.totpSecret } : {}) } : undefined;
    const result = await runVariantChecks(
        ctx,
        { scratchDir: ctx.config.scratchDir, env: { baseUrl: origin, credentials: creds, roles: req.roles, headless: ctx.config.HEADLESS }, render: { baseUrl: origin, ...(req.dataSets ? { dataSets: req.dataSets } : {}) }, workers: ctx.config.CONCURRENCY, detect, sink, ...(req.helpers?.length ? { helpers: req.helpers } : {}) },
        tests,
        variants,
    );
    // "Generated" = tests that were compared; "validated" = those that behaved the same everywhere they ran;
    // "needing review" = the ones that differ. No test's own validation status is touched.
    summary.testsGenerated = result.checked;
    summary.testsValidated = result.clean;
    summary.testsNeedingReview = result.differing.length;
    for (const u of result.unavailable) summary.errors.push(u.reason);
    if (result.checked === 0) summary.errors.push("None of the selected tests can be checked on other browsers.");
    await sink.counters({ testsGenerated: summary.testsGenerated, testsValidated: summary.testsValidated, testsNeedingReview: summary.testsNeedingReview });
    await sink.phase("VALIDATING", "validation", "done");
    throwIfAborted(ctx.signal);
    return summary;
}
