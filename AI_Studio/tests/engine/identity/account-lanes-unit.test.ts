/**
 * One lane per account (queue row 181a): scenarios and saved tests that sign in as the same account share that account's server-side
 * state (cart, discount, profile), so they never run at the same time; signed-out ones and other accounts' ones still run in parallel,
 * and the pool never runs more than its limit at once.
 *   - mapLanes (engine/context.ts): the scheduler the authoring pool uses;
 *   - validateBatch (lanes on by default): the replays of saved tests, keyed by the account the test signs in as, through a fake executor;
 *   - the strength check's fault replays (scoreTests) and the browser / condition checks (runVariantChecks), the same way (row 189);
 *   - scenarioAccountLane: the account a planned scenario will sign in as, read before it is written (row 189).
 * No browser, no AI.
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { mapLanes, type EngineContext } from "../../../src/engine/context.js";
import type { ScriptExecutor } from "../../../src/engine/frameworks/index.js";
import { TestSpecSchema, type Step } from "../../../src/engine/spec/schema.js";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { validateBatch } from "../../../src/engine/validation/validator.js";
import { testAccountLane } from "../../../src/engine/validation/lanes.js";
import { scenarioAccountLane } from "../../../src/engine/validation/lanes.js";
import { runVariantChecks } from "../../../src/engine/validation/variants.js";
import { scoreTests } from "../../../src/engine/mutation/faults.js";
import { ScenarioSchema } from "../../../src/engine/spec/schema.js";
import { FRESH_ACCOUNT_PRECONDITION, freshAccountScenario, writtenOnFreshAccount } from "../../../src/engine/explore/clean-account.js";

type Span = { id: string; lane: string | undefined; start: number; end: number };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const overlaps = (a: Span, b: Span) => a.start < b.end && b.start < a.end;
/** The most spans open at one moment. */
const peak = (spans: Span[]) => Math.max(...spans.map((s) => spans.filter((o) => o.start <= s.start && s.start < o.end).length));

describe("mapLanes: one lane per account", () => {
    // 3 scenarios as the main account, 1 as bob, 2 signed out (the proposal's shape), limit 3.
    const items = [
        { id: "M1", lane: "main" },
        { id: "F1", lane: undefined },
        { id: "M2", lane: "main" },
        { id: "R1", lane: "role:bob" },
        { id: "M3", lane: "main" },
        { id: "F2", lane: undefined },
    ];

    it("never overlaps one account, overlaps other accounts and signed-out work, stays within the limit, keeps lane order and result order", async () => {
        const spans: Span[] = [];
        let open = 0;
        let most = 0;
        const results = await mapLanes(items, 3, (i) => i.lane, async (i, index) => {
            const s: Span = { id: i.id, lane: i.lane, start: performance.now(), end: Infinity };
            spans.push(s);
            most = Math.max(most, ++open);
            await sleep(i.lane === "main" ? 40 : 60);
            open--;
            s.end = performance.now();
            return `${i.id}@${index}`;
        });

        expect(results.map((r) => (r.ok ? r.value : "error"))).toEqual(["M1@0", "F1@1", "M2@2", "R1@3", "M3@4", "F2@5"]);
        expect(most).toBeLessThanOrEqual(3);
        expect(peak(spans)).toBeLessThanOrEqual(3);
        const main = spans.filter((s) => s.lane === "main");
        for (const a of main) for (const b of main) if (a !== b) expect(overlaps(a, b), `${a.id} and ${b.id} ran at the same time`).toBe(false);
        // Within the lane, plan order is kept.
        expect(main.map((s) => s.id)).toEqual(["M1", "M2", "M3"]);
        // The other account and the signed-out scenarios run beside the main account's.
        const by = (id: string) => spans.find((s) => s.id === id)!;
        expect(main.some((m) => overlaps(m, by("R1")))).toBe(true);
        expect(main.some((m) => overlaps(m, by("F1")))).toBe(true);
        expect(main.some((m) => overlaps(m, by("F2")))).toBe(true);
        // Signed-out scenarios overlap each other too: they have no lane.
        expect(overlaps(by("F1"), by("F2")) || spans.filter((s) => s.lane !== "main").length < 2).toBe(true);
    });

    it("the longest lane starts first, so it is not left to run alone at the end", async () => {
        const started: string[] = [];
        await mapLanes([{ id: "F1" }, { id: "F2" }, { id: "M1", lane: "main" }, { id: "M2", lane: "main" }], 1, (i) => i.lane, async (i) => void started.push(i.id));
        expect(started[0]).toBe("M1");
        expect(started.indexOf("M1")).toBeLessThan(started.indexOf("M2"));
    });

    it("signed-out work alone runs as wide as the limit, and a failure is kept for its item without stopping its lane", async () => {
        let open = 0;
        let most = 0;
        const out = await mapLanes([1, 2, 3, 4, 5], 3, () => undefined, async (n) => {
            most = Math.max(most, ++open);
            await sleep(20);
            open--;
            return n;
        });
        expect(most).toBe(3);
        expect(out.map((r) => r.ok && r.value)).toEqual([1, 2, 3, 4, 5]);

        const lane = await mapLanes(["a", "b"], 2, () => "main", async (s) => {
            if (s === "a") throw new Error("boom");
            return s;
        });
        expect(lane[0]).toMatchObject({ ok: false, item: "a" });
        expect(lane[1]).toEqual({ ok: true, value: "b" });
    });
});

const signIn = (who?: string): Step[] => [
    { action: "navigate", url: "/login" },
    { action: "fill", locator: { by: "label", value: "Email" }, value: who ? `{{credentials.${who}.username}}` : "{{credentials.username}}" },
    { action: "fill", locator: { by: "label", value: "Password" }, value: who ? `{{credentials.${who}.password}}` : "{{credentials.password}}" },
    { action: "click", locator: { by: "role", role: "button", value: "Sign in" } },
] as Step[];
const spec = (n: number, steps: Step[]) =>
    TestSpecSchema.parse({ testId: `WEB-${String(n).padStart(3, "0")}`, title: `Test ${n}`, kind: "web", steps: [...steps, { action: "navigate", url: "/cart" }] });

describe("testAccountLane: the account a saved test signs in as", () => {
    it("main for the project's account, role:<name> for a named one, none for a signed-out test", () => {
        expect(testAccountLane({ spec: spec(1, signIn()) })).toBe("main");
        expect(testAccountLane({ spec: spec(2, signIn("bob")) })).toBe("role:bob");
        expect(testAccountLane({ spec: spec(3, []) })).toBeUndefined();
        // A hand-written script is read the same way.
        expect(testAccountLane({ spec: spec(4, []), custom: { filename: "t.spec.ts", content: "await page.fill('#e', process.env.TEST_USERNAME!)" } })).toBe("main");
        expect(testAccountLane({ spec: spec(5, []), custom: { filename: "t.spec.ts", content: "await page.fill('#e', process.env.TEST_BOB_USERNAME!)" } })).toBe("role:bob");
    });

    // r4-flaky-1: an API call with the default sign-in is made as the project's account (or testData.signInAs): it shares that account's
    // cart with the web tests, so it is in their lane. Measured: cart API tests beside the web cart tests changed the web test's total.
    it("an API test that sends the sign-in is in its account's lane; one that sends none is not", () => {
        const api = (n: number, auth: "default" | "none", signInAs?: string) =>
            TestSpecSchema.parse({ testId: `API-00${n}`, title: `Api ${n}`, kind: "api", testData: signInAs ? { signInAs } : {}, steps: [{ action: "request", method: "POST", path: "/api/cart/items", auth, body: { productId: "p1" } }] });
        expect(testAccountLane({ spec: api(1, "default") })).toBe("main");
        expect(testAccountLane({ spec: api(2, "default", "bob") })).toBe("role:bob");
        expect(testAccountLane({ spec: api(3, "none") })).toBeUndefined();
        // A run with nothing to sign in as the project's account with: its default sign-in sends nothing, so it shares no account.
        expect(testAccountLane({ spec: api(4, "default") }, false)).toBeUndefined();
        expect(testAccountLane({ spec: api(5, "default", "bob") }, false)).toBe("role:bob");
        // Reads change nothing on the account, so they never wait in its lane.
        const read = TestSpecSchema.parse({ testId: "API-006", title: "Api 6", kind: "api", testData: { signInAs: "bob" }, steps: [{ action: "request", method: "GET", path: "/api/cart" }, { action: "request", method: "HEAD", path: "/api/cart" }] });
        expect(testAccountLane({ spec: read })).toBeUndefined();
        expect(testAccountLane({ spec: { ...read, testData: {} } })).toBeUndefined();
    });
});

describe("validateBatch: replays of one account never overlap", () => {
    const config = loadConfig({});
    const ctx: EngineContext = { config, llm: undefined as never, emit: () => undefined };
    const model = { pages: [], apis: [] } as unknown as AppModel;
    const tests = [
        { id: 1, steps: signIn() },
        { id: 2, steps: [] },
        { id: 3, steps: signIn() },
        { id: 4, steps: signIn("bob") },
        { id: 5, steps: signIn() },
        { id: 6, steps: [] },
    ].map((t) => ({ spec: spec(t.id, t.steps), framework: "playwright" as const }));
    const laneOf = (testId: string) => ({ "WEB-001": "main", "WEB-003": "main", "WEB-005": "main", "WEB-004": "role:bob" })[testId];

    /** A fake executor that records when each script of each call ran; WEB-001 fails its first run (so it is run again, inside the lane). */
    function recording() {
        const spans: Span[] = [];
        const runs = new Map<string, number>();
        const executor: ScriptExecutor = {
            name: "fake",
            async execute(_adapter, batch, _env, opts) {
                // A call runs its scripts `workers` at a time, as Playwright does.
                const out: ScriptRun[] = [];
                const queue = [...batch.scripts];
                await Promise.all(
                    Array.from({ length: Math.min(opts.workers, queue.length) }, async () => {
                        for (let s = queue.shift(); s; s = queue.shift()) {
                            const span: Span = { id: s.testId, lane: laneOf(s.testId), start: performance.now(), end: Infinity };
                            spans.push(span);
                            await sleep(30);
                            span.end = performance.now();
                            const n = (runs.get(s.testId) ?? 0) + 1;
                            runs.set(s.testId, n);
                            const failed = s.testId === "WEB-001" && n === 1;
                            out.push({ testId: s.testId, status: failed ? "failed" : "passed", durationMs: 30, failedStepIndex: failed ? 0 : -1, steps: [], artifacts: [], responses: [], ...(failed ? { error: "flaky" } : {}) });
                        }
                    }),
                );
                return batch.scripts.map((s) => out.find((r) => r.testId === s.testId)!);
            },
        };
        return { spans, runs, executor };
    }

    it("by default, same-account replays (first runs and re-runs) never overlap; other accounts and signed-out tests do; at most `workers` at once", async () => {
        const { spans, runs, executor } = recording();
        const outcomes = await validateBatch(
            ctx,
            { scratchDir: config.scratchDir, env: { baseUrl: "http://127.0.0.1:1", headless: true }, render: { baseUrl: "http://127.0.0.1:1" }, model, maxRepairAttempts: 0, workers: 3, retryFailures: 1, executor },
            tests.map((t) => ({ ...t })),
            { async onAttempt() {}, async onFinal() {} },
        );
        expect(outcomes.map((o) => o.spec.testId)).toEqual(tests.map((t) => t.spec.testId));
        expect(runs.get("WEB-001")).toBe(2);
        expect(peak(spans)).toBeLessThanOrEqual(3);
        const main = spans.filter((s) => s.lane === "main");
        expect(main).toHaveLength(4);
        for (const a of main) for (const b of main) if (a !== b) expect(overlaps(a, b), `${a.id} and ${b.id} replayed at the same time`).toBe(false);
        // Order within the lane: WEB-001's first run comes before WEB-003's and WEB-005's.
        expect(main[0]!.id).toBe("WEB-001");
        expect(main.findIndex((s) => s.id === "WEB-003")).toBeLessThan(main.findIndex((s) => s.id === "WEB-005"));
        const free = spans.filter((s) => s.lane === undefined);
        expect(free.some((f) => main.some((m) => overlaps(f, m)))).toBe(true);
        expect(spans.filter((s) => s.lane === "role:bob").some((r) => main.some((m) => overlaps(r, m)))).toBe(true);
    });

    it("with accountLanes false the batch runs as before: one call, every test at once up to the workers", async () => {
        const { spans, executor } = recording();
        await validateBatch(
            ctx,
            { scratchDir: config.scratchDir, env: { baseUrl: "http://127.0.0.1:1", headless: true }, render: { baseUrl: "http://127.0.0.1:1" }, model, maxRepairAttempts: 0, workers: 3, executor, accountLanes: false },
            tests.map((t) => ({ ...t })),
            { async onAttempt() {}, async onFinal() {} },
        );
        const main = spans.filter((s) => s.lane === "main");
        expect(main.some((a) => main.some((b) => a !== b && overlaps(a, b)))).toBe(true);
    });
});

/**
 * A fake Playwright: runs every script once per project, `workers` at a time, and records each run's span. The lane is read from the
 * rendered script (TEST_USERNAME: the project's account).
 */
function fakePlaywright(failAll = false) {
    const spans: Span[] = [];
    const executor: ScriptExecutor = {
        name: "fake",
        async execute(_adapter, batch, _env, opts) {
            const jobs = batch.scripts.flatMap((s) => (opts.projects?.length ? opts.projects.map((p) => ({ s, variant: p.name })) : [{ s, variant: undefined as string | undefined }]));
            const out = new Map<object, ScriptRun>();
            const queue = [...jobs];
            await Promise.all(
                Array.from({ length: Math.min(opts.workers, queue.length) }, async () => {
                    for (let j = queue.shift(); j; j = queue.shift()) {
                        const span: Span = { id: `${j.s.testId}${j.variant ? `@${j.variant}` : ""}`, lane: /TEST_USERNAME/.test(j.s.content) ? "main" : undefined, start: performance.now(), end: Infinity };
                        spans.push(span);
                        await sleep(25);
                        span.end = performance.now();
                        out.set(j, { testId: j.s.testId, status: failAll ? "failed" : "passed", durationMs: 25, failedStepIndex: failAll ? 1 : -1, steps: failAll ? [{ index: 1, title: "check", status: "failed" }] : [], artifacts: [], responses: [], ...(j.variant ? { variant: j.variant } : {}) } as ScriptRun);
                    }
                }),
            );
            return jobs.map((j) => out.get(j)!);
        },
    };
    return { spans, executor };
}
const checked = (n: number, signsIn: boolean) =>
    spec(n, [...(signsIn ? signIn() : []), { action: "navigate", url: "/cart" }, { action: "assert", check: "text", locator: { by: "css", value: "#total" }, expected: "Total: $25.00" }] as Step[]);
const noOverlapIn = (spans: Span[]) => {
    const main = spans.filter((s) => s.lane === "main");
    for (const a of main) for (const b of main) if (a !== b) expect(overlaps(a, b), `${a.id} and ${b.id} ran at the same time`).toBe(false);
    return main;
};

describe("the strength check and the browser checks keep one lane per account", () => {
    const config = loadConfig({});
    const ctx: EngineContext = { config, llm: undefined as never, emit: () => undefined };

    it("fault replays (scoreTests): no two of the account's replays overlap, its own faults included; signed-out ones run beside them", async () => {
        const { spans, executor } = fakePlaywright(true);
        const specs = [checked(11, true), checked(12, false), checked(13, true), checked(14, false)];
        const scores = await scoreTests(ctx, { scratchDir: config.scratchDir, env: { baseUrl: "http://127.0.0.1:1", headless: true }, render: { baseUrl: "http://127.0.0.1:1" }, workers: 3, executor }, specs);
        expect([...scores.values()].every((s) => s && s.caught === s.total && s.total > 1)).toBe(true);
        const main = noOverlapIn(spans);
        expect(main.length).toBeGreaterThan(2);
        expect(peak(spans)).toBeLessThanOrEqual(3);
        const free = spans.filter((s) => s.lane === undefined);
        expect(free.some((f) => main.some((m) => overlaps(f, m)))).toBe(true);
    });

    it("browser / condition checks (runVariantChecks): one account's tests never overlap, on one variant or across two; signed-out ones do", async () => {
        const { spans, executor } = fakePlaywright();
        const tests = [checked(21, true), checked(22, false), checked(23, true), checked(24, false)].map((s) => ({ handle: { id: s.testId } as never, spec: s, validationStatus: "VALIDATED" }));
        const sink = { counters: async () => undefined, recordVariant: async () => undefined } as never;
        const summary = await runVariantChecks(ctx, { scratchDir: config.scratchDir, env: { baseUrl: "http://127.0.0.1:1", headless: true }, render: { baseUrl: "http://127.0.0.1:1" }, workers: 3, executor, sink, detect: () => ({ chromium: true, firefox: true, webkit: true }) }, tests, ["dark", "locale"]);
        expect(summary.cells.passed).toBe(8);
        const main = noOverlapIn(spans);
        expect(main).toHaveLength(4);
        expect(peak(spans)).toBeLessThanOrEqual(2);
        expect(spans.filter((s) => s.lane === undefined).some((f) => main.some((m) => overlaps(f, m)))).toBe(true);
    });
});

describe("scenarioAccountLane: the account a planned scenario will sign in as", () => {
    const plan = (o: Record<string, unknown>) => ScenarioSchema.parse({ scenarioId: "S-001", title: "A scenario", description: "Open the shop", category: "Shop", expectedResults: ["The shop is shown"], ...o });
    it("its named account, or main when it needs the account or its plan types the account's sign-in; none otherwise", () => {
        expect(scenarioAccountLane(plan({ role: "Bob-Admin" }), "Bob-Admin", true)).toBe("role:bob_admin");
        expect(scenarioAccountLane(plan({ requiresAuth: true }), undefined, true)).toBe("main");
        // A sign-in or registration test: requiresAuth is false, but its plan names the account (as C1c's WEB-001/002/006/015 did).
        expect(scenarioAccountLane(plan({ requiredData: ["{{credentials.username}}", "{{credentials.password}}"] }), undefined, true)).toBe("main");
        expect(scenarioAccountLane(plan({ requiredData: ["Email: {{credentials.username}}"] }), undefined, true)).toBe("main");
        expect(scenarioAccountLane(plan({ description: "Sign in as {{ credentials.username }} and open the cart" }), undefined, true)).toBe("main");
        // Signed out, or with throwaway data of its own.
        expect(scenarioAccountLane(plan({ requiredData: ["Email: qa+{{unique}}@example.com", "Password: Abc1234"] }), undefined, true)).toBeUndefined();
        expect(scenarioAccountLane(plan({}), undefined, true)).toBeUndefined();
        // The job did not sign in: nobody shares the account.
        expect(scenarioAccountLane(plan({ requiresAuth: true }), undefined, false)).toBeUndefined();
    });
});

describe("validateBatch: a test written as a newly registered account runs as one again (row 235, lane I)", () => {
    const config = loadConfig({});
    const ctx: EngineContext = { config, llm: undefined as never, emit: () => undefined };
    const model = { pages: [], apis: [] } as unknown as AppModel;
    const fresh = TestSpecSchema.parse({ ...spec(1, signIn()), preconditions: [FRESH_ACCOUNT_PRECONDITION] });
    const shared = spec(2, signIn());
    const signup = { signupPath: "/register", loginPath: "/login" };

    /** A fake executor that records the options of each call and the scripts in it; `refuseFresh`: it throws on a fresh-account call (an old runner). */
    function calls(o: { refuseFresh?: boolean; registered?: boolean } = {}) {
        const seen: Array<{ ids: string[]; attempts?: number; freshAccount?: unknown }> = [];
        const executor: ScriptExecutor = {
            name: "fake",
            async execute(_adapter, batch, _env, opts) {
                seen.push({ ids: batch.scripts.map((s) => s.testId), ...(opts.attempts !== undefined ? { attempts: opts.attempts } : {}), ...(opts.freshAccount ? { freshAccount: opts.freshAccount } : {}) });
                if (opts.freshAccount && o.refuseFresh) throw new Error("Your runner is too old to verify findings");
                // As validation/runner.ts runAttempts notes the account of an attempt.
                const note = opts.freshAccount ? [o.registered === false ? "Attempt 1 of 1 (shared account): on the shared test account (a new account could not be registered: no sign-up form)" : "Attempt 1 of 1 (clean state): as a newly registered account"] : undefined;
                return batch.scripts.map((s): ScriptRun => ({ testId: s.testId, status: "passed", durationMs: 1, failedStepIndex: -1, steps: [], artifacts: [], responses: [], ...(note ? { notes: note } : {}) }));
            },
        };
        return { seen, executor };
    }
    const deps = (executor: ScriptExecutor, freshAccount?: typeof signup) => ({ scratchDir: config.scratchDir, env: { baseUrl: "http://127.0.0.1:1", headless: true }, render: { baseUrl: "http://127.0.0.1:1" }, model, maxRepairAttempts: 0, workers: 3, executor, ...(freshAccount ? { freshAccount } : {}) });
    const run = async (executor: ScriptExecutor, freshAccount?: typeof signup) => {
        const runs = new Map<string, ScriptRun>();
        await validateBatch(ctx, deps(executor, freshAccount), [fresh, shared].map((s) => ({ spec: s, framework: "playwright" as const })), { async onAttempt(t, _a, _s, r) { runs.set(t.spec.testId, r); }, async onFinal() {} });
        return runs;
    };

    it("the fresh-written test runs with a new account; the shared-account test runs as before", async () => {
        const { seen, executor } = calls();
        const runs = await run(executor, signup);
        expect(seen).toContainEqual({ ids: ["WEB-001"], attempts: 1, freshAccount: signup });
        expect(seen.filter((c) => c.ids.includes("WEB-002"))).toEqual([{ ids: ["WEB-002"] }]);
        expect(runs.get("WEB-001")!.notes?.[0]).toBe("Signed in as a newly registered account, as the test was written");
        expect(runs.get("WEB-002")!.notes).toBeUndefined();
    });

    it("without a sign-up page or data changes (no freshAccount) every test runs on the shared account", async () => {
        const { seen, executor } = calls();
        await run(executor);
        expect(seen.every((c) => c.freshAccount === undefined)).toBe(true);
    });

    it("an account that could not be registered, or a runner that cannot make one, runs on the shared account and says why", async () => {
        const notMade = calls({ registered: false });
        expect((await run(notMade.executor, signup)).get("WEB-001")!.notes?.[0]).toMatch(/^Not on a newly registered account: on the shared test account \(a new account could not be registered/);
        const old = calls({ refuseFresh: true });
        const r = (await run(old.executor, signup)).get("WEB-001")!;
        expect(r.status).toBe("passed");
        expect(r.notes?.[0]).toMatch(/^On the shared test account: a newly registered account could not be used \(Your runner is too old/);
        expect(old.seen.filter((c) => c.ids.includes("WEB-001"))).toEqual([{ ids: ["WEB-001"], attempts: 1, freshAccount: signup }, { ids: ["WEB-001"] }]);
    });

    it("the marker is the precondition the writer was given (freshAccountScenario)", () => {
        expect(writtenOnFreshAccount(fresh)).toBe(true);
        expect(writtenOnFreshAccount(shared)).toBe(false);
        expect(freshAccountScenario({ title: "t", description: "", preconditions: [], requiredData: [], expectedResults: [] }).preconditions).toContain(FRESH_ACCOUNT_PRECONDITION);
    });
});
