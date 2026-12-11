/**
 * Responsive UI runs seeded as the engine and preflight leave them (PF3 → PF4 contract, .scratch/preflight-responsive/CONTRACT.md §7):
 *
 *   run 1 (completed): a desktop visual check of / with its screenshot, and the responsive engine's report. That report covers / and /cart
 *          at small mobile 320×568, standard mobile 390×844, tablet portrait 768×1024 and laptop 1280×800. /cart could not be tested at
 *          tablet portrait (the browser for it could not start: infrastructure, not a finding). It has two findings: /cart scrolls
 *          sideways at 320 and again at 390, with a screenshot per step and one named screenshot that was not kept; and a tap target on
 *          / at 320. It also has two entries that must not become findings: one with no remediation, and one whose kind is an
 *          infrastructure error.
 *   run 2 (did not start): preflight blocked it because the browser dependencies are missing on the computer that runs the agent.
 *
 * Only APIs that exist at base 3bbd691e are used, so the same seed gives the "before" and "after" reports (PF4-RESULT.md).
 */
import { TestSpecSchema } from "../../src/engine/spec/schema.js";
import type { Platform } from "../../src/platform/bootstrap.js";
import { putText } from "../../src/platform/storage/object-store.js";
import { DEFAULT_JOB_OPTIONS } from "../../src/platform/repo.js";
import { testingAgentsOf } from "../../src/platform/testing-agents/routes.js";
import { addVariantExecution } from "../../src/platform/runs/variants-store.js";

export const PREFLIGHT_BLOCKED = "Preflight: this run did not start. ";
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

export interface Seeded {
    pid: string;
    run: string;
    blocked: string;
    shots: Record<string, string>;
}

export async function seedResponsive(platform: Platform, name = "Responsive shop"): Promise<Seeded> {
    const repo = platform.repo;
    const pid = repo.createProject({ name, platforms: ["web"], testingModes: ["agent"] }).id as string;
    await testingAgentsOf(platform).set(pid, ["responsive-ui"] as never, "test");
    const appId = repo.createApplication(pid, "http://localhost:6590", { ...DEFAULT_JOB_OPTIONS });
    const suite = repo.getOrCreateSuite(pid, "General", "general");
    const run = (await repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "responsive-ui", visual: true, variants: ["mobile-s", "mobile-m", "tablet-p", "laptop"] } as never)).id as string;
    const blocked = (await repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "responsive-ui" } as never)).id as string;

    // A desktop visual check, as before the rebuild.
    const spec = TestSpecSchema.parse({ testId: "WEB-001", title: "Page looks the same as its approved baseline (/)", kind: "web", type: "visual", priority: "high", steps: [{ action: "navigate", url: "/" }, { action: "assert", check: "screenshot", expected: 100 }], expectedResults: ["Same."] });
    const home = repo.insertTest({ projectId: pid, suiteId: suite, jobId: run, spec, framework: "playwright", validationStatus: "VALIDATED", meta: { visual: true } });
    const exec = repo.addExecution({ testId: home, scriptId: null, jobId: run, attempt: 1, status: "passed", durationMs: 900, startedAt: new Date().toISOString(), steps: [] });
    const shots: Record<string, string> = {};
    const image = async (key: string, file: string, testId?: string, executionId?: string) => {
        const rel = `${pid}/_artifacts/${run}/${file}`;
        await platform.store.put(rel, JPEG, { contentType: "image/jpeg" });
        shots[key] = repo.addArtifact({ projectId: pid, jobId: run, ...(testId ? { testId } : {}), ...(executionId ? { executionId } : {}), kind: "screenshot", path: rel, size: JPEG.length }) as string;
    };
    await image("homeDesktop", "home-desktop.png", home, exec);
    // A visual check recorded "skipped" at a size the engine measured / at (laptop is the Desktop column itself since MM-LIVE B6).
    addVariantExecution(repo.db, { testId: home, scriptId: null, jobId: run, variant: "tablet-p", status: "skipped", reason: "Visual comparisons are not repeated at this size; the layout checks cover it.", durationMs: 0, startedAt: new Date().toISOString(), steps: [] });
    // The engine's pictures (saveImageArtifact): `<route-slug>__<viewportId>-<w>x<h>__step<N>.jpg`; step 0 is the settled page.
    for (const [k, f] of Object.entries({
        home320: "home__mobile-s-320x568__step0.jpg",
        home390: "home__mobile-m-390x844__step0.jpg",
        home768: "home__tablet-p-768x1024__step0.jpg",
        home1280: "home__laptop-1280x800__step0.jpg",
        cart320: "cart__mobile-s-320x568__step0.jpg",
        cart390: "cart__mobile-m-390x844__step0.jpg",
        cart1280: "cart__laptop-1280x800__step0.jpg",
        cartStep1: "cart__mobile-s-320x568__step1.jpg",
        cartStep2: "cart__mobile-s-320x568__step2.jpg",
        cartStep2At390: "cart__mobile-m-390x844__step2.jpg",
        tap320: "home__mobile-s-320x568__step1.jpg",
    }))
        await image(k, f);

    const report = {
        version: 1,
        viewports: [
            { id: "mobile-s", label: "Small mobile", width: 320, height: 568, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
            { id: "mobile-m", label: "Standard mobile", width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 3 },
            { id: "tablet-p", label: "Tablet portrait", width: 768, height: 1024, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
            { id: "laptop", label: "Laptop", width: 1280, height: 800, isMobile: false, hasTouch: false, deviceScaleFactor: 1 },
        ],
        pages: [
            { path: "/", tested: ["mobile-s", "mobile-m", "tablet-p", "laptop"], notTested: [], shots: { "mobile-s": shots.home320, "mobile-m": shots.home390, "tablet-p": shots.home768, laptop: shots.home1280 } },
            { path: "/cart", signedIn: true, tested: ["mobile-s", "mobile-m", "laptop"], notTested: [{ viewport: "tablet-p", reason: "The browser for Tablet portrait could not start on the computer that runs this agent." }], shots: { "mobile-s": shots.cart320, "mobile-m": shots.cart390, laptop: shots.cart1280 } },
        ],
        coverageNotes: ["Breakpoint edges (900px) were probed on the first 3 of 7 measured page(s) only."],
        findings: [
            {
                id: "rf-1",
                title: "The cart scrolls sideways on small phones",
                path: "/cart",
                viewport: { id: "mobile-s", width: 320, height: 568 },
                alsoAt: [{ id: "mobile-m", width: 390, height: 844 }],
                kind: "overflow-x",
                observed: "The page is 412 px wide in a 320 px window; the order summary table sticks out on the right.",
                expected: "The page fits the window width with no sideways scrolling.",
                actual: "Visitors must scroll sideways to see the price column and the Checkout button.",
                steps: ["Open /cart in a 320×568 window with touch.", "Add a Travel mug to the cart.", "Scroll to the order summary."],
                evidence: [shots.cartStep1, shots.cartStep2, shots.cartStep2At390, "cart__mobile-s-320x568__step3.jpg"],
                severity: "high",
                impact: "Phone visitors cannot see the price column or reach Checkout without scrolling sideways, so some will give up.",
                confidence: "high",
                remediation: "Let the order summary table wrap or scroll inside its own box below 480 px (for example overflow-x: auto on its container).",
                selector: "table.order-summary",
            },
            {
                id: "rf-2",
                title: "The menu button is too small to tap",
                path: "/",
                viewport: { id: "mobile-s", width: 320, height: 568 },
                kind: "tap-target",
                observed: "The menu button is 24×24 px.",
                expected: "A control is at least 44×44 px on a touch screen.",
                actual: "The button is easy to miss with a finger.",
                steps: ["Open / in a 320×568 window with touch.", "Look at the menu button in the header."],
                evidence: [shots.tap320],
                severity: "low",
                impact: "Phone visitors may tap beside the menu button and need a second try.",
                confidence: "medium",
                remediation: "Give the menu button a 44×44 px tap area (padding) on touch screens.",
                selector: "header button.menu",
            },
            // Not findings: one without a remediation is never shown half, an infrastructure error is never an app bug.
            { id: "rf-bad", title: "Half a finding", path: "/", viewport: { id: "laptop", width: 1280, height: 800 }, kind: "overlap", observed: "x", expected: "y", actual: "z", steps: [], evidence: [], severity: "low", impact: "i", confidence: "low" },
            { id: "rf-infra", title: "Browser crashed", path: "/", viewport: { id: "tablet-p", width: 768, height: 1024 }, kind: "browser-crash", observed: "x", expected: "y", actual: "z", steps: [], evidence: [], severity: "high", impact: "i", confidence: "high", remediation: "r" },
        ],
    };
    const rel = `${pid}/_artifacts/${run}/responsive-1.json`;
    const saved = await putText(platform.store, rel, JSON.stringify(report));
    repo.addArtifact({ projectId: pid, jobId: run, kind: "responsive-report", path: rel, size: saved.size });
    repo.setJobStatus(run, "COMPLETED");

    // The preflight-blocked run: FAILED, nothing created, its preflight result in progress_json (CONTRACT.md §4.4–4.5).
    const preflight = {
        version: 1,
        agentId: "responsive-ui",
        mode: "generate",
        checkedAt: new Date().toISOString(),
        durationMs: 840,
        where: "runner",
        runnerName: "Asha's laptop",
        readiness: "blocked",
        blockedBy: "platform",
        reducedCoverage: [],
        // As runPreflight stores them: the browser rows are declared conditional (applied when the run explores in a browser).
        items: [
            { id: "browser.package", label: "Browser automation package", kind: "browser", level: "conditional", condition: "the run explores the application in a browser", result: "ready", owner: "platform", recovery: { attempted: false }, site: "executor", detected: "Playwright 1.65.0" },
            { id: "browser.binary", label: "Chromium", kind: "browser", level: "conditional", condition: "the run explores the application in a browser", result: "ready", owner: "platform", recovery: { attempted: false }, site: "executor" },
            {
                id: "browser.os-deps",
                label: "Browser dependencies",
                kind: "os-deps",
                level: "conditional", condition: "the run explores the application in a browser",
                result: "missing",
                owner: "platform",
                site: "executor",
                reason: "Chromium is installed but the system libraries it needs (libnss3, libatk-1.0) are missing.",
                remediation: "On that computer, run: sudo npx playwright install-deps chromium. Then run the agent again.",
                recovery: { attempted: false },
            },
            { id: "browser.launch", label: "Browser starts", kind: "browser", level: "conditional", condition: "the run explores the application in a browser", result: "skipped", owner: "platform", recovery: { attempted: false }, site: "executor" },
        ],
    };
    platform.repo.db.run("UPDATE generation_jobs SET progress_json = ? WHERE id = ?", JSON.stringify({ ...repo.getJob(blocked)!.progress, preflight }), blocked);
    repo.setJobStatus(blocked, "FAILED", `${PREFLIGHT_BLOCKED}Chromium is installed but the system libraries it needs (libnss3, libatk-1.0) are missing.`);
    return { pid, run, blocked, shots };
}
