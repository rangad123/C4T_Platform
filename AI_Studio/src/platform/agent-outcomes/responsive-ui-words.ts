/**
 * What the Responsive UI agent's outcome says, in plain words and one entry per problem: the Workspace card (./responsive-ui.ts
 * `headline`) and the agent's page (web/src/features/agent-workspace/agents/responsive-ui.tsx) both read it here, so they agree on the
 * count. No imports that run: the web bundles it.
 */
export type Sev = "critical" | "high" | "medium" | "low";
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

/**
 * Why a page × size was not checked. sign-in: its sign-in did not work, or it needs one; elsewhere: opening it led to another page;
 * unstable: it looks different each time it opens; browser: the computer's browser did not start; page: it did not open or answered an
 * error; test: a test stopped there; stopped: the run ended first.
 */
export type UncheckedCause = "sign-in" | "elsewhere" | "unstable" | "browser" | "page" | "test" | "stopped";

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
    severity: Sev;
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
    severity?: Sev;
    /** Why it changed, failed, could not run or was not checked, in the run's words. */
    reason: string | null;
    /** The picture kept for this cell (GET /api/artifacts/:id), or null when none was kept. */
    shot: string | null;
    /** The difference from the approved picture, for a page that changed. */
    diff: string | null;
    /** The approved picture a changed page was compared with. */
    approved?: string | null;
    /** A desktop change's finding: its state in words, `verified` when it is a layout issue, `dismissed` when a person marked it not a bug. */
    finding: { id: string; label: string; verified: boolean; dismissed?: boolean } | null;
    /** Why the page was not checked here (`reason` has the run's own words); absent when the result says something about its layout. */
    cause?: UncheckedCause;
    /** The layout checks measured the page here all the same. */
    measured?: boolean;
    /** The test behind the cell (`#/tests/:id`); absent for a layout check. */
    testId?: string;
    /** Its new picture can be approved now: it is the one the test's newest run took (POST /api/tests/:id/baseline takes that one). */
    approvable?: boolean;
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
    testId: string | null;
    /** What the test does, in its title's words; null for a check of the page's picture. */
    title: string | null;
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

type Grid = { viewports: readonly Viewport[]; pages: readonly GridRow[] };

const RAN: ReadonlySet<GridCell["status"]> = new Set(["same", "changed", "pictured", "passed", "failed", "checked", "problems"]);
/** The cell says something about the page at that size: it ran, and what ran reached the page (or the layout checks did). */
export const ranAt = (c: GridCell | undefined): boolean => !!c && (c.measured === true || (RAN.has(c.status) && !c.cause));
/** …and it judges the layout there: a page that was only pictured is not judged. */
const judgedAt = (c: GridCell | undefined) => ranAt(c) && c!.status !== "pictured";

/** The sizes at which at least one page was checked. */
export const testedSizes = (o: Grid): Viewport[] => o.viewports.filter((v) => o.pages.some((p) => ranAt(p.cells[v.id])));
/** The sizes at which at least one page was judged, not only pictured. */
export const judgedSizes = (o: Grid): Viewport[] => o.viewports.filter((v) => o.pages.some((p) => judgedAt(p.cells[v.id])));
/** The pages that were checked at one size at least. */
export const testedPages = (o: Pick<Grid, "pages">): GridRow[] => o.pages.filter((p) => Object.values(p.cells).some(ranAt));

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
/** "phone", "phone and tablet", "phone, tablet and desktop". */
export const inWords = (items: readonly string[]): string => (items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/** The kind of screen a size is, as people say it; another browser at desktop size is that browser. */
const deviceOf = (v: { id: string; width: number }, label?: string) => (v.id === "firefox" || v.id === "webkit" ? (label ?? v.id) : v.width < 600 ? "phone" : v.width < 1280 ? "tablet" : "desktop");
/** The kinds of screen among these sizes, once each, smallest first. */
export const devicesOf = (sizes: ReadonlyArray<{ id: string; width: number; label?: string }>): string[] => [...new Set([...sizes].sort((a, b) => a.width - b.width).map((v) => deviceOf(v, v.label)))];

/** One layout problem: the same problem on several pages, elements and sizes, or one test that stops at several sizes. */
export interface LayoutProblem {
    id: string;
    title: string;
    /** The worst of its findings; null for a test that stops, which has none. */
    severity: Sev | null;
    pages: string[];
    sizes: Array<{ id: string; label: string; width: number; height: number }>;
    findings: ResponsiveFindingRow[];
    issues: LayoutIssue[];
}

const WORST: readonly Sev[] = ["critical", "high", "medium", "low"];
/** A test that stops at one size is ranked as the platform ranks it elsewhere (variants-store.ts: a medium compatibility problem). */
const rank = (p: LayoutProblem) => WORST.indexOf(p.severity ?? "medium");

/** `dismissed`: the problems a person marked "not a bug" instead of the open ones. */
export function problemsOf(o: Pick<ResponsiveOutcome, "viewports" | "findings" | "issues">, dismissed = false): LayoutProblem[] {
    const sizeOf = (v: { id: string; width: number; height: number }) => ({ ...v, label: o.viewports.find((x) => x.id === v.id)?.label ?? `${v.width} pixels wide` });
    const groups = new Map<string, LayoutProblem>();
    for (const f of o.findings.filter((x) => !!x.dismissed === dismissed)) {
        // These two titles never vary, so what failed, or what is missing, tells two problems apart.
        const k = `${f.kind}|${f.title}|${f.kind === "script-error" ? f.observed : f.kind === "hidden-content" ? f.selector : ""}`;
        const p = groups.get(k) ?? { id: f.id, title: f.title, severity: f.severity, pages: [], sizes: [], findings: [], issues: [] };
        groups.set(k, p);
        p.findings.push(f);
        if (WORST.indexOf(f.severity) < WORST.indexOf(p.severity!)) p.severity = f.severity;
        p.pages = [...new Set([...p.pages, f.path, ...f.alsoOn.map((a) => a.path)])];
        const more = f.alsoOn.flatMap((a) => a.viewports.flatMap((id) => o.viewports.find((v) => v.id === id) ?? []));
        for (const v of [f.viewport, ...f.alsoAt, ...more]) if (!p.sizes.some((s) => s.id === v.id)) p.sizes.push(sizeOf(v));
    }
    for (const i of dismissed ? [] : o.issues.filter((x) => x.kind === "fails")) {
        const k = `test|${i.testKey}`;
        const p = groups.get(k) ?? { id: k, title: "", severity: null, pages: [i.path], sizes: [], findings: [], issues: [] };
        groups.set(k, p);
        p.issues.push(i);
        const v = o.viewports.find((x) => x.id === i.viewport);
        if (v) p.sizes.push(sizeOf(v));
        p.title = `${i.title ? `“${i.title}”` : i.path} works on desktop but not on ${inWords(devicesOf(p.sizes))}`;
    }
    return [...groups.values()].sort((a, b) => rank(a) - rank(b));
}

/** The pages that no longer look like their approved picture, whether or not a second look confirmed it. */
export const changedPages = (o: Grid, dismissed = false): Array<{ path: string; viewport: string; cell: GridCell }> =>
    o.pages.flatMap((p) => Object.entries(p.cells).flatMap(([viewport, cell]) => (cell.status === "changed" && !!cell.finding?.dismissed === dismissed ? [{ path: p.path, viewport, cell }] : [])));

export interface Unchecked {
    cause: UncheckedCause;
    at: Array<{ path: string; viewport: Viewport; cell: GridCell }>;
}
/** What was asked for and not checked: the sizes where nothing ran at all, by cause, and the other pages that were not checked, by cause. */
export function uncheckedOf(o: Grid): { sizes: Array<Unchecked & { viewports: Viewport[] }>; pages: Unchecked[] } {
    const all = o.viewports.flatMap((viewport) => o.pages.flatMap((p) => (p.cells[viewport.id]?.cause ? [{ path: p.path, viewport, cell: p.cells[viewport.id]! }] : [])));
    const tested = testedSizes(o);
    const untested = new Set(o.viewports.filter((v) => !tested.includes(v)).map((v) => v.id));
    const byCause = (list: Unchecked["at"]): Unchecked[] => [...new Set(list.map((x) => x.cell.cause!))].map((cause) => ({ cause, at: list.filter((x) => x.cell.cause === cause) }));
    // A size's cause is the one most of its pages have.
    const sizes = new Map<UncheckedCause, Unchecked & { viewports: Viewport[] }>();
    for (const id of untested) {
        const at = all.filter((x) => x.viewport.id === id);
        const main = byCause(at).sort((a, b) => b.at.length - a.at.length)[0];
        if (!main) continue;
        const s = sizes.get(main.cause) ?? { cause: main.cause, at: [], viewports: [] };
        s.at.push(...at);
        s.viewports.push(at[0]!.viewport);
        sizes.set(main.cause, s);
    }
    return { sizes: [...sizes.values()], pages: byCause(all.filter((x) => !untested.has(x.viewport.id))) };
}

/** The result in one sentence. */
export function titleOf(o: Pick<ResponsiveOutcome, "viewports" | "pages" | "findings" | "issues">): string {
    const problems = problemsOf(o).length;
    const changed = changedPages(o).length;
    if (problems || changed)
        return [problems ? plural(problems, "layout problem") : "", changed ? `${plural(changed, "page")} look${changed === 1 ? "s" : ""} different from the approved picture` : ""].filter(Boolean).join(", ");
    const judged = judgedSizes(o);
    if (judged.length) return `Nothing looks broken on ${inWords(devicesOf(judged))}`;
    return testedPages(o).length ? "The pages were pictured, not checked" : "Nothing was checked";
}

/**
 * How much was checked: "10 of 14 pages on 1 of 3 screen sizes (phone only pictured, 1 page only partly checked)". A size whose pages were
 * only pictured is not counted: nothing there is compared or measured.
 */
export function checkedLine(o: Grid): string {
    const of = (n: number, all: number, word: string) => (n === all ? plural(n, word) : `${n} of ${plural(all, word)}`);
    const tested = testedPages(o);
    const judged = judgedSizes(o);
    const pictured = testedSizes(o).filter((v) => !judged.includes(v));
    const partly = new Set(uncheckedOf(o).pages.flatMap((u) => u.at.map((x) => x.path)).filter((path) => tested.some((p) => p.path === path))).size;
    const but = [pictured.length ? `${inWords(devicesOf(pictured))} only pictured` : "", partly ? `${plural(partly, "page")} only partly checked` : ""].filter(Boolean);
    return `${of(tested.length, o.pages.length, "page")} on ${of(judged.length, o.viewports.length, "screen size")}${but.length ? ` (${but.join(", ")})` : ""}`;
}
