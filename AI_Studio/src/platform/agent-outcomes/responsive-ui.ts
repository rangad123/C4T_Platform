/**
 * The Responsive UI Testing Agent's outcome (SPEC §3), read from what its runs saved:
 *
 *   grid    page × screen size. Desktop comes from its visual checks (test meta `visual`: a picture compared with the approved one); the
 *           other sizes and browsers from the repeats its runs recorded (variants-store.ts, executions tagged with their variant). Each
 *           cell has its result and the picture kept for it: the run's own screenshot, the approved baseline, or the new picture and its
 *           difference when the page changed. On the agent's own sizes (variants.ts SIZE_VARIANT_IDS) its visual checks are repeated and
 *           each keeps its picture ("pictured": nothing approved to compare with at that size); another repeat keeps one only when it failed.
 *   issues  layout issues: a desktop change once it is verified (Phase 5 lifecycle), and a page that passes on desktop but fails on
 *           another size or browser, with its evidence (the repeat is a real run; Phase 5 does not verify repeats).
 *   checks  the responsive engine's own results (PF3: `responsive-report` artifacts, src/engine/responsive): which pages ran at which
 *           sizes, which could not and why, and its layout findings (title, page, exact size, observed/expected/actual, steps, screenshots,
 *           severity, impact, confidence, remediation). A page × size it tested joins the grid as "checked" or "problems"; one it could not
 *           test as "could-not-run" with the reason. An infrastructure problem is never a finding.
 *   notStarted  runs a preflight check stopped before anything ran (engine/preflight PREFLIGHT_BLOCKED): an environment or settings
 *           problem with its remedy, never an app result and never "no problems".
 *
 * Only sizes and pages that really ran count as tested (`testedSizes`, `testedPages`); the headline counts those only.
 *
 * Nothing of another agent: only visual checks, the tests its runs repeated on other sizes, and its own responsive reports are read.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { STATE_LABEL } from "../../engine/findings/lifecycle.js";
import { SEVERITIES, type Severity } from "../../engine/validation/severity.js";
import { SIGN_IN_STEP_PREFIX } from "../../engine/identity/signed-in.js";
import { firstBlocker, isPreflightBlocked, preflightWhy, type PreflightItem } from "../../engine/preflight/types.js";
import { CONDITION_VARIANT_IDS, isSizeVariant, VARIANT_IDS, VARIANTS, type VariantId } from "../../engine/validation/variants.js";
import type { TestSpec } from "../../engine/spec/schema.js";
import { redactText } from "../../shared/redact-text.js";
import type { Platform } from "../bootstrap.js";
import { CandidateFindingStore } from "../findings/candidate-finding-store.js";
import type { Row } from "../db/db.js";
import type { JobRow, TestRow } from "../repo.js";
import { findingsOfTests, testsOfRuns, VERIFIED_STATES } from "./security.js";
import { counted, type AgentOutcomeModule } from "./types.js";

export type CellStatus = "same" | "changed" | "pictured" | "passed" | "failed" | "checked" | "problems" | "could-not-run" | "not-checked" | "not-run";

export interface Viewport {
    id: string;
    label: string;
    width: number;
    height: number;
    /** Device emulation, when the responsive engine says (a phone or tablet size: touch, mobile, pixel density). */
    isMobile?: boolean;
    hasTouch?: boolean;
    deviceScaleFactor?: number;
}

/** A cell's result says something about the page at that size (it ran); the other results say why nothing is known. */
export const RAN: ReadonlySet<CellStatus> = new Set(["same", "changed", "pictured", "passed", "failed", "checked", "problems"]);

export const RESPONSIVE_KINDS = ["overflow-x", "offscreen", "overlap", "clipped-text", "nav-broken", "media-overflow", "image-scaling", "fixed-covers", "modal-overflow", "form-unusable", "table-breaks", "tap-target", "hidden-content", "breakpoint-transition", "small-text", "meta-viewport", "script-error"] as const;
export type ResponsiveKind = (typeof RESPONSIVE_KINDS)[number];

/** One screenshot of a finding, resolved to its kept file (GET /api/artifacts/:id), with the size and step it was taken at. */
export interface FindingShot {
    artifactId: string;
    viewport: string;
    /** The reproduction step it shows (1-based), when the file name says (`…step-<n>.jpg`); else the state after the last step. */
    step: number | null;
}

/** A layout finding of the responsive engine (CONTRACT.md §7 ResponsiveFinding), from one run, its screenshots resolved. */
export interface ResponsiveFindingRow {
    id: string;
    jobId: string;
    title: string;
    path: string;
    viewport: { id: string; width: number; height: number };
    /** The other sizes the same defect shows at (same page, kind and element). */
    alsoAt: Array<{ id: string; width: number; height: number }>;
    /** Other pages where the same element shows the same defect (a shared header), with the size ids there. */
    alsoOn: Array<{ path: string; viewports: string[] }>;
    kind: ResponsiveKind;
    observed: string;
    expected: string;
    actual: string;
    steps: string[];
    severity: "critical" | "high" | "medium" | "low";
    impact: string;
    confidence: "high" | "medium" | "low";
    remediation: string;
    selector: string | null;
    /** The screenshots that exist; a named file that was not kept is counted in `missingShots`, never invented. */
    shots: FindingShot[];
    missingShots: number;
    /** A person marked it "not a bug" (on this or an earlier run): the note saying so; listed, never counted. Null otherwise. */
    dismissed: string | null;
}

/** A run that did not start: a check before the run found something missing. Nothing was tested and no AI was used. */
export interface NotStarted {
    jobId: string;
    reason: string;
    remediation: string | null;
    /** Who must act: "user" (their settings or inputs) or "platform" (the computer that runs the agent). */
    blockedBy: "user" | "platform";
}

export interface GridCell {
    status: CellStatus;
    testKey: string;
    /** A desktop change's stored finding severity, when it has one (candidate_findings.severity). */
    severity?: Severity;
    /** Why it changed, failed, could not run or was not checked, in the run's words. */
    reason: string | null;
    /** The picture kept for this cell (GET /api/artifacts/:id), or null when none was kept. */
    shot: string | null;
    /** The difference from the approved picture, for a page that changed. */
    diff: string | null;
    /** A desktop change's finding: its state in words, `verified` when it is a layout issue. */
    finding: { id: string; label: string; verified: boolean } | null;
    /** The run of a layout-check cell (the responsive engine's report); absent on a test's cell. */
    jobId?: string;
}

export interface GridRow {
    path: string;
    /** Measured with the run's saved sign-in (a page behind the sign-in). */
    signedIn?: boolean;
    /** By viewport id; a size its runs did not try for this page has no cell. */
    cells: Record<string, GridCell>;
}

export interface LayoutIssue {
    path: string;
    viewport: string;
    kind: "changed" | "fails";
    testKey: string;
    reason: string | null;
    /** The evidence pictures: the new picture and its difference, or the failed repeat's screenshot. */
    shots: string[];
    finding: { id: string; label: string } | null;
}

export interface ResponsiveOutcome {
    runs: number;
    viewports: Viewport[];
    pages: GridRow[];
    issues: LayoutIssue[];
    /** The responsive engine's layout findings, newest run per page and size. */
    findings: ResponsiveFindingRow[];
    /** Runs that did not start (preflight), newest first. */
    notStarted: NotStarted[];
    /** The engine's own words on what it did not cover (signed-in pages not measured, breakpoints probed on some pages only), per run. */
    coverageNotes?: Array<{ jobId: string; text: string }>;
}

/** A result that judges the page at that size: compared with an approved picture, passed or failed, layout measured. Not "pictured". */
export const JUDGED: ReadonlySet<CellStatus> = new Set(["same", "changed", "passed", "failed", "checked", "problems"]);
/** The sizes at which at least one page was judged: what the headline may say the pages were checked on. */
export const judgedSizes = (o: { viewports: readonly Viewport[]; pages: readonly GridRow[] }): Viewport[] => o.viewports.filter((v) => o.pages.some((p) => p.cells[v.id] && JUDGED.has(p.cells[v.id]!.status)));
/** The sizes at which at least one page really ran: what the report and headline may call tested. */
export const testedSizes = (o: { viewports: readonly Viewport[]; pages: readonly GridRow[] }): Viewport[] => o.viewports.filter((v) => o.pages.some((p) => p.cells[v.id] && RAN.has(p.cells[v.id]!.status)));
/** The pages that really ran at one size at least. */
export const testedPages = (o: { pages: readonly GridRow[] }): GridRow[] => o.pages.filter((p) => Object.values(p.cells).some((c) => RAN.has(c.status)));

/** The blocking item of a stored preflight result (progress_json.preflight, CONTRACT.md §3), loosely read. */
function notStartedOf(j: JobRow): NotStarted | undefined {
    if (!isPreflightBlocked(j.error)) return undefined;
    const pre = (j.progress as { preflight?: { blockedBy?: unknown; items?: unknown } } | undefined)?.preflight;
    const items = Array.isArray(pre?.items) ? (pre!.items as Array<Partial<PreflightItem> & Pick<PreflightItem, "level" | "result">>) : [];
    const bad = firstBlocker(items);
    const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? redactText(v.trim(), max) : null);
    return {
        jobId: j.id,
        reason: text(bad?.reason, 400) ?? text(preflightWhy(j.error!), 400) ?? "A check before the run found something missing.",
        remediation: text(bad?.remediation, 400),
        blockedBy: pre?.blockedBy === "user" || bad?.owner === "user" ? "user" : "platform",
    };
}

// ── the responsive engine's reports (PF3 → PF4 contract) ─────────────────────────────────────────────────────────────────────
const short = (max: number) => z.string().transform((s) => redactText(s, max));
const ReportSchema = z.object({
    version: z.literal(1),
    viewports: z.array(z.object({ id: z.string().min(1).max(60), label: z.string().max(80), width: z.number().int().positive(), height: z.number().int().positive(), isMobile: z.boolean().optional(), hasTouch: z.boolean().optional(), deviceScaleFactor: z.number().positive().optional() })).max(40),
    pages: z.array(z.object({ path: z.string().min(1).max(500), tested: z.array(z.string()).max(40), notTested: z.array(z.object({ viewport: z.string(), reason: short(400) })).max(40), shots: z.record(z.string(), z.string().max(300)).optional(), signedIn: z.boolean().optional() })).max(500),
    coverageNotes: z.array(short(400)).max(20).optional(),
    findings: z.array(z.unknown()).max(1000),
    /** `pages`: whose breakpoint edges the run probed (older reports do not say). */
    breakpoints: z.object({ pages: z.array(z.string().max(500)).max(500).optional() }).optional(),
});
/** A finding at a breakpoint edge (engine/responsive/index.ts probeEdge) has a viewport id of its own, `edge-<width>`, not a screen size. */
const atEdge = (f: { viewport: { id: string } }) => f.viewport.id.startsWith("edge-");
const FindingSchema = z.object({
    id: z.string().min(1).max(200),
    title: short(200),
    path: z.string().min(1).max(500),
    viewport: z.object({ id: z.string(), width: z.number().int().positive(), height: z.number().int().positive() }),
    /** The other sizes where the same defect (page, kind, element) shows; `viewport` is the smallest. */
    alsoAt: z.array(z.object({ id: z.string(), width: z.number().int().positive(), height: z.number().int().positive() })).max(40).optional(),
    alsoOn: z.array(z.object({ path: z.string().min(1).max(500), viewports: z.array(z.string().max(60)).max(40) })).max(500).optional(),
    kind: z.enum(RESPONSIVE_KINDS),
    observed: short(800),
    expected: short(600),
    actual: short(800),
    steps: z.array(short(300)).max(30),
    evidence: z.array(z.string().max(300)).max(20),
    severity: z.enum(["critical", "high", "medium", "low"]),
    impact: short(600),
    confidence: z.enum(["high", "medium", "low"]),
    remediation: short(600),
    selector: short(300).optional(),
});
type EngineReport = Omit<z.infer<typeof ReportSchema>, "findings"> & { findings: Array<z.infer<typeof FindingSchema>> };

/** Every responsive report of one run, merged (a run may save several, one per batch of pages); unreadable ones are skipped. */
async function reportsOf(p: Platform, jobId: string): Promise<EngineReport | undefined> {
    const rows = p.repo.db.all<{ path: string }>(`SELECT path FROM artifacts WHERE job_id = ? AND kind = 'responsive-report' AND pruned_at IS NULL ORDER BY created_at, ${p.repo.db.dialect.insertionOrder()}`, jobId);
    let out: EngineReport | undefined;
    for (const r of rows) {
        let parsed: z.infer<typeof ReportSchema>;
        try {
            const got = ReportSchema.safeParse(JSON.parse((await p.store.getBytes(r.path)).toString("utf8")));
            if (!got.success) continue;
            parsed = got.data;
        } catch {
            continue;
        }
        // A finding that does not hold every field is left out, never shown half.
        const findings = parsed.findings.flatMap((f) => {
            const ok = FindingSchema.safeParse(f);
            return ok.success ? [ok.data] : [];
        });
        out = out
            ? { ...out, viewports: [...out.viewports, ...parsed.viewports], pages: [...out.pages, ...parsed.pages], findings: [...out.findings, ...findings], coverageNotes: [...(out.coverageNotes ?? []), ...(parsed.coverageNotes ?? [])], breakpoints: { pages: [...(out.breakpoints?.pages ?? []), ...(parsed.breakpoints?.pages ?? [])] } }
            : { ...parsed, findings };
    }
    return out;
}

/**
 * "Not a bug" for a layout finding is kept as a candidate finding in state not_a_bug (no test), so it holds across runs: one per page, kind
 * and element (the title when there is no element). Its source marks it as a layout dismissal.
 */
export const LAYOUT_SOURCE = "responsive-layout";
export const layoutFingerprint = (f: { path: string; kind: string; selector?: string | null; title: string }): string =>
    createHash("sha256").update(`responsive|${f.path}|${f.kind}|${f.selector ?? f.title}`).digest("hex");

/** The project's layout dismissals: fingerprint → the note shown with the finding. */
async function layoutDismissals(p: Platform, projectId: string): Promise<Map<string, string>> {
    const store = new CandidateFindingStore(p.sql);
    const out = new Map<string, string>();
    for (const f of await store.inStates(projectId, ["not_a_bug"])) {
        if (f.testId || f.finding.expected.source !== LAYOUT_SOURCE) continue;
        const why = (await store.history(projectId, f.id)).filter((e) => e.to === "not_a_bug").at(-1)?.reason;
        out.set(f.fingerprint, `A person marked this not a bug${why ? `: ${why}` : "."}`);
    }
    return out;
}

/** One layout finding as its run's report holds it (`<jobId>:<RSP id>`, the outcome row's id); undefined when the project has no such run or finding. */
export async function layoutFindingOf(p: Platform, projectId: string, rowId: string): Promise<z.infer<typeof FindingSchema> | undefined> {
    const at = rowId.lastIndexOf(":");
    if (at <= 0) return undefined;
    const job = p.repo.getJob(rowId.slice(0, at));
    if (!job || job.projectId !== projectId) return undefined;
    return (await reportsOf(p, job.id))?.findings.find((f) => f.id === rowId.slice(at + 1));
}

/** A screenshot named by the engine (its artifact id, or its file name in the run's folder) → the kept file; undefined when not kept. */
function shotResolver(p: Platform, jobId: string): (ref: string) => string | undefined {
    const arts = p.repo.listArtifacts({ jobId }).filter((a) => a.kind === "screenshot" && !a.pruned_at);
    const byId = new Set(arts.map((a) => String(a.id)));
    const byName = new Map(arts.map((a) => [path.posix.basename(String(a.path)), String(a.id)]));
    return (ref) => (byId.has(ref) ? ref : byName.get(path.posix.basename(ref)));
}
/** PF3 names a screenshot `<route-slug>__<viewportId>-<w>x<h>__step<N>.jpg`: N is the 1-based step of the finding (0: the settled page). */
const shotName = (name: string): { viewport: string | null; step: number | null } => {
    const m = /__([a-z0-9-]+)-\d+x\d+__step(\d+)\.jpe?g$/i.exec(name);
    return m ? { viewport: m[1]!, step: Number(m[2]) || null } : { viewport: null, step: null };
};
/** The size of the visual checks' "desktop" column (chromium-desktop, 1280×800). */
const isDesktopSize = (v: { width: number; height: number }) => v.width === DESKTOP.width && v.height === DESKTOP.height;
/**
 * The grid column of an engine size. The visual checks' "desktop" column is 1280×800 (chromium-desktop): an engine size of that size
 * (Laptop) is that column, not a second one (MM-LIVE B6); one that reuses the id "desktop" at another size gets its own column, so two
 * sizes never share one and one size never has two.
 */
const gridKey = (v: { id: string; width: number; height: number }) => (isDesktopSize(v) ? "desktop" : v.id === "desktop" ? `desktop-${v.width}` : v.id);

const DESKTOP: Viewport = { id: "desktop", label: "Desktop", width: VARIANTS["chromium-desktop"].viewport.width, height: VARIANTS["chromium-desktop"].viewport.height };
// "desktop" is the visual checks' own column; a variant of that name (none re-runs scripts there today) would share it, so it is left out.
// A screen size equal to the desktop column's (Laptop) is that column too; its script repeats (none re-run there today) are left out.
const VIEWPORT_IDS = VARIANT_IDS.filter((v) => v !== "chromium-desktop" && (v as string) !== "desktop" && !(CONDITION_VARIANT_IDS as readonly string[]).includes(v) && !(isSizeVariant(v) && isDesktopSize(VARIANTS[v].viewport)));

const isVisual = (t: TestRow) => t.generationMeta?.visual === true || t.spec.type === "visual";

/** The page a test looks at: a visual check's last opened address (after any sign-in), another test's first. */
function pageOf(t: TestRow): string {
    const opened = t.spec.steps.filter((s): s is Extract<TestSpec["steps"][number], { action: "navigate" }> => s.action === "navigate");
    const url = (isVisual(t) ? opened.at(-1) : opened[0])?.url ?? "/";
    try {
        return new URL(url, "http://page.invalid").pathname;
    } catch {
        return url;
    }
}

/**
 * Worst first: a cell shows the worst result of the tests at that page. "Not checked" (a test not repeated at this size) is last: it says
 * nothing about the size, so it never hides what the layout checks measured there.
 */
const RANK: CellStatus[] = ["problems", "changed", "failed", "could-not-run", "not-run", "checked", "passed", "pictured", "same", "not-checked"];
const VARIANT_STATUS: Record<string, CellStatus> = { passed: "passed", failed: "failed", unavailable: "could-not-run", skipped: "not-checked" };

async function responsiveOutcome(p: Platform, projectId: string, jobs: readonly JobRow[]): Promise<ResponsiveOutcome> {
    const db = p.repo.db;
    const runIds = jobs.map((j) => j.id);
    const execs = runIds.length
        ? db.all<Row>(
              `SELECT e.id, e.test_case_id, e.status, e.error, e.variant FROM test_executions e JOIN test_cases t ON t.id = e.test_case_id
               WHERE t.project_id = ? AND e.environment IS NULL AND e.job_id IN (${runIds.map(() => "?").join(",")}) ORDER BY e.started_at DESC, ${db.dialect.insertionOrder("e")} DESC`,
              projectId,
              ...runIds,
          )
        : [];
    // The newest run of each test on desktop ("" key) and on each size or browser.
    const newest = new Map<string, Row>();
    for (const e of execs) {
        if (e.variant && !(VIEWPORT_IDS as readonly string[]).includes(e.variant)) continue;
        const k = `${e.test_case_id}|${e.variant ?? ""}`;
        if (!newest.has(k)) newest.set(k, e);
    }
    const repeated = new Set(execs.filter((e) => e.variant).map((e) => String(e.test_case_id)));
    const tests = testsOfRuns(p, projectId, runIds, (t) => isVisual(t) || repeated.has(t.id));
    const findingOf = await findingsOfTests(p, projectId, new Set(tests.filter(isVisual).map((t) => t.id)), runIds.length === 1 ? runIds[0] : undefined);
    const artifactsOf = (executionId: string | undefined, kind: string): string | null =>
        executionId ? ((p.repo.listArtifacts({ executionId }).find((a) => a.kind === kind && !a.pruned_at)?.id as string | undefined) ?? null) : null;

    const rows = new Map<string, GridRow>();
    const seen = new Set<string>(["desktop"]);
    const put = (path: string, viewport: string, cell: GridCell) => {
        const row = rows.get(path) ?? { path, cells: {} };
        rows.set(path, row);
        const was = row.cells[viewport];
        if (!was || RANK.indexOf(cell.status) < RANK.indexOf(was.status)) row.cells[viewport] = cell;
    };
    // Laptop's layout result in the Desktop column: a problem it found shows there, else the visual check's own result stays (MM-LIVE B6).
    const putLayout = (path: string, viewport: string, cell: GridCell) => (viewport === "desktop" && cell.status !== "problems" && rows.get(path)?.cells.desktop ? undefined : put(path, viewport, cell));
    const why = (s: unknown) => (typeof s === "string" && s ? redactText(s, 600) : null);

    for (const t of tests) {
        const path = pageOf(t);
        const base = newest.get(`${t.id}|`);
        const id = base?.id as string | undefined;
        if (isVisual(t)) {
            // A check that failed (the page would not settle, the sign-in failed) is a failed test with its reason, never "could not run":
            // that is kept for a size the platform could not start.
            const status: CellStatus = t.validationStatus === "VALIDATED" ? "same" : t.validationStatus === "NEEDS_REVIEW" ? "changed" : t.validationStatus === "FAILED_VALIDATION" ? "failed" : "not-run";
            const baseline = (p.repo.listArtifacts({ testId: t.id }).find((a) => a.kind === "baseline" && !a.pruned_at)?.id as string | undefined) ?? null;
            const f = findingOf.get(t.id);
            put(path, "desktop", {
                status,
                testKey: t.testKey,
                reason: status === "same" || status === "not-run" ? null : why(t.validationReason),
                shot: status === "changed" ? (artifactsOf(id, "visual-actual") ?? artifactsOf(id, "screenshot")) : status === "not-run" ? null : (artifactsOf(id, "screenshot") ?? baseline),
                diff: status === "changed" ? artifactsOf(id, "visual-diff") : null,
                finding: status === "changed" && f ? { id: f.id, label: STATE_LABEL[f.state], verified: VERIFIED_STATES.includes(f.state) } : null,
                ...(status === "changed" && f && SEVERITIES.includes(f.severity as Severity) ? { severity: f.severity as Severity } : {}),
            });
        } else {
            put(path, "desktop", { status: t.validationStatus === "VALIDATED" ? "passed" : "failed", testKey: t.testKey, reason: t.validationStatus === "VALIDATED" ? null : why(t.validationReason), shot: artifactsOf(id, "screenshot"), diff: null, finding: null });
        }
        for (const v of VIEWPORT_IDS) {
            const e = newest.get(`${t.id}|${v}`);
            if (!e) continue;
            seen.add(v);
            const ran = VARIANT_STATUS[String(e.status)] ?? "not-checked";
            const status = ran === "passed" && isVisual(t) ? "pictured" : ran;
            put(path, v, { status, testKey: t.testKey, reason: why(e.error), shot: artifactsOf(String(e.id), "screenshot"), diff: null, finding: null });
        }
    }

    // The responsive engine's results, newest run first: a page × size keeps the newest run that tested it (or said why it could not).
    const extra = new Map<string, Viewport>();
    const findings: ResponsiveFindingRow[] = [];
    const dismissals = runIds.length ? await layoutDismissals(p, projectId) : new Map<string, string>();
    // Dismissed on any of the pages it shows on.
    const dismissedNote = (f: { path: string; kind: string; selector?: string; title: string; alsoOn?: Array<{ path: string }> }) =>
        [f.path, ...(f.alsoOn ?? []).map((o) => o.path)].map((path) => dismissals.get(layoutFingerprint({ ...f, path }))).find(Boolean) ?? null;
    const coverageNotes: Array<{ jobId: string; text: string }> = [];
    const decided = new Set<string>();
    for (const jobId of runIds) {
        const rep = await reportsOf(p, jobId);
        if (!rep) continue;
        for (const text of new Set(rep.coverageNotes ?? [])) coverageNotes.push({ jobId, text });
        const resolve = shotResolver(p, jobId);
        const names = new Map(p.repo.listArtifacts({ jobId }).map((a) => [String(a.id), path.posix.basename(String(a.path))]));
        const sizeOf = new Map(rep.viewports.map((v) => [v.id, v]));
        for (const v of rep.viewports) {
            const key = gridKey(v);
            if (key !== "desktop" && !extra.has(key)) extra.set(key, { id: key, label: v.label || key, width: v.width, height: v.height, ...(v.isMobile !== undefined ? { isMobile: v.isMobile } : {}), ...(v.hasTouch !== undefined ? { hasTouch: v.hasTouch } : {}), ...(v.deviceScaleFactor !== undefined ? { deviceScaleFactor: v.deviceScaleFactor } : {}) });
        }
        const keyOf = (id: string) => {
            const v = sizeOf.get(id);
            return v ? gridKey(v) : id;
        };
        // A finding at a breakpoint edge gives way once a newer run probed its page's edges (its size is no grid column).
        const mine = rep.findings.filter((f) => !decided.has(atEdge(f) ? `${f.path}|edges` : `${f.path}|${keyOf(f.viewport.id)}`));
        // A dismissed finding makes no cell "problems".
        const problemAt = new Set(
            mine.filter((f) => !dismissedNote(f)).flatMap((f) => [...[f.viewport, ...(f.alsoAt ?? [])].map((v) => `${f.path}|${keyOf(v.id)}`), ...(f.alsoOn ?? []).flatMap((o) => o.viewports.map((v) => `${o.path}|${keyOf(v)}`))]),
        );
        const now = new Set<string>((rep.breakpoints?.pages ?? []).map((path) => `${path}|edges`));
        for (const pg of rep.pages) {
            if (pg.signedIn && (pg.tested.length || pg.notTested.length)) {
                const row = rows.get(pg.path) ?? { path: pg.path, cells: {} };
                row.signedIn = true;
                rows.set(pg.path, row);
            }
            for (const vid of pg.tested) {
                const k = `${pg.path}|${keyOf(vid)}`;
                if (decided.has(k)) continue;
                now.add(k);
                const shot = pg.shots?.[vid] ? (resolve(pg.shots[vid]!) ?? null) : null;
                putLayout(pg.path, keyOf(vid), { status: problemAt.has(k) ? "problems" : "checked", testKey: "layout", reason: null, shot, diff: null, finding: null, jobId });
            }
            for (const n of pg.notTested) {
                const k = `${pg.path}|${keyOf(n.viewport)}`;
                if (decided.has(k) || now.has(k)) continue;
                now.add(k);
                putLayout(pg.path, keyOf(n.viewport), { status: "could-not-run", testKey: "layout", reason: n.reason, shot: null, diff: null, finding: null, jobId });
            }
        }
        for (const f of mine) {
            const shots: FindingShot[] = [];
            let missing = 0;
            for (const e of f.evidence) {
                const id = resolve(e);
                if (!id) {
                    missing++;
                    continue;
                }
                const named = shotName(names.get(id) ?? e);
                shots.push({ artifactId: id, viewport: named.viewport ? keyOf(named.viewport) : keyOf(f.viewport.id), step: named.step && named.step <= f.steps.length ? named.step : null });
            }
            findings.push({
                id: `${jobId}:${f.id}`,
                jobId,
                title: f.title,
                path: f.path,
                viewport: { ...f.viewport, id: keyOf(f.viewport.id) },
                alsoAt: (f.alsoAt ?? []).map((v) => ({ ...v, id: keyOf(v.id) })),
                alsoOn: (f.alsoOn ?? []).map((o) => ({ path: o.path, viewports: o.viewports.map(keyOf) })),
                kind: f.kind,
                observed: f.observed,
                expected: f.expected,
                actual: f.actual,
                steps: f.steps,
                severity: f.severity,
                impact: f.impact,
                confidence: f.confidence,
                remediation: f.remediation,
                selector: f.selector ?? null,
                shots,
                missingShots: missing,
                dismissed: dismissedNote(f),
            });
        }
        for (const k of now) decided.add(k);
    }

    // Narrowest first; desktop last of its width.
    const viewports = [
        ...VIEWPORT_IDS.filter((v) => seen.has(v)).map((v: VariantId) => ({ id: v as string, label: VARIANTS[v].label, width: VARIANTS[v].viewport.width, height: VARIANTS[v].viewport.height })),
        ...[...extra.values()].filter((v) => !seen.has(v.id)),
        DESKTOP,
    ]
        .map((v) => ({ ...v, ...extra.get(v.id), label: VARIANTS[v.id as VariantId]?.label ?? extra.get(v.id)?.label ?? v.label }))
        .filter((v) => v.id !== "desktop" || [...rows.values()].some((r) => r.cells.desktop))
        .sort((a, b) => a.width - b.width || (a.id === "desktop" ? 1 : b.id === "desktop" ? -1 : 0));
    const pages = [...rows.values()];
    const issues: LayoutIssue[] = [];
    for (const row of pages)
        for (const v of viewports) {
            const c = row.cells[v.id];
            if (c?.status === "changed" && c.finding?.verified) issues.push({ path: row.path, viewport: v.id, kind: "changed", testKey: c.testKey, reason: c.reason, shots: [c.shot, c.diff].filter((x): x is string => Boolean(x)), finding: { id: c.finding.id, label: c.finding.label } });
            // "Fails here but passes on desktop" only when desktop really passed, and never for a sign-in that did not work (MM-LIVE B4).
            else if (c?.status === "failed" && v.id !== "desktop" && PASSED.has(row.cells.desktop?.status as CellStatus) && !isSignInFailure(c.reason)) issues.push({ path: row.path, viewport: v.id, kind: "fails", testKey: c.testKey, reason: c.reason, shots: c.shot ? [c.shot] : [], finding: null });
        }
    return { runs: runIds.length, viewports, pages, issues, findings, notStarted: jobs.flatMap((j) => notStartedOf(j) ?? []), ...(coverageNotes.length ? { coverageNotes } : {}) };
}

/** A desktop result that the page works there. */
const PASSED: ReadonlySet<CellStatus> = new Set(["passed", "same", "pictured", "checked"]);
/** A repeat that failed at its sign-in step (signed-in.ts signInSteps, signInFailure): the run's setup, not the page's layout. */
const isSignInFailure = (reason: string | null) => !!reason && (reason.includes(SIGN_IN_STEP_PREFIX) || reason.startsWith("Could not sign in"));

export const outcome: AgentOutcomeModule<ResponsiveOutcome> = {
    outcome: (ctx) => responsiveOutcome(ctx.p, ctx.projectId, ctx.runs),
    runOutcome: async (ctx, jobId) => {
        const job = ctx.runs.find((j) => j.id === jobId);
        return job ? responsiveOutcome(ctx.p, ctx.projectId, [job]) : undefined;
    },
    /**
     * Only what really ran: pages and sizes where nothing ran are not counted as tested, a size whose pages were only pictured (nothing to
     * compare with) is said apart, and failed checks are counted, never hidden behind "No layout issues".
     */
    headline: (o) => {
        const pages = testedPages(o).length;
        if (!pages) return null;
        const open = o.findings.filter((f) => !f.dismissed).length;
        const problems = o.issues.length + open;
        const dismissed = o.findings.length - open;
        const untested = o.pages.length - pages;
        const judged = judgedSizes(o).length;
        const pictured = testedSizes(o).length - judged;
        const failed = o.pages.reduce((n, p) => n + Object.entries(p.cells).filter(([v, c]) => c.status === "failed" && !o.issues.some((i) => i.path === p.path && i.viewport === v)).length, 0);
        const sizes = judged ? `${counted(judged, "screen size")}${pictured ? ` plus ${counted(pictured, "size")} only pictured` : ""}` : `${counted(pictured, "screen size")}, only pictured`;
        return `${problems ? counted(problems, "layout issue") : "No layout issues"}${dismissed ? ` (${dismissed} dismissed)` : ""}${failed ? `, ${counted(failed, "failed check")}` : ""}, ${counted(pages, "page")} on ${sizes}${untested ? ` (${counted(untested, "page")} not tested)` : ""}`;
    },
};
