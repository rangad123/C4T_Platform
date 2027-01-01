/**
 * The Responsive UI agent's evidence, findings and report (PF4, .scratch/preflight-responsive/CONTRACT.md §6–7, PROGRAMME §4 D–E), over
 * the API with runs seeded as the engine and preflight leave them (tests/fixtures/responsive-report-fixture.ts):
 *
 *   - each layout finding carries its title, page, exact size (and the other sizes it shows at), what was observed, expected and
 *     actually happened, the steps, the screenshots tied to their size and step, severity, impact, confidence and the fix;
 *   - only pages × sizes that really ran are called tested; one that could not run is said with its reason, as an environment problem;
 *   - an infrastructure error or a half-written finding from the engine is never a finding;
 *   - a run that did not start (preflight) is an environment or settings problem with its remedy, never an app bug or "no problems";
 *   - the Workspace card counts only the sizes that ran.
 *
 * Browser-free, no AI: node scripts/with-lock.mjs tsc -- npx vitest run tests/platform/reports/responsive-report.test.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { outcome as responsiveModule, type ResponsiveOutcome } from "../../../src/platform/agent-outcomes/responsive-ui.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import type { AgentReport } from "../../../src/platform/reports/agent-report.js";
import { putText } from "../../../src/platform/storage/object-store.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { buildServer } from "../../../src/platform/server.js";
import { seedResponsive, type Seeded } from "../../fixtures/responsive-report-fixture.js";

const KEY = "responsive-report-key-7d21";
let platform: Platform;
let app: Awaited<ReturnType<typeof buildServer>>;
let dir = "";
let s: Seeded;

const call = async (url: string) => {
    const r = await app.inject({ method: "GET", url, headers: { "x-api-key": KEY } });
    return { status: r.statusCode, body: JSON.parse(r.body) } as { status: number; body: any };
};
const textOf = (r: AgentReport) => JSON.stringify([r.summary, r.sections.map((x) => [x.claims, x.table]), r.findings, r.limitations, r.recommendations]);

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-responsive-report-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: KEY, SECRET_KEY: "responsive-report-0123456789abcdef" } as never));
    app = await buildServer(platform);
    await app.ready();
    s = await seedResponsive(platform);
}, 60_000);

afterAll(async () => {
    await app?.close();
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("the responsive outcome", () => {
    it("reads the engine's findings with exact sizes and screenshots tied to size and step; drops what is not a finding", async () => {
        const o: ResponsiveOutcome = (await call(`/api/projects/${s.pid}/workspace/responsive-ui/outcome?run=${s.run}`)).body;
        expect(o.findings.map((f) => f.title)).toEqual(["The cart scrolls sideways on small phones", "The menu button is too small to tap"]);
        const cart = o.findings[0]!;
        expect(cart).toMatchObject({ path: "/cart", viewport: { id: "mobile-s", width: 320, height: 568 }, alsoAt: [{ id: "mobile-m", width: 390, height: 844 }], kind: "overflow-x", severity: "high", confidence: "high", selector: "table.order-summary" });
        expect(cart.observed).toContain("412 px wide in a 320 px window");
        expect(cart.expected).toContain("no sideways scrolling");
        expect(cart.actual).toContain("scroll sideways");
        expect(cart.steps).toHaveLength(3);
        expect(cart.remediation).toContain("overflow-x: auto");
        expect(cart.shots).toEqual([
            { artifactId: s.shots.cartStep1, viewport: "mobile-s", step: 1 },
            { artifactId: s.shots.cartStep2, viewport: "mobile-s", step: 2 },
            { artifactId: s.shots.cartStep2At390, viewport: "mobile-m", step: 2 },
        ]);
        // A screenshot the engine named but the platform did not keep is counted, never invented.
        expect(cart.missingShots).toBe(1);
        expect(JSON.stringify(o.findings)).not.toMatch(/Browser crashed|Half a finding/);
    });

    it("marks each page × size by what really ran; the one that could not run keeps its reason", async () => {
        const o: ResponsiveOutcome = (await call(`/api/projects/${s.pid}/workspace/responsive-ui/outcome?run=${s.run}`)).body;
        expect(o.viewports.map((v) => [v.id, v.width, v.height])).toEqual([["mobile-s", 320, 568], ["mobile-m", 390, 844], ["tablet-p", 768, 1024], ["desktop", 1280, 800]]);
        expect(o.viewports[0]).toMatchObject({ label: "Small mobile", isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
        const cells = Object.fromEntries(o.pages.map((p) => [p.path, p.cells]));
        expect(cells["/cart"]!["mobile-s"]).toMatchObject({ status: "problems", shot: s.shots.cart320 });
        expect(cells["/cart"]!["mobile-m"]).toMatchObject({ status: "problems" });
        // Laptop is the desktop's own size (MM-LIVE B6): its layout result is the Desktop column, where no visual check of /cart is.
        expect(cells["/cart"]!.desktop).toMatchObject({ status: "checked", shot: s.shots.cart1280 });
        expect(cells["/cart"]!["tablet-p"]).toMatchObject({ status: "could-not-run", reason: expect.stringContaining("could not start") });
        // A test skipped at a size the layout checks measured: the size counts as checked, never "not checked" (PF-INT-B).
        expect(cells["/"]!["tablet-p"]).toMatchObject({ status: "checked", shot: s.shots.home768 });
        expect(cells["/"]!["mobile-s"]).toMatchObject({ status: "problems" });
        expect(cells["/"]!.desktop).toMatchObject({ status: "same", shot: s.shots.homeDesktop });
        expect(o.notStarted).toEqual([]);
        expect(o.pages.find((p) => p.path === "/cart")!.signedIn).toBe(true);
        expect(o.coverageNotes).toEqual([{ jobId: s.run, text: "Breakpoint edges (900px) were probed on the first 3 of 7 measured page(s) only." }]);
    });

    it("a run that did not start says why and how to fix it, as the computer's problem; nothing about the app", async () => {
        const o: ResponsiveOutcome = (await call(`/api/projects/${s.pid}/workspace/responsive-ui/outcome?run=${s.blocked}`)).body;
        expect(o.pages).toEqual([]);
        expect(o.findings).toEqual([]);
        expect(o.notStarted).toEqual([
            { jobId: s.blocked, reason: expect.stringContaining("system libraries it needs"), remediation: expect.stringContaining("playwright install-deps chromium"), blockedBy: "platform" },
        ]);
    });

    it("the Workspace card counts only the sizes that ran", async () => {
        const ws = await call(`/api/projects/${s.pid}/workspace`);
        // 5 columns, all of which ran somewhere (tablet portrait ran for /); the blocked run adds nothing.
        expect(ws.body.agents.find((a: any) => a.id === "responsive-ui").headline).toBe("2 layout problems, 2 pages on 4 screen sizes (1 page only partly checked)");
    });

    it("a size where nothing ran and a page that never ran are not counted as tested", () => {
        const cell = (status: "checked" | "could-not-run" | "not-run") => ({ status, testKey: "layout", reason: null, shot: null, diff: null, finding: null });
        const o: ResponsiveOutcome = {
            runs: 1,
            viewports: [{ id: "mobile-s", label: "Small mobile", width: 320, height: 568 }, { id: "tablet-p", label: "Tablet portrait", width: 768, height: 1024 }],
            pages: [{ path: "/", cells: { "mobile-s": cell("checked"), "tablet-p": cell("could-not-run") } }, { path: "/orders", cells: { "mobile-s": cell("not-run") } }],
            issues: [],
            findings: [],
            notStarted: [],
        };
        expect(responsiveModule.headline(o)).toBe("Nothing looks broken on phone, 1 of 2 pages on 1 of 2 screen sizes");
    });
});

describe("the responsive report", () => {
    it("each finding has everything a developer needs, its evidence labelled with size and step", async () => {
        const r: AgentReport = (await call(`/api/projects/${s.pid}/workspace/responsive-ui/report?format=json&run=${s.run}`)).body;
        expect(r.summary.verdict).toBe("problems-found");
        const f = r.findings.find((x) => x.title === "The cart scrolls sideways on small phones")!;
        expect(f).toMatchObject({ severity: "high", confidence: "high", verified: false });
        expect(f.affected).toEqual(["/cart", "Small mobile, 320×568 (mobile, touch, 2× pixels)", "Standard mobile, 390×844 (mobile, touch, 3× pixels)", "table.order-summary"]);
        expect(f.impact?.text).toContain("cannot see the price column");
        const said = f.claims.map((c) => c.text);
        expect(said.some((t) => t.startsWith("Observed: The page is 412 px wide"))).toBe(true);
        expect(said.some((t) => t.startsWith("Expected: The page fits the window width"))).toBe(true);
        expect(said.some((t) => t.startsWith("Actual: Visitors must scroll sideways"))).toBe(true);
        expect(said.some((t) => t.includes("1 screenshot the run named for this problem was not kept"))).toBe(true);
        expect(f.steps).toEqual(["Open /cart in a 320×568 window with touch.", "Add a Travel mug to the cart.", "Scroll to the order summary."]);
        const labels = f.evidence.map((id) => r.evidence.find((e) => e.id === id)?.label);
        expect(labels).toEqual(["Screenshot of /cart at Small mobile 320×568, after step 1 of 3", "Screenshot of /cart at Small mobile 320×568, after step 2 of 3", "Screenshot of /cart at Standard mobile 390×844, after step 2 of 3"]);
        // The fix is the finding's next step (the composer lists it once under recommendations, naming the finding).
        const next = r.recommendations.filter((c) => (c as { findingIds?: string[] }).findingIds?.includes(f.id)).map((c) => c.text);
        expect(next.join(" ")).toContain("overflow-x: auto");
    });

    it("states which pages × sizes really ran, and says the untested one and why as an environment problem", async () => {
        const r: AgentReport = (await call(`/api/projects/${s.pid}/workspace/responsive-ui/report?format=json&run=${s.run}`)).body;
        const cov = r.sections.find((x) => x.id === "responsive-coverage")!;
        // / ran at all 4 columns; /cart at 3 (tablet portrait could not run). Laptop is the Desktop column (MM-LIVE B6).
        expect(cov.claims[0]!.text).toBe("7 of 8 page and size combinations ran (2 pages × 4 sizes); the rest are listed with the reason they did not.");
        const rows = Object.fromEntries(cov.table!.rows.map((row) => [row.cells.page, row.cells]));
        expect(rows["/cart (signed in)"]).toMatchObject({ tested: "Small mobile 320×568, Standard mobile 390×844, Desktop 1280×800", notTested: expect.stringContaining("Tablet portrait 768×1024: The browser for Tablet portrait could not start") });
        const lim = r.limitations.map((c) => c.text).join("\n");
        expect(lim).toContain("/cart at Tablet portrait (768×1024) could not run, so it is not tested");
        expect(lim).toContain("a problem of the test environment, not of the application");
        // The engine's own coverage note is said as it wrote it.
        expect(lim).toContain("Breakpoint edges (900px) were probed on the first 3 of 7 measured page(s) only.");
        expect(r.findings.map((x) => x.title).join()).not.toMatch(/could not start|Browser crashed/);
    });

    it("a run that did not start is not a clean result and not an app bug: it names the cause and the fix", async () => {
        const r: AgentReport = (await call(`/api/projects/${s.pid}/workspace/responsive-ui/report?format=json&run=${s.blocked}`)).body;
        expect(r.summary.verdict).not.toBe("no-problems-found");
        expect(r.findings).toEqual([]);
        const lim = r.limitations.map((c) => c.text).join("\n");
        // A run that is the report's only run: the composer's words (compose.ts notStartedReport), with the cause as the computer's.
        expect(lim).toContain("did not start: a check before the run found the computer or settings that run this agent missing something. The computer that runs the agent is not ready: Chromium is installed but the system libraries it needs");
        expect(lim).toContain("Nothing was tested and no AI was used.");
        expect(lim).toContain("To fix it: On that computer, run: sudo npx playwright install-deps chromium");
        expect(lim).toContain("This is not a problem in the application");
        // The summary sentence of a blocked run is the composer's (PF5, compose.ts "Not tested: <reason>"); this agent's parts never say clean.
        expect(textOf({ ...r, summary: { ...r.summary, headline: "", claims: [] } })).not.toMatch(/No layout issues|no problems found/i);
    });

    it("over every run, the scope names only the sizes that ran and the blocked run stays a limitation", async () => {
        const r: AgentReport = (await call(`/api/projects/${s.pid}/workspace/responsive-ui/report?format=json`)).body;
        expect(r.findings).toHaveLength(2);
        expect(r.limitations.map((c) => c.text).join("\n")).toContain("A run did not start");
        const sizes = r.sections.find((x) => x.id === "responsive-sizes")!;
        expect(sizes.claims[0]!.text).toContain("2 pages tested on 4 screen sizes");
    });
});

describe("Not a bug on a layout finding", () => {
    const post = async (url: string, body: unknown) => {
        const r = await app.inject({ method: "POST", url, headers: { "x-api-key": KEY, "content-type": "application/json" }, payload: JSON.stringify(body) });
        return { status: r.statusCode, body: JSON.parse(r.body) } as { status: number; body: any };
    };

    it("needs a reason and a finding of this project", async () => {
        expect((await post(`/api/projects/${s.pid}/layout-findings/${encodeURIComponent(`${s.run}:rf-1`)}/not-a-bug`, {})).status).toBe(400);
        expect((await post(`/api/projects/${s.pid}/layout-findings/${encodeURIComponent(`${s.run}:rf-missing`)}/not-a-bug`, { reason: "x" })).status).toBe(404);
        const other = platform.repo.createProject({ name: "Other shop", platforms: ["web"], testingModes: ["agent"] }).id as string;
        expect((await post(`/api/projects/${other}/layout-findings/${encodeURIComponent(`${s.run}:rf-1`)}/not-a-bug`, { reason: "x" })).status).toBe(404);
    });

    it("is listed, never counted, holds for a later run that finds the same problem, and shows on the Findings list", async () => {
        expect((await post(`/api/projects/${s.pid}/layout-findings/${encodeURIComponent(`${s.run}:rf-1`)}/not-a-bug`, { reason: "The table scrolls inside its own box by design." })).status).toBe(200);
        const o: ResponsiveOutcome = (await call(`/api/projects/${s.pid}/workspace/responsive-ui/outcome?run=${s.run}`)).body;
        const cart = o.findings.find((f) => f.path === "/cart")!;
        expect(cart.dismissed).toContain("The table scrolls inside its own box by design.");
        expect(o.findings.find((f) => f.path === "/")!.dismissed).toBeNull();
        expect(o.pages.find((p) => p.path === "/cart")!.cells["mobile-s"]!.status).toBe("checked");
        expect(responsiveModule.headline(o)).toMatch(/^1 layout problem \(1 marked not a bug\)/);
        const r: AgentReport = (await call(`/api/projects/${s.pid}/workspace/responsive-ui/report?format=json&run=${s.run}`)).body;
        expect(r.findings.map((f) => f.title)).toEqual(["The menu button is too small to tap"]);

        // A later run finds the same problem on the same page and element: it is dismissed there too.
        const repo = platform.repo;
        const later = (await repo.createJob(s.pid, repo.getJob(s.run)!.applicationId, { ...DEFAULT_JOB_OPTIONS, agentId: "responsive-ui" } as never)).id as string;
        const rel = `${s.pid}/_artifacts/${later}/responsive-1.json`;
        const report = { version: 1, viewports: [{ id: "mobile-s", label: "Small mobile", width: 320, height: 568 }], pages: [{ path: "/cart", tested: ["mobile-s"], notTested: [] }], findings: [{ id: "RSP-001", title: "The cart scrolls sideways on small phones", path: "/cart", viewport: { id: "mobile-s", width: 320, height: 568 }, kind: "overflow-x", observed: "o", expected: "e", actual: "a", steps: [], evidence: [], severity: "high", impact: "i", confidence: "high", remediation: "r", selector: "table.order-summary" }] };
        const saved = await putText(platform.store, rel, JSON.stringify(report));
        repo.addArtifact({ projectId: s.pid, jobId: later, kind: "responsive-report", path: rel, size: saved.size });
        repo.setJobStatus(later, "COMPLETED");
        const again: ResponsiveOutcome = (await call(`/api/projects/${s.pid}/workspace/responsive-ui/outcome?run=${later}`)).body;
        expect(again.findings[0]!.dismissed).toContain("by design");

        const board = (await call(`/api/projects/${s.pid}/findings?state=not_a_bug`)).body;
        expect(board.findings).toHaveLength(1);
    });
});
