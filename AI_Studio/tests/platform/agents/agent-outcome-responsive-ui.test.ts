/**
 * The Responsive UI Testing Agent's outcome (Agent Workspace W2c, .scratch/agent-workspace/SPEC.md §3, CONTRACT.md):
 *
 *   - GET /api/projects/:id/workspace/responsive-ui/outcome: a page × screen size grid (desktop from its visual checks, the other sizes
 *     from the browser and screen-size repeats its runs recorded), each cell with its result and the picture kept for it, and the layout
 *     issues: a desktop change only once it is verified, a page that fails on another screen size with its evidence;
 *   - nothing of another agent: the Security run's check in the same project is absent;
 *   - `?run=` answers one run's part, a stopped run's pages included; another agent's run answers 404;
 *   - the Workspace card's headline.
 *
 * Browser-free: node scripts/with-lock.mjs tsc -- npx vitest run tests/platform/agents/agent-outcome-responsive-ui.test.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { CandidateFindingStore } from "../../../src/platform/findings/candidate-finding-store.js";
import { executionFinding } from "../../../src/platform/findings/adapters.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { testingAgentsOf } from "../../../src/platform/testing-agents/routes.js";
import { buildServer } from "../../../src/platform/server.js";
import { putText } from "../../../src/platform/storage/object-store.js";
import { outcome as responsiveModule } from "../../../src/platform/agent-outcomes/responsive-ui.js";
import { uncheckedOf } from "../../../src/platform/agent-outcomes/responsive-ui-words.js";
import { partialNote } from "../../../src/platform/runs/job-runner.js";
import { addVariantExecution } from "../../../src/platform/runs/variants-store.js";

const KEY = "agent-outcome-responsive-key-3e9b";
let platform: Platform;
let app: Awaited<ReturnType<typeof buildServer>>;
let dir = "";
let pid = "";
const ids: Record<string, string> = {};

const call = async (url: string) => {
    const r = await app.inject({ method: "GET", url, headers: { "x-api-key": KEY } });
    return { status: r.statusCode, body: JSON.parse(r.body) } as { status: number; body: any };
};

const visual = (testId: string, page: string) =>
    TestSpecSchema.parse({ testId, title: `Page looks the same as its approved baseline (${page})`, kind: "web", type: "visual", priority: "high", steps: [{ action: "navigate", url: page }, { action: "assert", check: "screenshot", expected: 100 }], expectedResults: ["Same as the baseline."] });
const journey = TestSpecSchema.parse({ testId: "WEB-010", title: "A visitor checks out", kind: "web", type: "functional", priority: "high", steps: [{ action: "navigate", url: "/checkout" }, { action: "click", locator: { by: "role", role: "button", value: "Pay" } }], expectedResults: ["Paid."] });
const headers = TestSpecSchema.parse({ testId: "API-001", title: "Browser security headers are set (/)", kind: "api", type: "security", priority: "medium", steps: [{ action: "request", method: "GET", path: "/" }, { action: "assertResponse", check: "securityHeaders" }], expectedResults: ["Set."] });
const failed = (error: string): ScriptRun => ({ testId: "x", status: "failed", durationMs: 10, failedStepIndex: 1, steps: [{ index: 1, title: "screenshot", status: "failed", error }], artifacts: [], responses: [] }) as unknown as ScriptRun;

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-agent-rui-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: KEY, SECRET_KEY: "agent-outcome-responsive-0123456789" } as never));
    app = await buildServer(platform);
    await app.ready();

    const repo = platform.repo;
    pid = repo.createProject({ name: "Responsive shop", platforms: ["web"], testingModes: ["agent"] }).id as string;
    await testingAgentsOf(platform).set(pid, ["security", "responsive-ui"] as never, "test");
    const appId = repo.createApplication(pid, "http://127.0.0.1:6534", { ...DEFAULT_JOB_OPTIONS });
    const suite = repo.getOrCreateSuite(pid, "General", "general");
    const job = async (agentId: string, extra: Record<string, unknown> = {}) => (await repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, agentId, ...extra } as never)).id;
    ids.first = await job("responsive-ui", { visual: true, variants: ["mobile-chrome", "tablet"] });
    ids.stopped = await job("responsive-ui", { visual: true });
    ids.security = await job("security");
    // An older run that names no agent, with both agents' switches on: it counts for each, and each keeps only its own tests.
    ids.legacy = (await repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, visual: true })).id;
    const add = (jobId: string, s: typeof journey, status: "VALIDATED" | "NEEDS_REVIEW" | "PENDING", meta: Record<string, unknown>, reason?: string) => {
        const id = repo.insertTest({ projectId: pid, suiteId: suite, jobId, spec: s, framework: s.kind === "api" ? "playwright-api" : "playwright", validationStatus: status, meta });
        if (reason) repo.updateTest(id, { reason });
        return id;
    };
    const run = (testId: string, jobId: string, status: string) => repo.addExecution({ testId, scriptId: null, jobId, attempt: 1, status, durationMs: 900, startedAt: new Date().toISOString(), steps: [] });
    const shot = (testId: string, jobId: string, executionId: string | undefined, kind: string) => repo.addArtifact({ projectId: pid, jobId, testId, ...(executionId ? { executionId } : {}), kind, path: `${pid}/_artifacts/${testId}/${kind}.png`, size: 10 });
    const variant = (testId: string, v: string, status: "passed" | "failed" | "skipped" | "unavailable", reason?: string) =>
        addVariantExecution(repo.db, { testId, scriptId: null, jobId: ids.first, variant: v, status, ...(reason ? { reason } : {}), durationMs: 800, startedAt: new Date().toISOString(), steps: [] });

    ids.home = add(ids.first, visual("WEB-001", "/"), "VALIDATED", { visual: true });
    ids.homeShot = shot(ids.home, ids.first, run(ids.home, ids.first, "passed"), "screenshot");
    variant(ids.home, "mobile-chrome", "skipped", "Visual comparisons use one approved screenshot per browser and screen size, so they aren't repeated.");
    variant(ids.home, "tablet", "unavailable", "Tablet couldn't be started on this computer.");
    // On the agent's own phone size the visual check is repeated, and its picture kept on a pass.
    ids.homePhoneShot = shot(ids.home, ids.first, variant(ids.home, "phone-375", "passed"), "screenshot");
    ids.cart = add(ids.first, visual("WEB-002", "/cart"), "NEEDS_REVIEW", { visual: true }, "The page no longer matches its approved baseline: 840 pixels differ.");
    const cartRun = run(ids.cart, ids.first, "failed");
    ids.cartActual = shot(ids.cart, ids.first, cartRun, "visual-actual");
    ids.cartDiff = shot(ids.cart, ids.first, cartRun, "visual-diff");
    ids.about = add(ids.first, visual("WEB-003", "/about"), "NEEDS_REVIEW", { visual: true }, "The page no longer matches its approved baseline: 30 pixels differ.");
    run(ids.about, ids.first, "failed");
    ids.checkout = add(ids.first, journey, "VALIDATED", {});
    run(ids.checkout, ids.first, "passed");
    const phone = variant(ids.checkout, "mobile-chrome", "failed", "Click Pay - the button is covered by the cookie banner");
    ids.phoneShot = shot(ids.checkout, ids.first, phone, "screenshot");
    variant(ids.checkout, "tablet", "passed");
    ids.orders = add(ids.stopped, visual("WEB-004", "/orders"), "PENDING", { visual: true });
    ids.help = add(ids.legacy, visual("WEB-005", "/help"), "PENDING", { visual: true });
    add(ids.legacy, TestSpecSchema.parse({ ...headers, testId: "API-002" }), "VALIDATED", { security: true });
    ids.headers = add(ids.security, headers, "NEEDS_REVIEW", { security: true }, "Security check failed: no CSP.");
    repo.setJobStatus(ids.first, "COMPLETED");
    repo.setJobStatus(ids.stopped, "FAILED", "Cancelled");
    repo.setJobStatus(ids.security, "COMPLETED");
    repo.setJobStatus(ids.legacy, "COMPLETED");

    const store = new CandidateFindingStore(platform.sql);
    const finding = async (testId: string, s: typeof journey, error: string, verified: boolean) => {
        const f = (await store.upsert({ projectId: pid, jobId: ids.first, testId, finding: executionFinding({ id: testId, title: s.title, spec: s }, failed(error)) })).finding;
        await store.transition(pid, f.id, { to: "verification_pending", by: "engine" });
        if (verified) {
            const attempt = { outcome: "failed", failedStep: 2, check: "screenshot", error };
            await store.transition(pid, f.id, { to: "reproduced", by: "engine", set: { severity: "low", attempts: [attempt, attempt] } });
            // Verified means confirmed, classified or reported, as for every agent (security.ts VERIFIED_STATES).
            await store.transition(pid, f.id, { to: "confirmed", by: "person", reason: "Seen it myself." });
        }
        return f.id;
    };
    ids.cartFinding = await finding(ids.cart, visual("WEB-002", "/cart"), "840 pixels (ratio 0.01 of all image pixels) are different", true);
    ids.aboutFinding = await finding(ids.about, visual("WEB-003", "/about"), "30 pixels (ratio 0.001 of all image pixels) are different", false);
    ids.headersFinding = await finding(ids.headers, headers, "Security check failed: no CSP.", true);
}, 60_000);

afterAll(async () => {
    await app?.close();
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("the Responsive UI Testing Agent's outcome", () => {
    it("shows each page on each screen size with its picture, and its layout issues, nothing of another agent", async () => {
        const r = await call(`/api/projects/${pid}/workspace/responsive-ui/outcome`);
        expect(r.status).toBe(200);
        const o = r.body;
        expect(o.runs).toBe(3);
        // Narrowest first, desktop last.
        expect(o.viewports.map((v: any) => v.id)).toEqual(["phone-375", "mobile-chrome", "tablet", "desktop"]);
        expect(o.viewports[0]).toMatchObject({ label: "Phone", width: 375, height: 812 });
        expect(o.viewports[1]).toMatchObject({ label: "Phone", width: 390, height: 844 });
        const page = Object.fromEntries(o.pages.map((p: any) => [p.path, p.cells]));
        expect(Object.keys(page)).toEqual(["/", "/cart", "/about", "/orders", "/help", "/checkout"]);
        expect(page["/"].desktop).toMatchObject({ status: "same", shot: ids.homeShot });
        expect(page["/"]["mobile-chrome"]).toMatchObject({ status: "not-checked", shot: null });
        expect(page["/"]["mobile-chrome"].reason).toContain("aren't repeated");
        expect(page["/"].tablet).toMatchObject({ status: "could-not-run" });
        expect(page["/"]["phone-375"]).toMatchObject({ status: "pictured", shot: ids.homePhoneShot });
        expect(page["/cart"].desktop).toMatchObject({ status: "changed", shot: ids.cartActual, diff: ids.cartDiff, finding: { id: ids.cartFinding, label: "Confirmed", verified: true } });
        expect(page["/about"].desktop).toMatchObject({ status: "changed", finding: { label: "Verification pending", verified: false } });
        expect(page["/checkout"].desktop).toMatchObject({ status: "passed" });
        expect(page["/checkout"]["mobile-chrome"]).toMatchObject({ status: "failed", shot: ids.phoneShot });
        expect(page["/checkout"].tablet).toMatchObject({ status: "passed" });
        expect(page["/orders"].desktop).toMatchObject({ status: "not-run", shot: null });

        // Layout issues: the verified desktop change and the phone failure; the change still being verified is not one yet.
        expect(o.issues.map((i: any) => [i.path, i.viewport, i.kind])).toEqual([
            ["/cart", "desktop", "changed"],
            ["/checkout", "mobile-chrome", "fails"],
        ]);
        expect(o.issues[0]).toMatchObject({ testKey: "WEB-002", shots: [ids.cartActual, ids.cartDiff], finding: { id: ids.cartFinding } });
        expect(o.issues[1].reason).toContain("cookie banner");

        const all = JSON.stringify(o);
        expect(all).not.toContain("API-001");
        expect(all).not.toContain("API-002");
        expect(all).not.toContain(ids.headersFinding);
    });

    it("answers one run's part, a stopped run's pages kept, and refuses another agent's run", async () => {
        const first = await call(`/api/projects/${pid}/workspace/responsive-ui/outcome?run=${ids.first}`);
        expect(first.status).toBe(200);
        expect(first.body.pages.map((p: any) => p.path)).toEqual(["/", "/cart", "/about", "/checkout"]);
        expect(first.body.issues).toHaveLength(2);
        const stopped = await call(`/api/projects/${pid}/workspace/responsive-ui/outcome?run=${ids.stopped}`);
        expect(stopped.status).toBe(200);
        expect(stopped.body).toMatchObject({ viewports: [{ id: "desktop" }], pages: [{ path: "/orders", cells: { desktop: { status: "not-run" } } }], issues: [] });
        expect((await call(`/api/projects/${pid}/workspace/responsive-ui/outcome?run=${ids.security}`)).status).toBe(404);
    });

    it("says on the Workspace card what it found; /orders and /help never ran, so they are not counted as tested (PF4)", async () => {
        const ws = await call(`/api/projects/${pid}/workspace`);
        expect(ws.body.agents.find((a: any) => a.id === "responsive-ui").headline).toBe("1 layout problem, 2 pages look different from the approved picture, 4 of 6 pages on 3 of 4 screen sizes (phone only pictured, 1 page only partly checked)");
    });

    it("a run's \"started with\" sizes include the desktop the main run always checks, narrowest first (FIX5)", async () => {
        const appId = platform.repo.db.all<{ id: string }>("SELECT id FROM applications WHERE project_id = ?", pid)[0]!.id;
        const sized = (await platform.repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "responsive-ui", visual: true, variants: ["tablet-768", "phone-375"] } as never)).id;
        const withLaptop = (await platform.repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "responsive-ui", visual: true, variants: ["laptop", "mobile-m"] } as never)).id;
        const runs = (await call(`/api/projects/${pid}/workspace/responsive-ui/runs`)).body;
        const asked = (id: string) => runs.find((r: any) => r.jobId === id).asked;
        expect(asked(sized).sizes).toEqual(["Phone 375 × 812", "Tablet 768 × 1024", "Desktop 1280 × 800"]);
        // Laptop is the desktop's own size: not listed twice.
        expect(asked(withLaptop).sizes).toEqual(["Standard mobile 390 × 844", "Laptop 1280 × 800"]);
        // Browsers only, no screen size chosen: no size line at all (it said "0 screen sizes").
        expect(asked(ids.first).sizes).toBeUndefined();
    });
});

describe("Responsive UI: a breakpoint-edge finding gives way to a newer run that probed its page", () => {
    it("an older run's edge finding is gone once a newer run probed the page's edges, and stays for a page the newer run did not probe", async () => {
        const repo = platform.repo;
        const p3 = repo.createProject({ name: "Responsive edges", platforms: ["web"], testingModes: ["agent"] }).id as string;
        await testingAgentsOf(platform).set(p3, ["responsive-ui"] as never, "test");
        const appId = repo.createApplication(p3, "http://127.0.0.1:6536", { ...DEFAULT_JOB_OPTIONS });
        const vp = { id: "mobile-m", label: "Standard mobile", width: 390, height: 844, isMobile: true };
        const edge = (path: string, n: number) => ({ id: `RSP-00${n}`, title: "The layout breaks at a breakpoint edge", path, viewport: { id: "edge-991", width: 991, height: 1024 }, kind: "breakpoint-transition", observed: "At 991px the menu covers the logo.", expected: "Fits.", actual: "Covers.", steps: ["Open"], evidence: [], severity: "medium", impact: "Broken.", confidence: "high", remediation: "Fix the query." });
        const report = async (job: string, r: object) => {
            const rel = `${p3}/_artifacts/${job}/responsive-1.json`;
            const saved = await putText(platform.store, rel, JSON.stringify({ version: 1, viewports: [vp], ...r }));
            repo.addArtifact({ projectId: p3, jobId: job, kind: "responsive-report", path: rel, size: saved.size });
            repo.setJobStatus(job, "COMPLETED");
        };
        const older = (await repo.createJob(p3, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "responsive-ui", visual: true, variants: ["mobile-m"] } as never)).id as string;
        await report(older, { pages: [{ path: "/pricing", tested: ["mobile-m"], notTested: [] }, { path: "/about", tested: ["mobile-m"], notTested: [] }], findings: [edge("/pricing", 1), edge("/about", 2)], breakpoints: { edges: [992], source: "css", probed: [992], pages: ["/pricing", "/about"] } });
        // The newer run probed /pricing only (the pages it probes are capped) and found its edge fine now.
        const newer = (await repo.createJob(p3, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "responsive-ui", visual: true, variants: ["mobile-m"] } as never)).id as string;
        await report(newer, { pages: [{ path: "/pricing", tested: ["mobile-m"], notTested: [] }], findings: [], breakpoints: { edges: [992], source: "css", probed: [992], pages: ["/pricing"] } });

        const o = (await call(`/api/projects/${p3}/workspace/responsive-ui/outcome`)).body;
        expect(o.findings.map((f: any) => [f.path, f.jobId])).toEqual([["/about", older]]);
    });
});

describe("Responsive UI: only real layout results are issues, and each size is one column (MM-LIVE B4, B6)", () => {
    it("a sign-in that did not work is no layout issue, \"passes on desktop\" needs desktop to pass, and Laptop is the Desktop column", async () => {
        const repo = platform.repo;
        const p2 = repo.createProject({ name: "Responsive sign-in", platforms: ["web"], testingModes: ["agent"] }).id as string;
        await testingAgentsOf(platform).set(p2, ["responsive-ui"] as never, "test");
        const appId = repo.createApplication(p2, "http://127.0.0.1:6535", { ...DEFAULT_JOB_OPTIONS });
        const suite = repo.getOrCreateSuite(p2, "General", "general");
        const job = (await repo.createJob(p2, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "responsive-ui", visual: true, variants: ["mobile-m", "tablet-p", "laptop", "desktop-1440"] } as never)).id as string;
        const page = (testId: string, url: string) => TestSpecSchema.parse({ ...journey, testId, steps: [{ action: "navigate", url }, { action: "click", locator: { by: "role", role: "button", value: "Go" } }] });
        const add = (s: typeof journey, status: "VALIDATED" | "FAILED_VALIDATION", reason?: string) => {
            const id = repo.insertTest({ projectId: p2, suiteId: suite, jobId: job, spec: s, framework: "playwright", validationStatus: status, meta: {} });
            if (reason) repo.updateTest(id, { reason });
            repo.addExecution({ testId: id, scriptId: null, jobId: job, attempt: 1, status: status === "VALIDATED" ? "passed" : "failed", durationMs: 900, startedAt: new Date().toISOString(), steps: [] });
            return id;
        };
        const repeat = (testId: string, v: string, status: "passed" | "failed", reason?: string) => addVariantExecution(repo.db, { testId, scriptId: null, jobId: job, variant: v, status, ...(reason ? { reason } : {}), durationMs: 800, startedAt: new Date().toISOString(), steps: [] });
        const signInStep = "5. Signed in as the default account: no sign-in form is shown - Error: expect(locator).toBeHidden() failed";
        // respA2's /cart: desktop failed at the sign-in, and so did the phone and tablet repeats.
        const cart = add(page("WEB-011", "/cart"), "FAILED_VALIDATION", "Could not sign in as the default account: the sign-in form was still shown after the sign-in details were submitted.");
        repeat(cart, "mobile-m", "failed", signInStep);
        repeat(cart, "tablet-p", "failed", signInStep);
        // Desktop passed, the phone repeat failed at its sign-in: the run's setup, not the layout.
        const orders = add(page("WEB-012", "/orders"), "VALIDATED");
        repeat(orders, "mobile-m", "failed", signInStep);
        // A real phone-only failure stays an issue.
        const help = add(page("WEB-013", "/help"), "VALIDATED");
        repeat(help, "mobile-m", "failed", "Click Go - the button is covered by the cookie banner");
        const report = {
            version: 1,
            viewports: [
                { id: "mobile-m", label: "Standard mobile", width: 390, height: 844, isMobile: true },
                { id: "laptop", label: "Laptop", width: 1280, height: 800, isMobile: false },
                { id: "desktop-1440", label: "Large desktop", width: 1440, height: 900, isMobile: false },
            ],
            pages: [{ path: "/help", tested: ["mobile-m", "laptop", "desktop-1440"], notTested: [] }],
            findings: [],
        };
        const rel = `${p2}/_artifacts/${job}/responsive-1.json`;
        const saved = await putText(platform.store, rel, JSON.stringify(report));
        repo.addArtifact({ projectId: p2, jobId: job, kind: "responsive-report", path: rel, size: saved.size });
        repo.setJobStatus(job, "COMPLETED");

        const o = (await call(`/api/projects/${p2}/workspace/responsive-ui/outcome`)).body;
        expect(o.issues.map((i: any) => [i.path, i.viewport, i.kind])).toEqual([["/help", "mobile-m", "fails"]]);
        // The failed cells keep their reasons in the grid: nothing is hidden.
        const cells = Object.fromEntries(o.pages.map((p: any) => [p.path, p.cells]));
        expect(cells["/cart"]["mobile-m"]).toMatchObject({ status: "failed" });
        // One column per size, and no two columns share a name.
        const sizes = o.viewports.map((v: any) => `${v.width}x${v.height}`);
        expect(new Set(sizes).size).toBe(sizes.length);
        const labels = o.viewports.map((v: any) => v.label);
        expect(new Set(labels).size).toBe(labels.length);
        expect(o.viewports.map((v: any) => v.id)).not.toContain("laptop");
        expect(cells["/help"].desktop).toBeDefined();
    });
});

describe("Responsive UI: a page that was not checked says why, and an older run's sizes do not stay (round 11)", () => {
    const NO_BROWSER = "Chromium isn't installed on the computer that runs the platform, so this check couldn't run.";
    /** A project with one run of desktop visual checks, repeated at the sizes given. */
    async function seeded(name: string, variants: string[]) {
        const repo = platform.repo;
        const p = repo.createProject({ name, platforms: ["web"], testingModes: ["agent"] }).id as string;
        await testingAgentsOf(platform).set(p, ["responsive-ui"] as never, "test");
        const appId = repo.createApplication(p, "http://127.0.0.1:6537", { ...DEFAULT_JOB_OPTIONS });
        const suite = repo.getOrCreateSuite(p, "General", "general");
        const run = async (v: string[]) => (await repo.createJob(p, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "responsive-ui", visual: true, variants: v } as never)).id as string;
        const job = await run(variants);
        const desktop = (testId: string, jobId: string, ok: boolean) => repo.addExecution({ testId, scriptId: null, jobId, attempt: 1, status: ok ? "passed" : "failed", durationMs: 9, startedAt: new Date().toISOString(), steps: [] });
        const check = (testId: string, url: string, status: "VALIDATED" | "FAILED_VALIDATION" | "NEEDS_REVIEW", reason?: string) => {
            const id = repo.insertTest({ projectId: p, suiteId: suite, jobId: job, spec: visual(testId, url), framework: "playwright", validationStatus: status, meta: { visual: true } });
            if (reason) repo.updateTest(id, { reason });
            return { id, execution: desktop(id, job, status === "VALIDATED") };
        };
        const repeat = (testId: string, jobId: string, v: string, status: "passed" | "failed" | "unavailable", reason?: string) => addVariantExecution(repo.db, { testId, scriptId: null, jobId, variant: v, status, ...(reason ? { reason } : {}), durationMs: 8, startedAt: new Date().toISOString(), steps: [] });
        const outcome = async (q = "") => (await call(`/api/projects/${p}/workspace/responsive-ui/outcome${q}`)).body;
        return { p, job, run, desktop, check, repeat, outcome };
    }

    it("phone and tablet whose browser was missing are untested with the cause; a failed desktop check says sign-in, changing page or test, and is no result", async () => {
        const s = await seeded("Responsive causes", ["phone-375", "tablet-768"]);
        const tests = [
            s.check("WEB-001", "/", "VALIDATED"),
            s.check("WEB-002", "/live", "FAILED_VALIDATION", "Page is not visually stable between two consecutive loads (dynamic content?), so it cannot be baselined. 900 pixels differ."),
            s.check("WEB-003", "/cart", "FAILED_VALIDATION", "Could not sign in as the default account: the sign-in form was still shown after the sign-in details were submitted."),
            s.check("WEB-004", "/spa/", "FAILED_VALIDATION", "3. Click Start — TimeoutError: locator.click: Timeout 10000ms exceeded."),
        ];
        for (const t of tests) for (const v of ["phone-375", "tablet-768"]) s.repeat(t.id, s.job, v, "unavailable", NO_BROWSER);
        // As the run of 14 such checks ended on production: not one clear result.
        platform.repo.setJobStatus(s.job, "PARTIALLY_COMPLETED", partialNote({ testsValidated: 1, testsNeedingReview: 0, testsFailedValidation: 3 }, 4, true));
        const o = await s.outcome();
        const cause = (v: string) => Object.fromEntries(o.pages.map((x: any) => [x.path, x.cells[v].cause]));
        expect(cause("desktop")).toEqual({ "/": undefined, "/live": "unstable", "/cart": "sign-in", "/spa/": "test" });
        expect(cause("phone-375")).toEqual({ "/": "browser", "/live": "browser", "/cart": "browser", "/spa/": "browser" });
        expect(o.issues).toEqual([]);
        expect(responsiveModule.headline(o)).toBe("Nothing looks broken on desktop, 1 of 4 pages on 1 of 3 screen sizes");
        // Not tested is neither failed nor fine: the Workspace marks it, and the Projects list reads this same card.
        expect((await call(`/api/projects/${s.p}/workspace`)).body.agents[0]).toMatchObject({ status: "done", attention: true, headline: "Nothing looks broken on desktop, 1 of 4 pages on 1 of 3 screen sizes" });
        expect(uncheckedOf(o).sizes.map((u) => [u.cause, u.viewports.map((v) => v.id)])).toEqual([["browser", ["phone-375", "tablet-768"]]]);
        // The sizes said above are not said again page by page.
        expect(uncheckedOf(o).pages.map((u) => [u.cause, u.at.map((x) => `${x.path} ${x.viewport.id}`)])).toEqual([["unstable", ["/live desktop"]], ["sign-in", ["/cart desktop"]], ["test", ["/spa/ desktop"]]]);

        // A later run on today's sizes: the sizes nothing ever ran at are the old run's, kept on its own page.
        const later = await s.run(["mobile-m", "tablet-p"]);
        s.desktop(tests[0]!.id, later, true);
        for (const v of ["mobile-m", "tablet-p"]) s.repeat(tests[0]!.id, later, v, "passed");
        platform.repo.setJobStatus(later, "COMPLETED");
        expect((await s.outcome()).viewports.map((v: any) => v.id)).toEqual(["mobile-m", "tablet-p", "desktop"]);
        expect((await s.outcome(`?run=${s.job}`)).viewports.map((v: any) => v.id)).toEqual(["phone-375", "tablet-768", "desktop"]);
    });

    it("an earlier phone size's failure gives way once today's sizes ran; a size today's run left out stays", async () => {
        const s = await seeded("Responsive earlier sizes", ["phone-375", "mobile-l"]);
        const home = s.check("WEB-001", "/", "VALIDATED");
        s.repeat(home.id, s.job, "phone-375", "failed", "Click Pay - the button is covered");
        s.repeat(home.id, s.job, "mobile-chrome", "failed", "Click Pay - the button is covered");
        platform.repo.setJobStatus(s.job, "COMPLETED");
        expect((await s.outcome()).issues.map((i: any) => i.viewport)).toEqual(["phone-375", "mobile-chrome"]);
        const later = await s.run(["mobile-m"]);
        s.desktop(home.id, later, true);
        s.repeat(home.id, later, "mobile-m", "passed");
        platform.repo.setJobStatus(later, "COMPLETED");
        expect((await s.outcome()).issues.map((i: any) => i.viewport)).toEqual(["mobile-chrome"]);
    });

    it("a repeat that was sent to another page, or whose page never holds still, is no layout problem", async () => {
        const s = await seeded("Responsive not reached", ["mobile-m"]);
        const orders = s.check("WEB-001", "/orders", "VALIDATED");
        s.repeat(orders.id, s.job, "mobile-m", "failed", "3. Still on /orders: the page was not left for a sign-in page - Error: expect(page).toHaveURL(expected) failed");
        const news = s.check("WEB-002", "/news", "VALIDATED");
        s.repeat(news.id, s.job, "mobile-m", "failed", "2. Page matches its approved baseline screenshot - Error: Failed to take two consecutive stable screenshots.");
        platform.repo.setJobStatus(s.job, "COMPLETED");
        const o = await s.outcome();
        expect(o.issues).toEqual([]);
        expect(o.pages.map((x: any) => x.cells["mobile-m"].cause)).toEqual(["elsewhere", "unstable"]);
    });

    it("a changed page carries the approved picture it was compared with, and can be approved only while that run is the test's newest", async () => {
        const s = await seeded("Responsive approve", []);
        const repo = platform.repo;
        const cart = s.check("WEB-001", "/cart", "NEEDS_REVIEW", "Visual change: 840 pixels differ from the approved baseline.");
        const file = (kind: string, name: string, executionId?: string) => repo.addArtifact({ projectId: s.p, jobId: s.job, testId: cart.id, ...(executionId ? { executionId } : {}), kind, path: `${s.p}/x/${kind}/${name}`, size: 10 });
        file("baseline", "WEB-001-2.win32-chrome.png");
        const approved = file("baseline", "WEB-001-2.linux-chromium.png");
        file("visual-actual", "WEB-001-2.linux-chromium-actual.png", cart.execution);
        repo.setJobStatus(s.job, "COMPLETED");
        const cell = async () => (await s.outcome()).pages[0].cells.desktop;
        expect(await cell()).toMatchObject({ status: "changed", approved, approvable: true, testId: cart.id });
        repo.addExecution({ testId: cart.id, scriptId: null, jobId: null, attempt: 1, status: "failed", durationMs: 9, startedAt: new Date(Date.now() + 1000).toISOString(), steps: [] });
        expect(await cell()).toMatchObject({ status: "changed", approvable: false });
    });

    it("a run's page shows each desktop test as that run left it, not as a later run did", async () => {
        const s = await seeded("Responsive own results", []);
        const repo = platform.repo;
        const at = (ms: number) => new Date(Date.now() + ms).toISOString();
        const rerun = (testId: string, jobId: string, ms: number, error?: string) =>
            repo.addExecution({ testId, scriptId: null, jobId, attempt: 1, status: error ? "failed" : "passed", durationMs: 9, startedAt: at(ms), steps: error ? [{ index: 1, title: "2. Page matches its approved baseline screenshot", status: "failed", error }] : [] } as never);
        const ok = s.check("WEB-001", "/", "VALIDATED");
        const cart = s.check("WEB-002", "/cart", "VALIDATED");
        const live = s.check("WEB-003", "/live", "VALIDATED");
        const made = repo.insertTest({ projectId: s.p, suiteId: repo.getOrCreateSuite(s.p, "General", "general"), jobId: s.job, spec: visual("WEB-004", "/late"), framework: "playwright", validationStatus: "PENDING", meta: { visual: true } });
        repo.setJobStatus(s.job, "COMPLETED");
        // The second run finds the cart changed and /live moving; the third finds every page fine again.
        const second = await s.run([]);
        rerun(ok.id, second, 1000);
        rerun(cart.id, second, 1000, "Error: expect(page).toHaveScreenshot(expected) failed\n\n  840 pixels (ratio 0.01 of all image pixels) are different.");
        rerun(live.id, second, 1000, "Error: Failed to take two consecutive stable screenshots.");
        repo.setJobStatus(second, "PARTIALLY_COMPLETED");
        const third = await s.run([]);
        for (const id of [ok.id, cart.id, live.id, made]) {
            rerun(id, third, 2000);
            repo.updateTest(id, { validationStatus: "VALIDATED", reason: null });
        }
        repo.setJobStatus(third, "COMPLETED");
        const desktop = async (q: string) => Object.fromEntries((await s.outcome(q)).pages.map((x: any) => [x.path, x.cells.desktop.cause ?? x.cells.desktop.status]));
        expect(await desktop(`?run=${second}`)).toEqual({ "/": "same", "/cart": "changed", "/live": "unstable" });
        // Stopped before it opened /late: the later run's pass is not this run's.
        expect(await desktop(`?run=${s.job}`)).toEqual({ "/": "same", "/cart": "same", "/live": "same", "/late": "stopped" });
        for (const q of ["", `?run=${third}`]) expect(await desktop(q)).toEqual({ "/": "same", "/cart": "same", "/live": "same", "/late": "same" });
    });
});
