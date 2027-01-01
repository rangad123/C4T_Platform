/**
 * Quality round 3, lane workflows (fast tier: no browser, no model). Expected values come from the owner's rules and the stated sources:
 *   - workflows-1: a journey a stated rule cites takes the rule's expected result as its end state, so its perturbations cite a source and a
 *     failing check of them is captured;
 *   - workflows-2: with data changes off no workflow pursuit is built at all (owner, 2026-11-21: no form is submitted without the switch);
 *   - workflows-4: a pursuit not finished as a new, empty account is written once more on the shared test account;
 *   - workflows-6: each stated end state is its own expected result;
 *   - workflows-7: an API document's chains are not browser objectives;
 *   - workflows-3 (owner 2026-12-18): a hand-off between accounts is pursued when the project has two test accounts, else skipped as needing one.
 */
import { describe, expect, it, vi } from "vitest";

/** The sign-ins of the test account mia@shop.test, made through the form (any other goes to the real sign-in). */
const signIns = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("../../../src/engine/discovery/auth.js", async (importOriginal) => {
    const real = await importOriginal<typeof import("../../../src/engine/discovery/auth.js")>();
    return { ...real, login: async (...a: Parameters<typeof real.login>) => (a[2].username === "mia@shop.test" ? (signIns.push({ ...a[2] }), { ok: true, mechanisms: [] }) : real.login(...a)) };
});
import { ModelFragmentSchema } from "../../../src/engine/intel/fragment.js";
import { merge } from "../../../src/engine/intel/merge.js";
import { openApiFragment } from "../../../src/engine/intel/sources/openapi.js";
import { objectivesFrom } from "../../../src/engine/explore/objectives.js";
import { scenarioFor, SKIP_REASONS } from "../../../src/engine/explore/perturb.js";
import { LEVEL_SETTINGS } from "../../../src/engine/levels.js";
import { switchableAccounts } from "../../../src/engine/identity/role-differences.js";
import { objectivePursuits, unsavedPursuit, writeFreshThenShared } from "../../../src/engine/orchestrator.js";
import { ACCESS_HELPER_SOURCE, CONTINUE_AS_HELPER_SOURCE } from "../../../src/engine/identity/access.js";
import { executeStep } from "../../../src/engine/web/interpreter.js";
import type { BrowserSession } from "../../../src/engine/discovery/browser.js";
import type { MailSource } from "../../../src/engine/auth/mail.js";
import type { Page } from "playwright";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import type { KnowledgeWorkflow } from "../../../src/engine/planning/planner.js";
import ts from "typescript";
import { readStepLine } from "../../../src/engine/dsl/parser.js";
import { printStep } from "../../../src/engine/dsl/printer.js";
import { playwrightGenerator } from "../../../src/engine/generators/playwright.js";
import { describeStep, ScenarioSchema, TestSpecSchema, type Step } from "../../../src/engine/spec/schema.js";
import { statedSource, type AuthorOutcome } from "../../../src/engine/web/author.js";
import { benchOpenApi } from "../../fixtures/bench-openapi.js";
import { c1eKnowledge } from "../../fixtures/bench-shop-c1e.js";

const budget = { steps: 30, minutes: 10, tokens: 300_000 };
const processed = (kind: string, ref: string) => ({ kind, ref, fingerprint: `sha-${ref}`, status: "processed", processedAt: "2026-12-18T00:00:00Z" });
const knowledgeOf = (w: { id: string; name: string; steps: Array<{ order: number; action: string }>; preconditions: string[]; postconditions: string[]; sourceType: string }): KnowledgeWorkflow =>
    ({ id: w.id, name: w.name, steps: w.steps.map((s) => ({ order: s.order, action: s.action })), preconditions: w.preconditions, postconditions: w.postconditions, sourceType: w.sourceType }) as KnowledgeWorkflow;
const thorough = LEVEL_SETTINGS.thorough;

describe("workflows-1: a journey a stated rule cites has that rule's expected result as its end state", () => {
    const crawl = ModelFragmentSchema.parse({
        source: processed("exploration", "https://shop.test"),
        model: { workflows: [{ id: "journey-1-pay", name: "Pay for an order", steps: [{ order: 0, action: "Open the order" }, { order: 1, action: "Click Pay" }], sourceType: "inferred", evidence: [{ kind: "page", ref: "/orders" }] }] },
    });
    const reading = ModelFragmentSchema.parse({
        source: processed("requirements", "requirements"),
        model: { contextSources: ["requirements"] },
        rules: [
            {
                ref: "R-pay",
                kind: "invariant",
                description: "An order is paid once",
                expected: "An order is paid once",
                sourceType: "requirement",
                sourceRef: "6.4",
                explicitness: "explicit",
                confidence: 0.9,
                entities: ["order"],
                workflows: ["journey-1-pay"],
                evidence: [{ kind: "quote", ref: "6.4#L1", excerpt: "An order can be paid only once" }],
                anchor: { text: "a".repeat(64), lines: "b".repeat(64) },
            },
        ],
    });

    it("the double-submit pursuit cites the source, and its failing check is stated", () => {
        const w = merge(undefined, [crawl, reading]).model.workflows.find((x) => x.id === "journey-1-pay")!;
        expect(w.postconditions).toEqual(["An order is paid once"]);
        const o = objectivesFrom({}, [], [knowledgeOf(w)], { maxObjectives: 10, budget }).objectives[0]!;
        const r = scenarioFor(o, "double_submit", { dataChanges: true, dataOperators: true, workflow: { postconditions: w.postconditions, steps: w.steps } });
        if (r.status !== "ready") throw new Error(r.reason);
        expect(r.scenario.expectedResults).toHaveLength(1);
        expect(r.scenario.expectedResults[0]).toContain("An order is paid once");
        expect(r.scenario.expectedResults[0]).toContain("(source: journey-1-pay)");
        expect(statedSource("expected:1", r.scenario, [])).toBe(true);
    });
});

describe("workflows-2: with data changes off, no workflow pursuit is built", () => {
    it("the C1e model builds no workflow pursuit; each workflow operator is skipped as data changes off", () => {
        const built = objectivePursuits(c1eKnowledge(), { maxObjectives: 500, steps: thorough.authoringMaxSteps, perObjective: thorough.exploration.perObjective, dataChanges: false, dataOperators: false, requiresAuth: true });
        expect(built.pursuits.filter((p) => p.objective.kind === "workflow").map((p) => p.id)).toEqual([]);
        const workflowIds = new Set(built.objectives.filter((o) => o.kind === "workflow").map((o) => o.id));
        const skipped = built.skipped.filter((s) => workflowIds.has(s.objectiveId));
        expect(skipped.some((s) => s.operator === "back")).toBe(true);
        expect(new Set(skipped.filter((s) => s.operator !== "direct_url" || s.reason !== SKIP_REASONS.noLaterPage).map((s) => s.reason))).toEqual(new Set([SKIP_REASONS.dataOff]));
    });

    it("with data changes on, back and refresh of a workflow run without the server's operator setting", () => {
        const built = objectivePursuits(c1eKnowledge(), { maxObjectives: 500, steps: thorough.authoringMaxSteps, perObjective: thorough.exploration.perObjective, dataChanges: true, dataOperators: false, requiresAuth: true });
        const ops = new Set(built.pursuits.filter((p) => p.objective.kind === "workflow").map((p) => p.operator));
        expect(ops.has("back") && ops.has("refresh")).toBe(true);
        expect(ops.has("double_submit")).toBe(false);
    });
});

describe("workflows-6: one expected result per stated end state", () => {
    it("a workflow with three postconditions gives three expected results, each cited", () => {
        const post = ["The confirmation shows the order number", "The order is listed in Order history as Placed", "The product's stock is lower by the quantity ordered"];
        const wf = { id: "WF-checkout", name: "Check out", steps: [{ order: 0, action: "Open the cart" }, { order: 1, action: "Place the order" }], preconditions: [], postconditions: post, sourceType: "requirement" };
        const o = objectivesFrom({}, [], [knowledgeOf(wf)], { maxObjectives: 10, budget }).objectives[0]!;
        const r = scenarioFor(o, "as_stated", { dataChanges: true, workflow: { postconditions: post, steps: wf.steps } });
        if (r.status !== "ready") throw new Error(r.reason);
        expect(r.scenario.expectedResults).toHaveLength(post.length);
        post.forEach((p, i) => {
            expect(r.scenario.expectedResults[i]).toContain(p);
            expect(r.scenario.expectedResults[i]).toContain("(source: WF-checkout)");
            expect(statedSource(`expected:${i + 1}`, r.scenario, [])).toBe(true);
        });
        expect(r.scenario.description).toContain("expected:1 to expected:3");
    });
});

describe("workflows-7: an API document's chains are not browser objectives", () => {
    it("bench-shop's own document plus one stated rule builds no workflow objective from an openapi chain", async () => {
        const f = openApiFragment(await benchOpenApi("bench-shop"), { ref: "http://127.0.0.1/openapi.json", now: "2026-12-18T00:00:00.000Z" });
        expect(f.model.workflows.length).toBeGreaterThan(0);
        const rule = { ref: "R-1", kind: "business", description: "Orders of 50 or more ship free", expected: "Shipping is free", explicitness: "explicit", workflows: [], status: "unverified" } as never;
        const { objectives } = objectivesFrom({}, [rule], f.model.workflows.map(knowledgeOf), { maxObjectives: 5, budget });
        expect(objectives.filter((o) => o.source.ref.startsWith("openapi-"))).toEqual([]);
        expect(objectives.map((o) => o.kind)).toEqual(["rule"]);
    });
});

describe("workflows-3 (owner 2026-12-18): a hand-off between accounts", () => {
    const leave = { ...knowledgeOf({ id: "WF-leave", name: "Approve a leave request", steps: [{ order: 0, action: "Employee submits a leave request" }, { order: 1, action: "Manager approves it" }, { order: 2, action: "Employee opens My requests" }], preconditions: ["Another user has submitted a leave request"], postconditions: ["The request shows Approved in My requests"], sourceType: "requirement" }), roles: ["employee", "manager"] };
    const pursue = (accounts?: string[]) =>
        objectivePursuits({ rules: [], workflows: [leave] }, { maxObjectives: 10, steps: thorough.authoringMaxSteps, perObjective: thorough.exploration.perObjective, dataChanges: true, dataOperators: false, requiresAuth: true, ...(accounts ? { accounts } : {}) });

    it("with two test accounts the as-stated pursuit is built and its scenario names both accounts and the switch", () => {
        const built = pursue(["employee", "manager"]);
        const p = built.pursuits.find((x) => x.operator === "as_stated");
        expect(p).toBeDefined();
        expect(p!.scenario.description).toContain("continueAs");
        expect(p!.scenario.description).toContain('test accounts: "employee", "manager"');
        expect(p!.scenario.description).toContain('the source names "employee", "manager"');
        // Written on the project's own accounts, so "main" is the same person while writing and replaying (review engine-a 2).
        expect(p!.handOff).toBe(true);
        expect(built.skipped.filter((s) => s.reason === SKIP_REASONS.secondAccount)).toEqual([]);
    });

    it("the project's own sign-in and one test account are two: offered as main and that account, so the hand-off is pursued", () => {
        const accounts = switchableAccounts([{ name: "manager", username: "lena@shop.test", password: "m-secret" }], { username: "emp@shop.test", password: "e-secret" });
        expect(accounts.map((a) => a.name)).toEqual(["main", "manager"]);
        expect(accounts[0]).toMatchObject({ username: "emp@shop.test", password: "e-secret" });
        expect(pursue(accounts.map((a) => a.name)).pursuits.some((p) => p.operator === "as_stated")).toBe(true);
        // One person under two names is one account.
        expect(switchableAccounts([{ name: "employee", username: "emp@shop.test", password: "e-secret" }], { username: "emp@shop.test", password: "e-secret" })).toEqual([]);
    });

    it("with fewer than two test accounts it is skipped as needing a second account", () => {
        const built = pursue();
        expect(built.pursuits).toEqual([]);
        expect(built.skipped.find((s) => s.operator === "as_stated")?.reason).toBe("needs a second account: the project has fewer than two test accounts");
        const rule = { ref: "R-share", kind: "access", description: "Sharing a note with another user", expected: "The note appears in the other user's Shared with me list", explicitness: "explicit", workflows: [], status: "unverified" } as never;
        const o = objectivesFrom({}, [rule], [], { maxObjectives: 10, budget }).objectives[0]!;
        expect(scenarioFor(o, "as_stated", { dataChanges: true, accounts: ["user"] })).toMatchObject({ status: "skipped", reason: SKIP_REASONS.secondAccount });
        expect(scenarioFor(o, "as_stated", { dataChanges: true, accounts: ["user", "colleague"] })).toMatchObject({ status: "ready", handOff: true });
    });
});

describe("workflows-3: the continueAs step", () => {
    const spec = TestSpecSchema.parse({ testId: "WEB-001", title: "Leave hand-off", kind: "web", steps: [{ action: "navigate", url: "/leave/new" }, { action: "continueAs", account: "manager" }, { action: "navigate", url: "/approvals" }] });

    it("is written as text both ways, and a script signs the account in after clearing the session", () => {
        const step = spec.steps[1]!;
        expect(describeStep(step)).toBe('Continue as the test account "manager"');
        const { description: _d, ...want } = step as Step & { description?: string };
        expect(readStepLine(printStep(step)!)!.step).toEqual(want);
        const script = playwrightGenerator.render(spec, { baseUrl: "http://shop.test" }).content;
        expect(script).toContain('await continueAs(page, BASE_URL, "manager");');
        expect(script.match(/async function continueAs\(/g)).toHaveLength(1);
        expect(script.match(/async function accessSignIn\(/g)).toHaveLength(1);
        // The script compiles (the helpers it needs are all there, once).
        const out = ts.transpileModule(script, { reportDiagnostics: true, compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
        expect(out.diagnostics ?? []).toEqual([]);
    });

    it("a script switches back to the project's own sign-in (main) with TEST_USERNAME and TEST_PASSWORD", () => {
        const accessEnv = new Function(`${ACCESS_HELPER_SOURCE}\nreturn accessEnv;`)() as (role: string) => { username: string; password: string };
        const env = { ...process.env };
        try {
            Object.assign(process.env, { TEST_USERNAME: "emp@shop.test", TEST_PASSWORD: "e-secret", TEST_MANAGER_USERNAME: "lena@shop.test", TEST_MANAGER_PASSWORD: "m-secret" });
            expect(accessEnv("main")).toMatchObject({ username: "emp@shop.test", password: "e-secret" });
            expect(accessEnv("manager")).toMatchObject({ username: "lena@shop.test", password: "m-secret" });
        } finally {
            process.env = env;
        }
    });

    it("an account name a script cannot read its details by is refused", () => {
        expect(() => TestSpecSchema.parse({ ...spec, steps: [{ action: "continueAs", account: "Line Manager" }] })).toThrow();
    });
});

describe("workflows-3 and -8: continueAs and email steps run one by one too (the writer, and the independence replays of a defect test)", () => {
    const base = "http://shop.test";
    /** A page and session that log what is done to them; no password field is ever shown (the saved sign-in holds). */
    function fakeSession() {
        const calls: string[] = [];
        let url = "about:blank";
        const page = {
            url: () => url,
            goto: async (u: string) => void calls.push(`goto ${(url = u)}`),
            reload: async () => void calls.push("reload"),
            evaluate: async (_fn: unknown, items?: Array<{ name: string; value: string }>) => void calls.push(items ? `localStorage ${items.map((i) => `${i.name}=${i.value}`).join(",")}` : "storage cleared"),
            locator: () => ({ count: async () => 0 }),
        };
        const session = { page, context: { clearCookies: async () => void calls.push("cookies cleared"), addCookies: async (c: Array<{ name: string }>) => void calls.push(`cookies ${c.map((x) => x.name).join(",")}`) } };
        return { calls, page: page as unknown as Page, session: session as unknown as BrowserSession, url: () => url };
    }
    // "Signed in by hand" (SSO, no password): the app keeps its token in localStorage.
    const saved = JSON.stringify({ cookies: [{ name: "sid", value: "s1", domain: "shop.test", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" }], origins: [{ origin: base, localStorage: [{ name: "token", value: "jwt-manager" }] }] });
    const manager = { name: "manager", username: "lena@shop.test", password: "", storageState: saved };

    it("continueAs signs the account in from its saved sign-in, its localStorage token included; without the accounts it is refused", async () => {
        const f = fakeSession();
        const step: Step = { action: "continueAs", account: "manager", description: "" };
        await executeStep(f.page, step, {}, base, 1_000, { accounts: { session: f.session, list: [manager] } });
        expect(f.calls).toEqual(["cookies cleared", "storage cleared", "cookies sid", `goto ${base}`, "localStorage token=jwt-manager", "reload"]);
        await expect(executeStep(f.page, step, {}, base)).rejects.toThrow("works only when the test runs");
    });

    it("continueAs through the sign-in form reads an emailed code from the project's test mailbox (review engine-a 3)", async () => {
        const f = fakeSession();
        const mail: MailSource = async () => undefined;
        await executeStep(f.page, { action: "continueAs", account: "manager", description: "" }, {}, base, 1_000, { accounts: { session: f.session, list: [{ name: "manager", username: "mia@shop.test", password: "m-secret" }] }, mailbox: { source: mail, since: 0 } });
        expect(signIns).toEqual([{ username: "mia@shop.test", password: "m-secret", mailbox: mail }]);
    });

    it("an email step opens the link of the mailbox's email", async () => {
        const f = fakeSession();
        const mail: MailSource = async (q) => (q.to === "qa+7@shop.test" ? { to: [q.to], from: "shop", subject: "Sign in", receivedAt: Date.now(), text: "Open http://shop.test/magic?t=abc to sign in.", html: "" } : undefined);
        await executeStep(f.page, { action: "email", to: "qa+{{unique}}@shop.test", use: "link", description: "" }, { unique: "7" }, base, 1_000, { mailbox: { source: mail, since: 0 } });
        expect(f.url()).toBe("http://shop.test/magic?t=abc");
    });

    it("a script's continueAs puts the saved localStorage back before it checks the sign-in", async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), "continue-as-"));
        try {
            const file = path.join(dir, "manager.json");
            await fs.writeFile(file, saved);
            const f = fakeSession();
            const p = { ...(f.page as unknown as object), context: () => (f.session as unknown as { context: object }).context };
            const signedIn: string[] = [];
            // A function made from text has no dynamic import: node:fs is handed in instead.
            const source = CONTINUE_AS_HELPER_SOURCE.replace('await import("node:fs")', "nodeFs");
            const continueAs = new Function("accessEnv", "accessSignIn", "nodeFs", `${source}\nreturn continueAs;`)(() => ({ saved: file }), async (_p: unknown, _b: string, role: string) => void signedIn.push(role), fsSync) as (p: unknown, base: string, role: string) => Promise<void>;
            await continueAs(p, base, "manager");
            expect(f.calls).toEqual(["cookies cleared", "storage cleared", "cookies sid", `goto ${base}`, "localStorage token=jwt-manager"]);
            expect(signedIn).toEqual(["manager"]);
        } finally {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });
});

describe("workflows-4: a pursuit not finished on a new account is written again on the shared one", () => {
    const scenario = (id: string) => ScenarioSchema.parse({ scenarioId: id, title: "Rule R-4", description: "A shipped order cannot be cancelled", category: "Exploration", expectedResults: ['"A Shipped order cannot be cancelled" (source: R-4)'] });
    const fresh = { scenario: scenario("fresh"), credentials: { username: "qa+new@example.com", password: "new" } };
    const shared = { scenario: scenario("shared"), credentials: { username: "demo@example.com", password: "demo" } };
    const assertStep: Step = { action: "assert", check: "visible", locator: { by: "text", value: "Cannot be cancelled" }, description: "Check" };
    const p = { operator: "as_stated" as const, check: {} };
    /** Blocked as the new account (it has no shipped order), complete as the shared one (it holds ord-1000, shipped). */
    const write = async (_s: unknown, c: { username: string } | undefined): Promise<AuthorOutcome> =>
        c?.username === "demo@example.com" ? { status: "complete", steps: [{ action: "navigate", url: "/orders/ord-1000", description: "Open" }, assertStep], testData: {}, explanation: "ok" } : { status: "blocked", steps: [], testData: {}, explanation: "The new account has no shipped order." };

    it("the shared account's complete test is what the pursuit keeps", async () => {
        const written: string[] = [];
        const r = await writeFreshThenShared(p, fresh, shared, async (s, c) => (written.push(c?.username ?? ""), write(s, c)), () => false);
        expect(written).toEqual(["qa+new@example.com", "demo@example.com"]);
        expect(r).toMatchObject({ retried: true, scenario: { scenarioId: "shared" }, outcome: { status: "complete" } });
        expect(unsavedPursuit(r.outcome, p, false)).toBeUndefined();
    });

    it("writes once when no new account was made, or when the exploration ended the pursuit", async () => {
        let n = 0;
        const count = async (s: unknown, c: { username: string } | undefined) => (n++, write(s, c));
        await writeFreshThenShared(p, { scenario: shared.scenario }, shared, count, () => false);
        await writeFreshThenShared(p, fresh, shared, count, () => true);
        expect(n).toBe(2);
    });
});
