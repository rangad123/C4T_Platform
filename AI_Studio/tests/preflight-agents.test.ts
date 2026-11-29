/**
 * Preflight in every agent (PF5; .scratch/preflight-responsive/CONTRACT.md §2, §4, §6). No paid AI: a scripted model that counts its calls.
 *
 *   per agent (declarations + the shared runner, adapters scripted):
 *     - everything present → ready;
 *     - each required item missing in turn → blocked;
 *     - each optional item missing (when it applies) → degraded, its coverage named;
 *   the lifecycle (a real worker, local mode, the real adapters):
 *     - a requirements-only Test Case Generation run needs no browser and no runner: it runs and calls the model;
 *     - an agent whose application cannot be reached: the run does not start, the model is never called, nothing is explored, and its
 *       report says Not tested with no findings; the agent's status says Did not start;
 *     - the dry run (GET …/workspace/:agentId/preflight) answers the table, makes no job and installs nothing;
 *   the report: a degraded run's missing coverage is a limitation; a mid-run browser failure is an infrastructure event, never a finding.
 *
 *   TAQWRIGHT_HOME=/nonexistent-taqwright node scripts/with-lock.mjs tsc -- npx vitest run tests/preflight-agents.test.ts
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import type { LlmClient } from "../src/engine/llm/provider.js";
import { runPreflight } from "../src/engine/preflight/run.js";
import { PREFLIGHT_BLOCKED, type CheckAdapter, type PreflightInput, type Requirement } from "../src/engine/preflight/types.js";
import { agentStatusOf } from "../src/platform/agent-workspace.js";
import { permissionRuleFor } from "../src/platform/auth/roles.js";
import type { AgentOutcomeCtx, AgentOutcomeModule } from "../src/platform/agent-outcomes/types.js";
import { bootstrap, type Platform } from "../src/platform/bootstrap.js";
import { startHeartbeat } from "../src/platform/ops/heartbeat.js";
import { AGENT_REQUIREMENTS, BASELINE_REQUIREMENTS, infraFailureEvent, runnerPreflightOf } from "../src/platform/preflight/requirements.js";
import { maxRunnerWaits, waitForRunner, type RunnerWatch } from "../src/platform/preflight/runner-grace.js";
import { composeAgentReport } from "../src/platform/reports/compose.js";
import type { JobRow } from "../src/platform/repo.js";
import { buildServer } from "../src/platform/server.js";
import { AGENT_IDS, agentById, type AgentId } from "../src/platform/testing-agents.js";
import { Worker } from "../src/platform/worker.js";

// ── per agent, over the declarations ───────────────────────────────────────────────────────────────────────────────────────────

/** Every check passes, except the ones named, which fail as the user's or the platform's problem. */
const adapters = (failing: ReadonlySet<string> = new Set()): Record<string, CheckAdapter> =>
    new Proxy({}, { get: (_t, id: string) => (async () => (failing.has(id) ? { status: "fail", reason: `${id} is missing.`, remediation: "Fix it." } : { status: "pass" })) as CheckAdapter, has: () => true });

/** What each agent's run really asks for (testing-agents.ts agentRunOptions): the API agent the API, the rest the web (and API) target. */
const inputOf = (agentId: AgentId, options: Record<string, unknown> = {}): PreflightInput => ({
    agentId,
    mode: "generate",
    targets: agentId === "api" ? ["api"] : ["web", "api"],
    platforms: ["web"],
    options,
    url: "http://localhost:7801",
    openApiUrl: agentId === "api" ? "http://localhost:7801/openapi.json" : undefined,
    headless: true,
});
const RUNNABLE = AGENT_IDS.filter((a) => agentById(a)!.available);
const applies = (r: Requirement, i: PreflightInput) => !r.condition || r.condition.applies(i);
const never = new AbortController().signal;

describe("each agent's requirements", () => {
    it("declares a list for every registered agent; one that cannot be chosen declares none", () => {
        for (const id of AGENT_IDS) expect(AGENT_REQUIREMENTS[id], id).toBeDefined();
        expect(AGENT_REQUIREMENTS.chatbot).toEqual([]);
        expect(BASELINE_REQUIREMENTS.some((r) => r.id === "browser.launch")).toBe(true);
        // Every requirement names a shared check, never a validator of its own; ids are unique in each list.
        for (const id of RUNNABLE) {
            const ids = AGENT_REQUIREMENTS[id].map((r) => r.id);
            expect(new Set(ids).size, id).toBe(ids.length);
            for (const r of AGENT_REQUIREMENTS[id]) expect(r.check, `${id} ${r.id}`).toMatch(/^[a-z]/);
        }
    });

    it.each(RUNNABLE)("%s: everything present → ready", async (agentId) => {
        const r = await runPreflight(AGENT_REQUIREMENTS[agentId], inputOf(agentId), adapters(), {}, never);
        expect(r.readiness).toBe("ready");
        expect(r.items.find((i) => i.id === "browser.launch")?.result).toBe("ready");
        expect(r.items.find((i) => i.id === "ai.provider")?.result).toBe("ready");
    });

    it.each(RUNNABLE)("%s: any required item missing → blocked", async (agentId) => {
        const input = inputOf(agentId);
        const required = AGENT_REQUIREMENTS[agentId].filter((r) => r.level !== "optional" && applies(r, input));
        expect(required.length).toBeGreaterThan(5);
        for (const req of required) {
            const r = await runPreflight(AGENT_REQUIREMENTS[agentId], input, adapters(new Set([req.check])), {}, never);
            expect(r.readiness, `${agentId} without ${req.id}`).toBe("blocked");
            expect(["missing", "incompatible"]).toContain(r.items.find((i) => i.id === req.id)!.result);
        }
    });

    const OPTIONAL: Array<[AgentId, Record<string, unknown>, string, RegExp]> = [
        ["security", { accessChecks: true }, "credentials.accounts", /Access checks/],
        ["ux", { visionChecks: true }, "ai.vision", /AI screen review/],
        ["responsive-ui", { variants: ["mobile", "firefox"] }, "browser.engine.firefox", /Firefox/],
    ];
    it.each(OPTIONAL)("%s: optional %s missing → degraded, and the coverage it unlocks is named", async (agentId, options, id, coverage) => {
        const req = AGENT_REQUIREMENTS[agentId].find((r) => r.id === id)!;
        expect(req.level).toBe("optional");
        const r = await runPreflight(AGENT_REQUIREMENTS[agentId], inputOf(agentId, options), adapters(new Set([req.check])), {}, never);
        expect(r.readiness).toBe("degraded");
        expect(r.items.find((i) => i.id === id)!.result).toBe("degraded");
        expect(r.reducedCoverage.join(" ")).toMatch(coverage);
        // Not asked for, it is not needed at all: a missing Firefox does not reduce a run that never asked for Firefox.
        const off = await runPreflight(AGENT_REQUIREMENTS[agentId], inputOf(agentId), adapters(new Set([req.check])), {}, never);
        expect(off.readiness).toBe("ready");
        expect(off.items.find((i) => i.id === id)!.result).toBe("not-needed");
    });

    it("accessibility needs its rules package; the API agent its documentation or captured calls", async () => {
        const a11y = await runPreflight(AGENT_REQUIREMENTS.accessibility, inputOf("accessibility"), adapters(new Set(["package.resolve"])), {}, never);
        expect(a11y.items.find((i) => i.id === "package.@axe-core/playwright")!.result).toBe("missing");
        const api = await runPreflight(AGENT_REQUIREMENTS.api, inputOf("api"), adapters(new Set(["input.present"])), {}, never);
        expect(api.readiness).toBe("blocked");
        expect(api.blockedBy).toBe("user");
        // The API agent explores no pages: the application's own address is not needed, the API's is.
        expect(api.items.find((i) => i.id === "app.reachable")!.result).toBe("not-needed");
        expect(api.items.find((i) => i.id === "api.reachable")!.result).toBe("ready");
    });

    it("Test Case Generation from requirements alone needs no browser, runner or address; a phone-only run no browser", async () => {
        const reqOnly = { ...inputOf("test-generation", { requirementsOnly: true }), url: undefined };
        const browserGone = new Set(["browser.package", "browser.binary", "browser.launch", "runner.online", "app.reachable"]);
        const r = await runPreflight(AGENT_REQUIREMENTS["test-generation"], reqOnly, adapters(browserGone), {}, never);
        expect(r.readiness).toBe("ready");
        for (const id of browserGone) expect(r.items.find((i) => i.id === id)!.result, id).toBe("not-needed");
        // Without the AI it still cannot run.
        expect((await runPreflight(AGENT_REQUIREMENTS["test-generation"], reqOnly, adapters(new Set(["ai.provider"])), {}, never)).readiness).toBe("blocked");
        const phone = await runPreflight(AGENT_REQUIREMENTS["test-generation"], { ...inputOf("test-generation"), targets: ["mobile"] }, adapters(browserGone), {}, never);
        expect(phone.items.find((i) => i.id === "browser.launch")!.result).toBe("not-needed");
    });

    it("a run of existing tests checks its browser per test, as before: the baseline does not block it on the browser", async () => {
        const r = await runPreflight(BASELINE_REQUIREMENTS, { ...inputOf("api"), agentId: null, mode: "validate" }, adapters(new Set(["browser.launch"])), {}, never);
        expect(r.readiness).toBe("ready");
        expect((await runPreflight(BASELINE_REQUIREMENTS, { ...inputOf("api"), agentId: null, mode: "validate" }, adapters(new Set(["runner.online"])), {}, never)).readiness).toBe("blocked");
    });
});

describe("a runner's preflight as the platform reads it", () => {
    it("keeps a well-formed executor result and refuses anything else", async () => {
        const r = await runPreflight(AGENT_REQUIREMENTS.ux.filter((x) => x.site === "executor"), inputOf("ux"), adapters(new Set(["browser.launch"])), {}, never, { where: "runner" });
        expect(runnerPreflightOf(JSON.parse(JSON.stringify({ ...r, taskId: "t1", attempt: 1 })))?.readiness).toBe("blocked");
        // A server-site item from a runner, a wrong version or a made-up readiness word is not taken as the job's preflight.
        expect(runnerPreflightOf({ ...r, items: [{ ...r.items[0]!, site: "server" }] })).toBeUndefined();
        // Nor a server item's id under the executor's label: it would overwrite the server's own answer when merged.
        expect(runnerPreflightOf({ ...r, items: [{ ...r.items[0]!, id: "permission", result: "ready" }] })).toBeUndefined();
        expect(runnerPreflightOf({ ...r, version: 2 })).toBeUndefined();
        expect(runnerPreflightOf({ ...r, readiness: "fine" })).toBeUndefined();
        expect(runnerPreflightOf("blocked")).toBeUndefined();
    });
});

describe("a failure during the run", () => {
    it("a browser or network failure is an infrastructure event with its details; an application's own failure is not", () => {
        const e = infraFailureEvent("The exploration could not finish: browserType.launch: Executable doesn't exist at /x/chrome");
        expect(e?.kind).toBe("infra_failure");
        expect(e?.message).toMatch(/not with the application/);
        expect(String(e?.data?.diagnostics)).toMatch(/Executable doesn't exist/);
        expect(infraFailureEvent("page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:1/")?.kind).toBe("infra_failure");
        expect(infraFailureEvent("No tests could be generated")).toBeUndefined();
        expect(infraFailureEvent("The AI's answer could not be used")).toBeUndefined();
    });
});

describe("the runner's reconnect grace", () => {
    /** A runner that is offline for `offlineFor` ms of a clock the waits move on. */
    const watch = (offlineFor: number, graceMs = 90_000) => {
        let now = 0;
        const svc: RunnerWatch = { ownRunner: () => ({ online: now >= offlineFor }), limits: { noAgentGraceMs: graceMs }, clock: () => now };
        const sleep = async (ms: number) => void (now += ms);
        return { svc, sleep, elapsed: () => now };
    };
    const runnerGone = adapters(new Set(["runner.online"]));

    it("a runner back within the grace: the run starts, its checks see it connected", async () => {
        const w = watch(5_000);
        expect(await waitForRunner(w.svc, "u1", "p1", never, w.sleep)).toBe(true);
        expect(w.elapsed()).toBeLessThan(90_000);
        expect((await runPreflight(AGENT_REQUIREMENTS.ux, inputOf("ux"), adapters(), {}, never)).readiness).toBe("ready");
    });

    it("a runner still gone when the grace is over: blocked, Runner connected missing", async () => {
        const w = watch(Number.POSITIVE_INFINITY);
        expect(await waitForRunner(w.svc, "u1", "p1", never, w.sleep)).toBe(false);
        expect(w.elapsed()).toBe(90_000);
        const r = await runPreflight(AGENT_REQUIREMENTS.ux, inputOf("ux"), runnerGone, {}, never);
        expect(r.readiness).toBe("blocked");
        const item = r.items.find((i) => i.id === "runner.online")!;
        expect([item.label, item.result]).toEqual(["Runner connected", "missing"]);
    });

    it("offline runners hold at most a quarter of the dispatch slots: a third wait does not wait, and another project's run starts at once", async () => {
        expect(maxRunnerWaits(8)).toBe(2);
        expect(maxRunnerWaits(1)).toBe(1);
        const offline: RunnerWatch = { ownRunner: (_o, p) => ({ online: p === "other" }), limits: { noAgentGraceMs: 90_000 }, clock: () => 0 };
        // Two runs of project A wait for its offline runner; their sleeps only end when the test stops them.
        const stop = new AbortController();
        let sleeping = 0;
        const held = async (_ms: number, signal: AbortSignal) => {
            sleeping++;
            await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
            sleeping--;
        };
        const a1 = waitForRunner(offline, "u1", "a", stop.signal, held, 2);
        const a2 = waitForRunner(offline, "u1", "a", stop.signal, held, 2);
        await new Promise((r) => setTimeout(r, 20));
        expect(sleeping).toBe(2);
        // While they wait: a third offline run does not take a slot to wait (its checks then say Runner connected: missing), and another
        // project's run, whose runner is online, goes on at once.
        const mustNotWait = async () => { throw new Error("must not wait"); };
        expect(await waitForRunner(offline, "u1", "a", never, mustNotWait, 2)).toBe(false);
        expect(await waitForRunner(offline, "u2", "other", never, mustNotWait, 2)).toBe(true);
        stop.abort();
        expect(await Promise.all([a1, a2])).toEqual([false, false]);
        // The slots are given back: the next offline run may wait again.
        let waited = false;
        await waitForRunner(offline, "u1", "a", never, async () => { waited = true; throw new Error("stop here"); }, 2).catch(() => undefined);
        expect(waited).toBe(true);
    });

    it("no runner set up is not a dropped connection: nothing to wait for (the check says so at once)", async () => {
        const svc: RunnerWatch = { ownRunner: () => undefined, limits: { noAgentGraceMs: 90_000 }, clock: () => 0 };
        expect(await waitForRunner(svc, "u1", "p1", never, async () => { throw new Error("must not wait"); })).toBe(true);
    });
});

// ── the report ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

const jobRow = (id: string, extra: Partial<JobRow>): JobRow =>
    ({ id, projectId: "p1", applicationId: "a1", status: "COMPLETED", options: {}, progress: {}, counters: {}, error: null, attempts: 1, cancelRequested: false, createdAt: "2026-11-29T08:00:00Z", startedAt: "2026-11-29T08:00:00Z", finishedAt: null, updatedAt: "2026-11-29T08:00:00Z", ...extra }) as unknown as JobRow;
const reportCtx = (runs: JobRow[]): AgentOutcomeCtx => ({ p: { repo: { getProject: () => ({ name: "Shop" }), getLatestApplicationPublic: () => ({ url: "http://localhost:7801" }) } }, projectId: "p1", agentId: "security", runs, appModel: async () => undefined }) as unknown as AgentOutcomeCtx;
const emptyOutcome: AgentOutcomeModule<{ jobs: string[] }> = { outcome: async (c) => ({ jobs: c.runs.map((r) => r.id) }), runOutcome: async (_c, id) => ({ jobs: [id] }), headline: () => null };
const reportParts = { evidenceIndex: async () => ({ refs: () => [], get: () => undefined }), sections: {}, outcomes: { security: emptyOutcome } } as never;

describe("the report", () => {
    it("a degraded run says what it did not cover", async () => {
        const degraded = await runPreflight(AGENT_REQUIREMENTS.security, inputOf("security", { accessChecks: true }), adapters(new Set(["credentials.present"])), {}, never);
        const r = (await composeAgentReport(reportCtx([jobRow("j1", { progress: { preflight: degraded } as never })]), { jobId: "j1" }, reportParts))!;
        expect(r.limitations.map((c) => c.text).join(" ")).toMatch(/Not covered in run 1: Access checks/);
    });

    it("the agent's report when its only run did not start: Not tested with the fix, and the cause named, never 'no problems found'", async () => {
        const blocked = jobRow("j1", { status: "FAILED", error: `${PREFLIGHT_BLOCKED}Chromium is not installed. Restart the runner.` });
        const r = (await composeAgentReport(reportCtx([blocked]), {}, reportParts))!;
        expect(r.summary.headline).toBe("Not tested: Chromium is not installed. Restart the runner.");
        expect(r.summary.verdict).toBe("not-run");
        const words = [r.summary.headline, ...r.summary.claims.map((c) => c.text), ...r.limitations.map((c) => c.text)].join(" ");
        expect(words).not.toMatch(/No problems found|failed before/);
        expect(r.limitations[0]!.text).toMatch(/did not start: .*computer or settings.*Chromium is not installed/);
    });

    it("a run that did not start has no body: Not tested, the reason, no findings", async () => {
        const r = (await composeAgentReport(reportCtx([jobRow("j1", { status: "FAILED", error: `The exploration could not finish: ${PREFLIGHT_BLOCKED}Chromium is not installed. Restart the runner.` })]), { jobId: "j1" }, reportParts))!;
        expect(r.summary.headline).toBe("Not tested: Chromium is not installed. Restart the runner.");
        expect(r.summary.verdict).toBe("not-run");
        expect(r.findings).toEqual([]);
        expect(r.sections).toEqual([]);
    });
});

// ── the lifecycle, on a real worker ───────────────────────────────────────────────────────────────────────────────────────────

const KEY = "preflight-agents-key-6a2e";
let platform: Platform;
let app: Awaited<ReturnType<typeof buildServer>>;
let dir = "";
let stopBeat: (() => void) | undefined;
let worker: Worker | undefined;
let modelCalls = 0;

const call = async (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, headers: { "x-api-key": KEY }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: r.statusCode, body: r.body && /^[[{]/.test(r.body) ? JSON.parse(r.body) : r.body } as { status: number; body: any };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function finished(jobId: string): Promise<any> {
    for (let i = 0; i < 600; i++) {
        const j = (await call("GET", `/api/test-generation/${jobId}`)).body;
        if (["COMPLETED", "PARTIALLY_COMPLETED", "FAILED"].includes(j.status)) return j;
        await sleep(100);
    }
    throw new Error(`job ${jobId} did not finish`);
}
async function project(name: string, agents: string[]): Promise<string> {
    const made = await call("POST", "/api/projects", { name, platforms: ["web"], testingModes: ["agent"], agents });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    return made.body.id as string;
}
/** A local port with nothing listening on it. */
async function closedPort(): Promise<number> {
    const s = net.createServer();
    await new Promise<void>((r) => s.listen(0, "localhost", () => r()));
    const port = (s.address() as net.AddressInfo).port;
    await new Promise<void>((r) => s.close(() => r()));
    return port;
}

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const scripted: LlmClient = {
    modelName: "scripted",
    model: new MockLanguageModelV3({ doGenerate: async () => (modelCalls++, { content: [{ type: "text" as const, text: "done" }], finishReason: { unified: "stop" as const, raw: "stop" }, usage, warnings: [] }) }),
    usage: { inputTokens: 0, outputTokens: 0 },
    text: async () => (modelCalls++, ""),
    object: (async ({ prompt }: { prompt: string }) => {
        modelCalls++;
        const refs = [...prompt.matchAll(/^Reference: (\S+)$/gm)].map((m) => m[1]);
        return { cases: refs.map((ref) => ({ requirement: ref, title: `Check ${ref}`, priority: "low", type: "manual", steps: [{ action: `Open ${ref}`, expected: "It opens" }] })) };
    }) as LlmClient["object"],
};

describe("the lifecycle", () => {
    beforeAll(async () => {
        for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-preflight-agents-"));
        platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: KEY, LLM_PROVIDER: "anthropic", CONCURRENCY: "1", SECRET_KEY: "preflight-agents-secret-0123456789abcdef" } as never));
        stopBeat = startHeartbeat(platform.db);
        app = await buildServer(platform);
        await app.ready();
        worker = new Worker({ ...platform, makeLlm: () => scripted }, 100);
        worker.start();
    }, 60_000);
    afterAll(async () => {
        await worker?.stop();
        stopBeat?.();
        await app?.close();
        platform?.db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it("a requirements-only Test Case Generation run passes its checks without a browser, and runs", async () => {
        const id = await project("Preflight TCG", ["test-generation"]);
        expect((await call("POST", `/api/projects/${id}/requirements`, { title: "Sign in", description: "A person signs in with email and password." })).status).toBe(201);
        const before = modelCalls;
        const started = await call("POST", `/api/projects/${id}/test-generation`, { plan: true });
        expect(started.status, JSON.stringify(started.body)).toBe(202);
        const job = await finished(started.body.jobId);
        expect(job.error ?? "").not.toContain(PREFLIGHT_BLOCKED);
        expect(job.progress.preflight.readiness).toBe("ready");
        expect(job.progress.preflight.items.find((i: { id: string }) => i.id === "browser.launch").result).toBe("not-needed");
        expect(modelCalls).toBeGreaterThan(before);
    }, 60_000);

    it("an agent whose application cannot be reached does not start: no AI call, nothing explored, Not tested", async () => {
        const id = await project("Preflight a11y", ["accessibility"]);
        const url = `http://localhost:${await closedPort()}`;
        const before = modelCalls;
        const started = await call("POST", `/api/projects/${id}/test-generation`, { url, agentId: "accessibility" });
        expect(started.status, JSON.stringify(started.body)).toBe(202);
        const job = await finished(started.body.jobId);
        expect(job.status).toBe("FAILED");
        expect(job.error).toContain(PREFLIGHT_BLOCKED);
        expect(modelCalls).toBe(before); // zero AI calls
        const pf = job.progress.preflight;
        expect(pf.readiness).toBe("blocked");
        expect(["missing", "incompatible"]).toContain(pf.items.find((i: { id: string }) => i.id === "app.reachable").result);
        expect(pf.items.find((i: { id: string }) => i.id === "app.reachable").remediation).toBeTruthy();
        const list = (await call("GET", `/api/test-generation/${job.jobId}/events`)).body as Array<{ stage: string; kind: string }>;
        expect(list.some((e) => e.kind === "preflight")).toBe(true);
        expect(list.filter((e) => e.stage !== "orchestration")).toEqual([]);
        expect(list.some((e) => e.kind === "job_started")).toBe(false);
        // The agent: Did not start, not Failed; its run's report: Not tested, no findings.
        expect(agentStatusOf({ status: job.status, error: job.error, cancelRequested: false }, [])).toBe("not-started");
        const ws = (await call("GET", `/api/projects/${id}/workspace?agent=accessibility`)).body;
        expect(ws.agents[0].status).toBe("not-started");
        const report = await call("GET", `/api/projects/${id}/workspace/accessibility/report?run=${job.jobId}`);
        expect(report.status).toBe(200);
        expect(report.body.summary.headline).toMatch(/^Not tested: /);
        expect(report.body.findings).toEqual([]);
    }, 120_000);

    it("the dry run answers the checks and makes no job", async () => {
        const id = await project("Preflight dry run", ["security"]);
        const url = `http://localhost:${await closedPort()}`;
        // Its saved address: a run would start with it (server.ts keeps the latest application).
        platform.repo.createApplication(id, url, {});
        const jobsBefore = platform.repo.listJobs(id).length;
        // No browser where the runs look: the dry run must not install one (a real run would), and an installer it wrongly started fails at once.
        const saved = { path: process.env.PLAYWRIGHT_BROWSERS_PATH, host: process.env.PLAYWRIGHT_DOWNLOAD_HOST };
        const empty = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "pf-dry-empty-"));
        process.env.PLAYWRIGHT_BROWSERS_PATH = empty;
        process.env.PLAYWRIGHT_DOWNLOAD_HOST = `http://localhost:${await closedPort()}`;
        let r: Awaited<ReturnType<typeof call>>;
        try {
            // A GET: the agent page asks on every view, so asking must change nothing.
            r = await call("GET", `/api/projects/${id}/workspace/security/preflight`);
        } finally {
            for (const [k, v] of [["PLAYWRIGHT_BROWSERS_PATH", saved.path], ["PLAYWRIGHT_DOWNLOAD_HOST", saved.host]] as const) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        }
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(r.body.version).toBe(1);
        expect(r.body.items.map((i: { id: string }) => i.id)).toEqual(expect.arrayContaining(["ai.provider", "app.reachable", "browser.launch", "credentials.accounts"]));
        expect(r.body.readiness).toBe("blocked");
        const binary = r.body.items.find((i: { id: string }) => i.id === "browser.binary");
        expect(binary).toMatchObject({ result: "at-start", reason: "Will be set up when the run starts.", recovery: { attempted: false } });
        expect(r.body.items.find((i: { id: string }) => i.id === "browser.launch").result).toBe("at-start");
        expect(fs.readdirSync(empty)).toEqual([]);
        fs.rmSync(empty, { recursive: true, force: true });
        expect(platform.repo.listJobs(id).length).toBe(jobsBefore);
        expect((await call("GET", `/api/projects/${id}/workspace/ux/preflight`)).status).toBe(404); // not this project's agent
        expect((await call("POST", `/api/projects/${id}/workspace/security/preflight`)).status).toBe(404); // no longer a POST
        // Asking needs what starting the run needs (auth/roles.ts), GET or not.
        expect(permissionRuleFor("GET", "/api/projects/:id/workspace/:agentId/preflight")).toBe(permissionRuleFor("POST", "/api/projects/:id/test-generation"));
    }, 120_000);
});
