/**
 * bench-practice-1 (owner 2026-12-18): exploring by objectives runs for a project made in the UI. The Test Case Generation agent's run
 * explores by objectives after its plan when the project's "Explore by objectives" is on, and stops at its plan when it is off.
 *
 * A project made as the New project page makes it (agent mode, the page's default agents), a run started as its Run button starts it
 * (POST …/test-generation with the agent), run through runJob. The engine is the real one, given a plan (so nothing is crawled) and the
 * application's knowledge (one form field): no browser (a stand-in), no model (the test writer is a stand-in), no network.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { GenerationRequest } from "../../../src/engine/orchestrator.js";

const SITE = "http://127.0.0.1:7741";
/** Each run's request as the job built it, before the engine got it. */
const requests: GenerationRequest[] = [];
/** r4-bps-4: a project's first run, whose application was never analysed: no knowledge reaches the engine. */
let firstRun = false;

vi.mock("../../../src/engine/orchestrator.js", async (orig) => {
    const real = await orig<typeof import("../../../src/engine/orchestrator.js")>();
    const plan = {
        version: 1, createdAt: new Date().toISOString(), scenarios: [{ scenarioId: "S-001", title: "Sign up", description: "Sign up", category: "Account", priority: "medium", preconditions: [], steps: [], expectedResults: ["Signed up"], requiredData: [] }], analysed: true, specBaseTrusted: false, accessReach: [], apiAccess: [], warnings: [],
        model: { url: SITE, origin: SITE, siteType: "shop", purpose: "", features: [], pages: [{ url: `${SITE}/signup`, path: "/signup", title: "Sign up", type: "form", depth: 1, status: 200, headings: [], forms: [{ purpose: "signup", fields: [{ name: "email", label: "Email", type: "email", required: true }] }], components: [], links: [], aria: "", text: "", apiCalls: [], revealed: [], consoleErrors: [] }], navigation: [], apis: [], authentication: { required: false, mechanisms: [], loggedIn: false }, journeys: [], externalDependencies: [], documentedTestCases: [], stats: { pagesVisited: 0, pagesSkipped: 0, apisFound: 0, durationMs: 1 } },
    };
    const appKnowledge = { modelVersionId: "v1", rules: [], workflows: [], objectiveInputs: { pages: [{ id: "p-signup", path: "/signup", forms: [{ name: "signup", fields: [{ name: "email", label: "Email", type: "email", required: true }] }] }], transitions: [], workflowSteps: [] } };
    return {
        ...real,
        runGeneration: async (ctx: Parameters<typeof real.runGeneration>[0], req: GenerationRequest, sink: Parameters<typeof real.runGeneration>[2]) => {
            requests.push(req);
            return real.runGeneration(ctx, { ...req, plan: plan as never, ...(firstRun ? {} : { appKnowledge: appKnowledge as never }), allowMutatingApiTests: true, dataOperators: true, browserLocale: { locale: "en-GB", timezoneId: "UTC" }, useMemory: false }, sink);
        },
    };
});
vi.mock("../../../src/engine/discovery/browser.js", async (orig) => ({
    ...(await orig<object>()),
    launchChromium: async () => ({ close: async () => undefined, isConnected: () => true }),
}));
vi.mock("../../../src/engine/web/author.js", async (orig) => ({
    ...(await orig<object>()),
    authorWebSpec: async () => ({
        status: "complete",
        explanation: "done",
        testData: {},
        steps: [
            { action: "navigate", url: "/signup", description: "open" },
            { action: "fill", locator: { by: "label", value: "Email" }, value: "not-an-email", description: "email" },
            { action: "click", locator: { by: "role", role: "button", value: "Sign up" }, description: "send" },
            { action: "assert", check: "visible", locator: { by: "text", value: "Enter a valid email" }, description: "refused" },
        ],
    }),
}));
vi.mock("../../../src/platform/preflight/service.js", async (orig) => ({
    ...(await orig<object>()),
    preflightForJob: async () => ({ version: 1, agentId: "test-generation", mode: "generate", checkedAt: new Date().toISOString(), durationMs: 0, where: "server", items: [], readiness: "ready", reducedCoverage: [] }),
}));

const { loadConfig } = await import("../../../src/config.js");
const { bootstrap } = await import("../../../src/platform/bootstrap.js");
const { buildServer } = await import("../../../src/platform/server.js");
const { runJob } = await import("../../../src/platform/runs/job-runner.js");
const { startHeartbeat } = await import("../../../src/platform/ops/heartbeat.js");

const KEY = "case-agent-objectives-key-3a9d";
let dir = "";
let platform: ReturnType<typeof bootstrap>;
let app: Awaited<ReturnType<typeof buildServer>>;
let stopBeat: (() => void) | undefined;

const call = async (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, headers: { "x-api-key": KEY }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: r.statusCode, body: r.body && /^[[{]/.test(r.body) ? JSON.parse(r.body) : r.body } as { status: number; body: any };
};
const kinds = (jobId: string) => platform.repo.listEvents(jobId).map((e) => e.kind);

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-case-objectives-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: KEY, SECRET_KEY: "case-agent-objectives-secret-0123456789" } as never));
    stopBeat = startHeartbeat(platform.db);
    app = await buildServer(platform);
    await app.ready();
}, 60_000);

afterAll(async () => {
    stopBeat?.();
    await app?.close();
    platform?.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

/** One run of the Test Case Generation agent, started and run to its end; its id. */
async function caseRun(pid: string): Promise<string> {
    const r = await call("POST", `/api/projects/${pid}/test-generation`, { url: SITE, plan: true, agentId: "test-generation" });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    const job = platform.repo.claimNextJob(60_000, "w-case-objectives")!;
    expect(job.id).toBe(r.body.jobId);
    await runJob({ repo: platform.repo, store: platform.store, config: platform.config, llm: platform.llm } as never, job, "w-case-objectives");
    return job.id;
}

describe("a Test Case Generation run of a project made in the UI", () => {
    it("explores by objectives after its plan while the project's switch is on, and stops at its plan when it is off", async () => {
        const made = await call("POST", "/api/projects", { name: "Shop", platforms: ["web"], testingModes: ["agent"], agents: ["api", "accessibility", "security", "ux", "test-generation"] });
        expect(made.status, JSON.stringify(made.body)).toBe(201);
        const pid = made.body.id as string;
        platform.repo.createApplication(pid, SITE, {});

        // Never saved: on.
        const on = await caseRun(pid);
        expect(requests.at(-1)).toMatchObject({ planOnly: true, objectives: true });
        expect(platform.repo.getJob(on)!.status).toBe("COMPLETED");
        const seen = kinds(on);
        expect(seen).toContain("objectives_planned");
        expect(seen).toContain("objective_started");
        // The pursuit's test is saved (written, not run, as the run's other test cases).
        expect(seen).toContain("script_generated");
        expect(seen).toContain("exploration_stopped");
        expect(seen).toContain("plan_ready");
        // The plan's ideas wait for the person: none is written, nothing is validated.
        expect(seen).not.toContain("scenarios_queued");
        expect(seen).not.toContain("scenario_started");
        // The run's page reads how the objectives went.
        const coverage = await call("GET", `/api/projects/${pid}/jobs/${on}/coverage`);
        expect(coverage.status).toBe(200);
        expect(coverage.body.available).toBe(true);

        expect((await call("PUT", `/api/projects/${pid}/agent-inputs`, { exploreByObjectives: false })).status).toBe(200);
        const off = await caseRun(pid);
        expect(requests.at(-1)!.planOnly).toBe(true);
        expect(requests.at(-1)!.objectives).toBeUndefined();
        expect(kinds(off)).toContain("plan_ready");
        expect(kinds(off).filter((k) => k.startsWith("objective") || k === "exploration_stopped")).toEqual([]);
        expect((await call("GET", `/api/projects/${pid}/jobs/${off}/coverage`)).body.available).toBe(false);
    }, 60_000);

    it("explores by objectives on the project's first run, from what that run explored (r4-bps-4)", async () => {
        const made = await call("POST", "/api/projects", { name: "New shop", platforms: ["web"], testingModes: ["agent"], agents: ["test-generation"] });
        expect(made.status, JSON.stringify(made.body)).toBe(201);
        const pid = made.body.id as string;
        platform.repo.createApplication(pid, SITE, {});
        firstRun = true;
        try {
            const first = await caseRun(pid);
            const seen = kinds(first);
            expect(seen).not.toContain("objectives_unavailable");
            expect(seen).toContain("objectives_planned");
            expect(seen).toContain("objective_started");
        } finally {
            firstRun = false;
        }
    }, 60_000);
});
