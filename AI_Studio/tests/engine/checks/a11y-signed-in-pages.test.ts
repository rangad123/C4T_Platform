/**
 * Pages behind a sign-in, in the Accessibility and UX agents (AI-3; MM-LIVE a11yB/uxB: /cart, /orders and /orders/1003 were reported
 * "clean" and "healthy", though a visitor opening them is sent to /login, so the audit checked the sign-in page under their names).
 *  - A visitor's audit or health check of such a page says "Not checked: needs a sign-in": never clean, never a finding, never repaired.
 *  - With a sign-in, the page is audited signed in, and the result is the page's (not the sign-in page's).
 *
 * Browser-free: node scripts/with-lock.mjs tsc -- npx vitest run tests/engine/checks/a11y-signed-in-pages.test.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { formatA11yViolations, readA11yLine } from "../../../src/engine/a11y/audit.js";
import { a11yFinding, generateA11ySpecs, generateSignedInA11ySpecs, stayedStep } from "../../../src/engine/a11y/specs.js";
import { urlPatternRegex } from "../../../src/engine/web/checks.js";
import { renderScript } from "../../../src/engine/generators/index.js";
import { generateHealthSpecs, generateSignedInHealthSpecs } from "../../../src/engine/health/specs.js";
import { defaultAccount, modelCandidates, needsSignIn, type SignedInPlan } from "../../../src/engine/identity/signed-in.js";
import { TestSpecSchema, type TestSpec } from "../../../src/engine/spec/schema.js";
import type { AppModel, PageModel } from "../../../src/engine/understanding/app-model.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { classifyFailedRun } from "../../../src/engine/validation/validator.js";
import { outcome as a11yOutcome } from "../../../src/platform/agent-outcomes/accessibility.js";
import { outcome as uxOutcome } from "../../../src/platform/agent-outcomes/ux.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { DEFAULT_JOB_OPTIONS, type ValidationState } from "../../../src/platform/repo.js";
import { testingAgentsOf } from "../../../src/platform/testing-agents/routes.js";

const SITE = "http://127.0.0.1:7743";
const page = (p: string, type: PageModel["type"]): PageModel => ({ url: SITE + p, path: p, title: "", type, status: 200, depth: 1, headings: [], forms: [], components: [], aria: "", revealed: [], apiCalls: [] }) as unknown as PageModel;
// The practice store's shape: /cart sends a visitor to /login?next=%2Fcart; the crawl reached it signed in.
const model = { origin: SITE, url: SITE, pages: [page("/", "home"), page("/cart", "cart"), page("/login", "login")], authentication: { loggedIn: true } } as unknown as AppModel;
const plan: SignedInPlan = {
    form: { path: "/login", userCss: 'input[name="email"]:visible', passwordCss: 'input[name="password"]:visible', submit: { css: "form button" } },
    accounts: [{ account: defaultAccount(false), pages: [{ path: "/cart", name: "Your cart", label: "Cart", priority: "medium" }] }],
    gated: new Set(["/cart"]),
};

const spec = (d: unknown, n: number): TestSpec => TestSpecSchema.parse({ ...(d as object), testId: `WEB-${String(n).padStart(3, "0")}` });
const byPath = (specs: unknown[], p: string) => specs.find((d) => (d as TestSpec).title.includes(`(${p})`))!;
const stepIndex = (s: TestSpec) => s.steps.findIndex((x) => x.action === "assert" && x.check === "urlPattern");
/** The run of a visitor sent to the sign-in page: the address step fails. */
const redirected = (s: TestSpec): ScriptRun => ({
    testId: s.testId,
    status: "failed",
    durationMs: 900,
    failedStepIndex: stepIndex(s),
    error: 'expect(page).toHaveURL(expected)\nExpected pattern: /^[a-z][a-z0-9+.-]*:\\/\\/[^\\/]+\\/cart.*$/i\nReceived string: "http://127.0.0.1:7743/login?next=%2Fcart"',
    steps: [
        { index: 0, title: "Open /cart", status: "passed" },
        { index: stepIndex(s), title: s.steps[stepIndex(s)]!.description!, status: "failed", error: "Received string: http://127.0.0.1:7743/login?next=%2Fcart" },
    ],
    artifacts: [],
    responses: [],
});

describe("a visitor's check of a page behind a sign-in", () => {
    it("is 'not checked: needs a sign-in' (no repair, no finding) for the accessibility audit and the health check", () => {
        for (const s of [spec(byPath(generateA11ySpecs(model, { maxPages: 10 }), "/cart"), 1), spec(byPath(generateHealthSpecs(model, { maxPages: 10 }), "/cart"), 2)]) {
            expect(stepIndex(s)).toBe(2);
            const c = classifyFailedRun(s, redirected(s));
            expect(c?.status).toBe("FAILED_VALIDATION");
            expect(c?.reason).toMatch(/^Not checked: needs a sign-in\. Opening \/cart as a visitor led to another page/);
        }
    });
    it("the home page gets no address step (every address contains '/')", () => {
        expect(stepIndex(spec(byPath(generateA11ySpecs(model, { maxPages: 10 }), "/"), 3))).toBe(-1);
    });
});

describe("a visitor's check of a hash-routed page behind a sign-in (Juice Shop's /#/basket sends a visitor to /#/login)", () => {
    const hashModel = { origin: SITE, url: SITE, pages: [page("/", "home"), page("/#/basket", "cart"), page("/#/login", "login")], authentication: { loggedIn: true } } as unknown as AppModel;
    const basket = spec(byPath(generateA11ySpecs(hashModel, { maxPages: 10 }), "/#/basket"), 4);
    it("checks that the hash route is still the page, so the sign-in view is never audited under the basket's name", () => {
        const step = basket.steps[stepIndex(basket)] as { expected: string };
        expect(stepIndex(basket)).toBe(2);
        const re = urlPatternRegex(step.expected);
        expect(re.test(`${SITE}/#/basket`)).toBe(true);
        expect(re.test(`${SITE}/#/basket?q=apple`)).toBe(true);
        expect(re.test(`${SITE}/#/login`)).toBe(false);
    });
    it("keeps a query before the hash, which the page's real address still has", () => {
        const re = urlPatternRegex((stayedStep("/index.html?lang=en#/basket")[1] as { expected: string }).expected);
        expect(re.test(`${SITE}/index.html?lang=en#/basket`)).toBe(true);
        expect(re.test(`${SITE}/index.html?lang=en#/login`)).toBe(false);
    });
    it("says where it landed with its hash route: the sign-in view, so it needs a sign-in", () => {
        const run = redirected(basket);
        const landed = { ...run, error: `expect(page).toHaveURL(expected)\nReceived string: "${SITE}/#/login"`, steps: run.steps.map((s) => (s.status === "failed" ? { ...s, error: `Received string: "${SITE}/#/login"` } : s)) };
        expect(classifyFailedRun(basket, landed)?.reason).toMatch(/^Not checked: needs a sign-in\. Opening \/#\/basket as a visitor/);
    });
    it("a plain anchor or the bare hash home is no route: no address step", () => {
        expect(stayedStep("/#top")).toEqual([]);
        expect(stayedStep("/#/")).toEqual([]);
    });
});

describe("an audit that fails on five rules", () => {
    it("keeps every rule its message names, though the runner cut the failing step's copy of it at 800 characters", () => {
        const s = spec(byPath(generateA11ySpecs(model, { maxPages: 10 }), "/"), 5);
        const target = (n: number) => ({ target: [`#root > div.layout > main.content > section:nth-child(${n}) > div.card > p.lead`] });
        const rules = ["color-contrast", "image-alt", "label", "link-name", "button-name"].map((id) => ({ id, impact: "serious", help: `The ${id} rule's help text, as axe writes it for people to read`, nodes: [target(1), target(2), target(3), target(4)] }));
        const message = formatA11yViolations(rules, "serious")!;
        expect(message.length).toBeGreaterThan(800);
        const at = s.steps.findIndex((x) => x.action === "assert" && x.check === "a11y");
        const run: ScriptRun = { testId: s.testId, status: "failed", durationMs: 900, failedStepIndex: at, error: message.slice(0, 2000), steps: [{ index: at, title: "audit", status: "failed", error: message.slice(0, 800) }], artifacts: [], responses: [] };
        const named = a11yFinding(s, run)!.split("\n").map(readA11yLine).flatMap((r) => (r && "rule" in r ? [r.rule] : []));
        expect(named).toEqual(rules.map((r) => r.id));
    });
});

describe("a run that can sign in", () => {
    it("audits the page signed in, not as a visitor", () => {
        const anon = generateA11ySpecs(model, { maxPages: 10, excludePaths: plan.gated }).map((d) => (d as TestSpec).title);
        expect(anon.some((t) => t.includes("(/cart)"))).toBe(false);
        const [signed] = generateSignedInA11ySpecs(plan, { allRules: true });
        const s = spec(signed, 4);
        expect(s.title).toBe("Cart page has no serious+ accessibility violations (/cart) (signed in as the default account)");
        expect(s.tags).toEqual(expect.arrayContaining(["signed-in", "a11y-all-rules"]));
        const navs = s.steps.filter((x) => x.action === "navigate").map((x) => (x as { url: string }).url);
        expect(navs).toEqual(["/login", "/cart"]);
        expect(s.steps.at(-1)).toMatchObject({ action: "assert", check: "a11y" });
    });
});

describe("a run that signs in, and a page with a password form of its own (bench-practice-12)", () => {
    // The practice store's /account (profile and change of password) is read as a sign-up page; /signup is one.
    const store = { ...model, pages: [...model.pages, page("/account", "register"), page("/signup", "register")] } as AppModel;
    const view = (finalPath: string) => ({ status: 200, finalPath, hasPasswordField: true, text: "" });
    it("/account is a candidate for a signed-in audit, and the visitor's trip to the sign-in page is what counts", () => {
        expect(modelCandidates(store, "/login").map((k) => k.page.path)).toContain("/account");
        expect(needsSignIn("/account", "/login", view("/login"), true)).toBe(true);
        // A sign-up page a visitor opens shows its own password form: that is not a sign-in.
        expect(needsSignIn("/signup", "/login", view("/signup"), true)).toBe(false);
    });
    it("a visitor's audit the run could not reach does not ask for sign-in details the project has", () => {
        const s = spec(byPath(generateA11ySpecs(model, { maxPages: 10, signsIn: true }), "/cart"), 5);
        const reason = classifyFailedRun(s, redirected(s))!.reason;
        expect(reason).toMatch(/^Not checked: needs a sign-in\. Opening \/cart as a visitor led to another page/);
        expect(reason).not.toContain("Add the project's sign-in details");
    });
});

describe("page health in a run that can sign in (r4-bps-9: the full pipeline checked /cart and /orders as a visitor)", () => {
    it("checks the page signed in, judging only that page (not the sign-in page before it), and leaves it out of the visitor's checks", () => {
        expect(generateHealthSpecs(model, { maxPages: 10, excludePaths: plan.gated }).some((d) => d.title.includes("(/cart)"))).toBe(false);
        const s = spec(generateSignedInHealthSpecs(plan)[0], 6);
        expect(s.title).toBe("Cart page is healthy: no script errors, failed requests or broken links (/cart) (signed in as the default account)");
        expect(s.tags).toContain("signed-in");
        expect(s.steps.filter((x) => x.action === "navigate").map((x) => (x as { url: string }).url)).toEqual(["/login", "/cart"]);
        expect(s.steps.at(-1)).toMatchObject({ action: "assert", check: "pageBasics" });
        const content = renderScript(s, "playwright", { baseUrl: SITE }).content;
        expect(content).toContain('healthOnlyPage(health, "/cart");');
        expect(content.indexOf("healthOnlyPage(health,")).toBeLessThan(content.indexOf('healthAssert(page, health, "noConsoleErrors")'));
    });
    it("a visitor's health check the run could not reach does not ask for sign-in details the project has", () => {
        const s = spec(byPath(generateHealthSpecs(model, { maxPages: 10, signsIn: true }), "/cart"), 7);
        expect(classifyFailedRun(s, redirected(s))!.reason).not.toContain("Add the project's sign-in details");
    });
});

// ── the outcomes ──
let platform: Platform;
let dir = "";
let pid = "";
let n = 10;
function store(jobId: string, s: TestSpec, status: ValidationState, reason: string) {
    const suite = platform.repo.getOrCreateSuite(pid, "Web", "web");
    const id = platform.repo.insertTest({ projectId: pid, suiteId: suite, jobId, spec: { ...s, testId: `WEB-${++n}` }, framework: "playwright", validationStatus: "PENDING", meta: {} });
    platform.repo.updateTest(id, { validationStatus: status, reason });
}

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-a11y-signed-in-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: "a11y-signed-in-key", LLM_PROVIDER: "anthropic", SECRET_KEY: "a11y-signed-in-secret-0123456789" } as never));
    pid = platform.repo.createProject({ name: "Signed-in Store", platforms: ["web"], testingModes: ["agent"] }).id as string;
    await testingAgentsOf(platform).set(pid, ["accessibility", "ux"] as never, "test");
    platform.repo.createApplication(pid, SITE, { ...DEFAULT_JOB_OPTIONS });
    const appId = platform.repo.getLatestApplicationPublic(pid)!.id as string;
    const visitor = await platform.repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "accessibility" as never });
    platform.repo.setJobStatus(visitor.id, "COMPLETED");
    const uxRun = await platform.repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "ux" as never });
    platform.repo.setJobStatus(uxRun.id, "COMPLETED");
    for (const [jobId, specs] of [[visitor.id, generateA11ySpecs(model, { maxPages: 10 })], [uxRun.id, generateHealthSpecs(model, { maxPages: 10 })]] as const) {
        const s = spec(byPath([...specs], "/cart"), 9);
        store(jobId, s, "FAILED_VALIDATION", classifyFailedRun(s, redirected(s))!.reason);
    }
}, 60_000);

afterAll(() => {
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe("the outcomes", () => {
    it("Accessibility and UX list /cart as not checked, needing a sign-in: never clean or healthy", async () => {
        const ctx = (agent: string) => ({ p: platform, projectId: pid, runs: platform.repo.listJobs(pid).filter((j) => (j.options as { agentId?: string }).agentId === agent) }) as never;
        const a = await a11yOutcome.outcome(ctx("accessibility"));
        expect(a.pages.find((p) => p.path === "/cart")).toMatchObject({ state: "not-checked", note: expect.stringMatching(/^Not checked: needs a sign-in\./) });
        expect(a.counts).toMatchObject({ clean: 0, issues: 0, notChecked: 1 });
        const u = await uxOutcome.outcome(ctx("ux"));
        expect(u.pages.find((p) => p.path === "/cart")).toMatchObject({ state: "not-checked", note: expect.stringMatching(/^Not checked: needs a sign-in\./) });
        expect(u.counts).toMatchObject({ healthy: 0, problems: 0, notChecked: 1 });
    });
    it("a signed-in audit's result is the page's: /cart with its issues, not /login", async () => {
        const appId = platform.repo.getLatestApplicationPublic(pid)!.id as string;
        const signedRun = await platform.repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, agentId: "accessibility" as never });
        platform.repo.setJobStatus(signedRun.id, "COMPLETED");
        store(signedRun.id, spec(generateSignedInA11ySpecs(plan)[0], 20), "NEEDS_REVIEW", 'Accessibility audit failed: 1 WCAG rule violated at "serious" impact or above\n- label [critical]: Form elements must have labels (1 node: input#qty)');
        const ctx = { p: platform, projectId: pid, runs: platform.repo.listJobs(pid).filter((j) => (j.options as { agentId?: string }).agentId === "accessibility") } as never;
        const a = await a11yOutcome.outcome(ctx);
        expect(a.pages.find((p) => p.path === "/cart")).toMatchObject({ state: "issues", issues: [{ rule: "label", severity: "critical" }] });
        expect(a.pages.some((p) => p.path === "/login")).toBe(false);
    });
});
