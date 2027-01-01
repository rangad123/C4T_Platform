/**
 * Agent Workspace W1 (.scratch/agent-workspace/SPEC.md, PLAN.md; owner decisions D1–D4): one run = one agent.
 *
 *   - a run started in an agent project with a saved choice carries `agentId`, and its options turn on that agent's switches only
 *     (one test per agent id); the Test Case Generation run stays plan-only, a check agent's run is not (the Workspace has no plan step);
 *   - an agent id that is not chosen is refused (409), an unknown one too (400), and a project of several agents asks which one (400);
 *   - GET /api/projects/:id/workspace: each chosen agent's status, from its own runs and the inputs it misses;
 *   - GET /api/projects/:id/workspace/:agentId/outcome: Test Case Generation answers the case outcome, each other agent its own (W2), and an
 *     agent whose outcome is not built yet answers 501;
 *   - GET /api/projects/:id/workspace/:agentId/runs: that agent's runs only;
 *   - a card's headline is never stale (M6): a new or changed result, or a person's "not a bug", shows on the next read, whether the run
 *     is going or finished; `?agent=` answers that agent's card alone (an agent page polls its own agent only);
 *   - code and mixed projects start runs exactly as before and have no Workspace;
 *   - a schedule and a runbook's analyze step are one agent's too (W3): they keep the agent, and its run turns on that agent's switches only.
 *
 * Browser-free: node scripts/with-lock.mjs tsc -- npx vitest run tests/platform/agents/agent-workspace.test.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { formatA11yViolations } from "../../../src/engine/a11y/audit.js";
import { AppModelSchema } from "../../../src/engine/intel/model.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { AppIntelStore } from "../../../src/platform/knowledge/app-intel-store.js";
import { CandidateFindingStore } from "../../../src/platform/findings/candidate-finding-store.js";
import { executionFinding } from "../../../src/platform/findings/adapters.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { startHeartbeat } from "../../../src/platform/ops/heartbeat.js";
import { DEFAULT_JOB_OPTIONS, type JobOptions } from "../../../src/platform/repo.js";
import { getScheduleServices } from "../../../src/platform/automation/schedule-services.js";
import { startScheduledJob } from "../../../src/platform/automation/scheduler.js";
import { testingAgentsOf } from "../../../src/platform/testing-agents/routes.js";
import { SIZES_ARE_RESPONSIVE_UI } from "../../../src/platform/runs/variants-routes.js";
import { buildServer } from "../../../src/platform/server.js";

const KEY = "agent-workspace-key-5d1e";
const SITE = "http://127.0.0.1:6531";
let platform: Platform;
let app: Awaited<ReturnType<typeof buildServer>>;
let dir = "";
let stopBeat: (() => void) | undefined;

const call = async (method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload?: unknown) => {
    const r = await app.inject({ method, url, headers: { "x-api-key": KEY }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: r.statusCode, body: r.body && /^[[{]/.test(r.body) ? JSON.parse(r.body) : r.body } as { status: number; body: any };
};

async function project(name: string, testingModes: Array<"agent" | "code">, agents?: string[]): Promise<string> {
    const pid = platform.repo.createProject({ name, platforms: ["web"], testingModes }).id as string;
    if (agents) await testingAgentsOf(platform).set(pid, agents as never, "test");
    platform.repo.createApplication(pid, SITE, { ...DEFAULT_JOB_OPTIONS });
    return pid;
}
const onlyJob = (pid: string) => {
    const jobs = platform.repo.listJobs(pid);
    expect(jobs).toHaveLength(1);
    return jobs[0]!;
};
/** The switches a job's options turn on, by the catalogue's switch names (testing-agents.ts AGENT_SWITCHES). */
function switchesOn(o: JobOptions): string[] {
    const bag = o as unknown as Record<string, unknown>;
    const on: string[] = [];
    if (o.functionalTests !== false) on.push("functionalTests");
    // A Performance agent run keeps the API target for its speed and load checks only (apiTests false): that is not the API tests switch.
    if (o.targets.includes("api") && o.apiTests !== false) on.push("apiTests");
    if (o.variants?.length) on.push("variants");
    for (const k of ["inputChecks", "contractChecks", "accessibility", "securityChecks", "accessChecks", "visual", "healthChecks", "visionChecks", "performanceChecks", "loadChecks"]) if (bag[k] === true) on.push(k);
    return on.sort();
}

beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-agent-ws-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: KEY, LLM_PROVIDER: "anthropic", SECRET_KEY: "agent-workspace-secret-0123456789" } as never));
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

describe("a run is one agent's, with that agent's switches only (D1)", () => {
    // From the spec's table and the catalogue's words: what each agent runs, and nothing else.
    const OWN: Record<string, string[]> = {
        "test-generation": ["functionalTests"],
        api: ["apiTests", "contractChecks"],
        accessibility: ["accessibility"],
        security: ["accessChecks", "securityChecks"],
        // Its phone and tablet sizes are on by default (W2c): the run repeats its visual checks on them.
        "responsive-ui": ["variants", "visual"],
        ux: ["healthChecks"],
        performance: ["performanceChecks"],
    };
    const ALL = Object.keys(OWN);

    for (const agentId of ALL) {
        it(`${agentId}: the job says whose it is and turns on only that agent's switches`, async () => {
            const pid = await project(`Shop ${agentId}`, ["agent"], ALL);
            const r = await call("POST", `/api/projects/${pid}/test-generation`, { url: SITE, plan: true, agentId, openApiUrl: `${SITE}/openapi.json` });
            expect(r.status, JSON.stringify(r.body)).toBe(202);
            const job = onlyJob(pid);
            expect(job.options.agentId).toBe(agentId);
            expect(switchesOn(job.options)).toEqual([...OWN[agentId]!].sort());
            // Every run starts from and grows the project's saved knowledge of the application (the shared tree).
            expect(job.options.useMemory).not.toBe(false);
            if (agentId === "test-generation") expect(job.options).toMatchObject({ mode: "generate", planOnly: true });
            else expect(job.options.planOnly).toBeUndefined();
            // The application keeps the run's settings, never whose run it was (a later schedule or Explore again is not that agent's).
            expect(platform.repo.getLatestApplicationPublic(pid)!.config).not.toHaveProperty("agentId");
        });
    }

    it("a performance run keeps the API target for its speed and load checks, without the API tests; an API run explores the API only; Test Case Generation runs are as before", async () => {
        const start = async (name: string, agentId: string, extra: Record<string, unknown> = {}) => {
            const pid = await project(name, ["agent"], ALL);
            const r = await call("POST", `/api/projects/${pid}/test-generation`, { url: SITE, agentId, openApiUrl: `${SITE}/openapi.json`, ...extra });
            expect(r.status, JSON.stringify(r.body)).toBe(202);
            return onlyJob(pid).options;
        };
        expect(await start("Speed", "performance", { loadChecks: true })).toMatchObject({ targets: ["web", "api"], apiTests: false, performanceChecks: true, loadChecks: true, contractChecks: false });
        // Asked for the web alone, it stays on the web: the API target is never added.
        const web = await start("Speed web", "performance", { targets: ["web"] });
        expect(web.targets).toEqual(["web"]);
        // The API agent's run tests the API only (owner 2026-11-25): no page exploration, whatever targets the run asked for.
        const api = await start("Api only", "api");
        expect(api.targets).toEqual(["api"]);
        expect(api).not.toHaveProperty("apiTests");
        expect((await start("Api asked web", "api", { targets: ["web", "api"] })).targets).toEqual(["api"]);
        expect((await start("Api asked web only", "api", { targets: ["web"] })).targets).toEqual(["api"]);
        expect(await start("Cases as before", "test-generation")).not.toHaveProperty("apiTests");
    });

    it("only a Responsive UI run may carry the phone and tablet sizes; any other run asking for them is refused (W3 review L8)", async () => {
        const pid = await project("Sizes", ["agent"], ["responsive-ui", "ux"]);
        const r = await call("POST", `/api/projects/${pid}/test-generation`, { url: SITE, agentId: "ux", variants: ["phone-375"] });
        expect(r).toMatchObject({ status: 400, body: { error: SIZES_ARE_RESPONSIVE_UI } });
        const code = await project("Sizes code", ["code"]);
        expect((await call("POST", `/api/projects/${code}/test-generation`, { url: SITE, variants: ["tablet-768"] })).status).toBe(400);
        expect(platform.repo.listJobs(pid)).toHaveLength(0);
        // Other browsers stay a choice of any run, and the Responsive UI agent's run keeps its sizes.
        expect((await call("POST", `/api/projects/${pid}/test-generation`, { url: SITE, agentId: "responsive-ui", variants: ["phone-375"] })).status).toBe(202);
        expect(onlyJob(pid).options.variants).toEqual(["phone-375"]);
    });

    it("refuses an agent the project did not choose, and an unknown one, and creates no job", async () => {
        const pid = await project("Picky", ["agent"], ["accessibility", "ux"]);
        expect(await call("POST", `/api/projects/${pid}/test-generation`, { url: SITE, agentId: "security" })).toMatchObject({ status: 409, body: { error: "The Security Testing Agent is not one of this project's testing agents. Add it in the project's Settings → General first." } });
        expect((await call("POST", `/api/projects/${pid}/test-generation`, { url: SITE, agentId: "nope" })).status).toBe(400);
        expect((await call("POST", `/api/projects/${pid}/test-generation`, { url: SITE, agentId: "chatbot" })).status).toBe(409);
        expect(platform.repo.listJobs(pid)).toHaveLength(0);
    });

    it("asks which agent runs when several are chosen; one chosen agent, or Test Case Generation among them, is the run's when none is named", async () => {
        const two = await project("Two", ["agent"], ["accessibility", "ux"]);
        expect(await call("POST", `/api/projects/${two}/test-generation`, { url: SITE })).toMatchObject({ status: 400, body: { error: "Choose which testing agent runs: the Accessibility Testing Agent or the UX Testing Agent." } });
        const one = await project("One", ["agent"], ["ux"]);
        expect((await call("POST", `/api/projects/${one}/test-generation`, { url: SITE, plan: true })).status).toBe(202);
        expect(onlyJob(one).options.agentId).toBe("ux");
        // Older callers of a Test Case Generation project (the CLI, MCP, an old link) keep getting a test case run (owner decision Q6).
        const tcg = await project("Cases and more", ["agent"], ["test-generation", "accessibility"]);
        expect((await call("POST", `/api/projects/${tcg}/test-generation`, { url: SITE, plan: false })).status).toBe(202);
        expect(onlyJob(tcg).options).toMatchObject({ agentId: "test-generation", planOnly: true, accessibility: false });
    });

    it("a check agent's run of a Test Case Generation project runs its checks, not a test case run (D1)", async () => {
        const pid = await project("Cases and checks", ["agent"], ["test-generation", "accessibility"]);
        expect((await call("POST", `/api/projects/${pid}/test-generation`, { url: SITE, plan: true, agentId: "accessibility" })).status).toBe(202);
        const job = onlyJob(pid);
        expect(job.options).toMatchObject({ agentId: "accessibility", accessibility: true, functionalTests: false });
        expect(job.options.planOnly).toBeUndefined();
        // Only the agent of the run is asked for what it needs: no address is refused for a check agent, requirements or not.
        const noUrl = await project("No address", ["agent"], ["test-generation", "accessibility"]);
        expect((await call("POST", `/api/projects/${noUrl}/test-generation`, { agentId: "accessibility" })).status).toBe(400);
    });

    it("asks only the run's agent for its inputs: the API agent's missing document refuses its own run, not another agent's", async () => {
        const pid = await project("Api and ux", ["agent"], ["api", "ux"]);
        const refused = await call("POST", `/api/projects/${pid}/test-generation`, { url: SITE, agentId: "api" });
        expect(refused.status).toBe(409);
        expect(refused.body.error).toMatch(/OpenAPI document/);
        expect((await call("POST", `/api/projects/${pid}/test-generation`, { url: SITE, agentId: "ux" })).status).toBe(202);
    });

    it("the API agent runs without a document when earlier explorations captured API calls on the site (D4), and only then", async () => {
        const pid = await project("Api from the tree", ["agent"], ["api", "test-generation"]);
        const appId = String(platform.repo.getLatestApplicationPublic(pid)!.id);
        const captured = (origin: string) => ({ url: origin, origin, pages: [], navigation: [], apis: [{ method: "GET", path: "/api/cart", origin, statuses: [200], source: "network", usedIn: ["/cart"], requiresAuth: false }], authentication: { required: false, mechanisms: [], loggedIn: false }, externalDependencies: [], documentedTestCases: [], stats: { pagesVisited: 0, pagesSkipped: 0, apisFound: 1, durationMs: 1 }, siteType: "unknown", purpose: "", features: [], journeys: [] });
        // Captured on another site: they are not this site's calls.
        platform.repo.setAppModel(appId, captured("http://127.0.0.1:6999") as never);
        expect((await call("POST", `/api/projects/${pid}/test-generation`, { url: SITE, agentId: "api" })).status).toBe(409);
        expect((await call("GET", `/api/projects/${pid}/workspace?agent=api`)).body.agents[0].status).toBe("needs-input");
        platform.repo.setAppModel(appId, captured(SITE) as never);
        expect((await call("GET", `/api/projects/${pid}/workspace?agent=api`)).body.agents[0]).toMatchObject({ status: "not-run", needs: [] });
        const r = await call("POST", `/api/projects/${pid}/test-generation`, { url: SITE, agentId: "api" });
        expect(r.status, JSON.stringify(r.body)).toBe(202);
        expect(onlyJob(pid).options).toMatchObject({ agentId: "api", targets: ["api"] });
    });
});

describe("code and mixed projects start runs as before", () => {
    it("a mixed project with a saved choice and a code project: no agent on the job, the usual switches, and no agentId accepted", async () => {
        const mixed = await project("Mixed", ["agent", "code"], ["accessibility", "ux"]);
        expect((await call("POST", `/api/projects/${mixed}/test-generation`, { url: SITE, plan: true })).status).toBe(202);
        const job = onlyJob(mixed);
        expect(job.options.agentId).toBeUndefined();
        expect(job.options).toMatchObject({ planOnly: true, accessibility: true, healthChecks: true });
        const code = await project("Code", ["code"]);
        expect(await call("POST", `/api/projects/${code}/test-generation`, { url: SITE, agentId: "ux" })).toMatchObject({ status: 400 });
        expect((await call("GET", `/api/projects/${code}/workspace`)).body).toEqual({ workspace: false, agents: [] });
        expect((await call("GET", `/api/projects/${mixed}/workspace`)).body).toEqual({ workspace: false, agents: [] });
    });

    it("an agent project with no choice saved (older projects, CLI, MCP) runs as before, with no agent on the job and no Workspace", async () => {
        const old = await project("Old", ["agent"]);
        expect((await call("POST", `/api/projects/${old}/test-generation`, { url: SITE, plan: true })).status).toBe(202);
        expect(onlyJob(old).options.agentId).toBeUndefined();
        expect((await call("GET", `/api/projects/${old}/workspace`)).body.workspace).toBe(false);
    });
});

describe("the Workspace: each agent's status, outcome and runs", () => {
    let pid = "";
    const ids: Record<string, string> = {};
    const appId = () => platform.repo.getLatestApplicationPublic(pid)!.id as string;
    const job = async (agentId: string | undefined, status: Parameters<Platform["repo"]["setJobStatus"]>[1], extra: Partial<JobOptions> = {}, error?: string) => {
        const j = await platform.repo.createJob(pid, appId(), { ...DEFAULT_JOB_OPTIONS, ...(agentId ? { agentId: agentId as never } : {}), ...extra });
        platform.repo.setJobStatus(j.id, status, error);
        return j.id;
    };

    beforeAll(async () => {
        pid = await project("Workspace Store", ["agent"], ["test-generation", "api", "accessibility", "security", "ux", "performance"]);
        // An older test case run (before runs said whose they were) counts as Test Case Generation's; then a newer one, done.
        ids.oldCase = await job(undefined, "COMPLETED", { planOnly: true });
        ids.case = await job("test-generation", "COMPLETED", { planOnly: true });
        ids.a11yOld = await job("accessibility", "COMPLETED");
        ids.a11y = await job("accessibility", "GENERATING");
        ids.security = await job("security", "FAILED", {}, "Cancelled");
        ids.ux = await job("ux", "FAILED", {}, "The browser could not start");
    });

    it("says each chosen agent's status from its own runs and the inputs it misses", async () => {
        const r = await call("GET", `/api/projects/${pid}/workspace`);
        expect(r.status).toBe(200);
        expect(r.body.workspace).toBe(true);
        const by = Object.fromEntries((r.body.agents as any[]).map((a) => [a.id, a]));
        expect(Object.keys(by)).toEqual(["api", "accessibility", "security", "ux", "performance", "test-generation"]);
        expect(by["test-generation"]).toMatchObject({ status: "done", runs: 2, lastRun: { jobId: ids.case } });
        expect(by.accessibility).toMatchObject({ status: "running", runs: 2, lastRun: { jobId: ids.a11y, progress: expect.any(Object) } });
        expect(by.security).toMatchObject({ status: "stopped", lastRun: { jobId: ids.security } });
        expect(by.ux).toMatchObject({ status: "failed", lastRun: { jobId: ids.ux } });
        expect(by.performance).toMatchObject({ status: "not-run", runs: 0, lastRun: null, headline: null });
        // No OpenAPI document saved: the API agent cannot run, said in the words of its refusal.
        expect(by.api).toMatchObject({ status: "needs-input", needs: ["The API Testing Agent needs the API documentation: the address of the OpenAPI document."] });
        expect(by["test-generation"].headline).toEqual(expect.any(String));
        expect(by.accessibility.name).toBe("Accessibility Testing Agent");
    });

    it("a Test Case Generation project with no address and no requirements needs one of them", async () => {
        const bare = platform.repo.createProject({ name: "Bare", platforms: ["web"], testingModes: ["agent"] }).id as string;
        await testingAgentsOf(platform).set(bare, ["test-generation"], "test");
        const tcg = (await call("GET", `/api/projects/${bare}/workspace`)).body.agents[0];
        expect(tcg).toMatchObject({ id: "test-generation", status: "needs-input", needs: ["Add the application's address or a requirements document first."] });
        // A run that is going is said first, even when the agent now misses an input (its document was removed after it started).
        const going = await project("Going", ["agent"], ["api"]);
        const j = await platform.repo.createJob(going, platform.repo.getLatestApplicationPublic(going)!.id as string, { ...DEFAULT_JOB_OPTIONS, agentId: "api" });
        platform.repo.setJobStatus(j.id, "DISCOVERING");
        expect((await call("GET", `/api/projects/${going}/workspace`)).body.agents[0]).toMatchObject({ id: "api", status: "running", needs: [expect.stringContaining("OpenAPI")] });
    });

    it("lists one agent's runs only, newest first; an older test case run is Test Case Generation's", async () => {
        const a11y = await call("GET", `/api/projects/${pid}/workspace/accessibility/runs`);
        expect(a11y.status).toBe(200);
        expect((a11y.body as any[]).map((j) => j.jobId)).toEqual([ids.a11y, ids.a11yOld]);
        const tcg = await call("GET", `/api/projects/${pid}/workspace/test-generation/runs`);
        expect((tcg.body as any[]).map((j) => j.jobId)).toEqual([ids.case, ids.oldCase]);
        expect((tcg.body as any[])[0].agentId).toBe("test-generation");
        expect((await call("GET", `/api/projects/${pid}/workspace/responsive-ui/runs`)).status).toBe(404);
        expect((await call("GET", `/api/projects/${pid}/workspace/nope/runs`)).status).toBe(404);
    });

    it("dispatches the outcome: Test Case Generation's is the case outcome, the Accessibility agent's its own (W2b)", async () => {
        const tcg = await call("GET", `/api/projects/${pid}/workspace/test-generation/outcome`);
        expect(tcg.status).toBe(200);
        expect(tcg.body).toMatchObject({ caseAgent: true, runs: expect.any(Array), tree: expect.any(Array), cases: expect.any(Array) });
        expect(tcg.body.runs.map((r: any) => r.jobId)).toEqual([ids.case, ids.oldCase]);
        const one = await call("GET", `/api/projects/${pid}/workspace/test-generation/outcome?run=${ids.case}`);
        expect(one.status).toBe(200);
        expect(one.body.runs.map((r: any) => r.jobId)).toEqual([ids.case]);
        expect((await call("GET", `/api/projects/${pid}/workspace/test-generation/outcome?run=${ids.a11y}`)).status).toBe(404);
        const a11y = await call("GET", `/api/projects/${pid}/workspace/accessibility/outcome`);
        expect(a11y).toMatchObject({ status: 200, body: { runs: 2, pages: [], rules: [] } });
        expect((await call("GET", `/api/projects/${pid}/workspace/responsive-ui/outcome`)).status).toBe(404);
    });

    it("Test Case Generation's What is missing comes from its own runs' understanding, not another agent's run (W3 review M1)", async () => {
        const tp = await project("Missing Store", ["agent"], ["test-generation", "performance"]);
        const app = platform.repo.getLatestApplicationPublic(tp)!.id as string;
        const store = new AppIntelStore(platform.sql);
        const tick = () => new Promise((r) => setTimeout(r, 5));
        const version = (text: string) => store.addVersion({ projectId: tp, model: AppModelSchema.parse({ missingContext: [{ text }] }) });
        const tcg = await platform.repo.createJob(tp, app, { ...DEFAULT_JOB_OPTIONS, agentId: "test-generation", planOnly: true });
        platform.repo.setJobStatus(tcg.id, "COMPLETED");
        await tick();
        await version("What the test case run left unknown.");
        await tick();
        // A Performance run updates the understanding from what it saw, as every exploration does at its end.
        const perf = await platform.repo.createJob(tp, app, { ...DEFAULT_JOB_OPTIONS, agentId: "performance" });
        platform.repo.setJobStatus(perf.id, "GENERATING");
        await tick();
        await version("13 pages have not changed since the last exploration and were not sent again.");
        await tick();
        platform.repo.setJobStatus(perf.id, "COMPLETED");
        const o = await call("GET", `/api/projects/${tp}/workspace/test-generation/outcome`);
        expect(o.body.missing).toEqual(["What the test case run left unknown."]);
    });
});

describe("a card's headline is never stale (M6)", () => {
    let pid = "";
    let n = 0;
    const tick = () => new Promise((r) => setTimeout(r, 5));
    const run = async (status: Parameters<Platform["repo"]["setJobStatus"]>[1]) => {
        const j = await platform.repo.createJob(pid, platform.repo.getLatestApplicationPublic(pid)!.id as string, { ...DEFAULT_JOB_OPTIONS, agentId: "accessibility" });
        platform.repo.setJobStatus(j.id, status);
        return j.id;
    };
    const issues = formatA11yViolations([{ id: "image-alt", impact: "critical", help: "Images must have alternate text", nodes: [{ target: ["#hero"] }] }], "serious")!;
    /** One audit the engine saved in run `jobId`: clean, or with an image-alt issue. */
    const audit = async (jobId: string, page: string, clean: boolean) => {
        await tick();
        const spec = TestSpecSchema.parse({ testId: `WEB-${String(++n).padStart(3, "0")}`, title: `Audit of ${page}`, kind: "web", type: "accessibility", steps: [{ action: "navigate", url: page }, { action: "assert", check: "a11y", expected: "serious" }] });
        const id = platform.repo.insertTest({ projectId: pid, suiteId: platform.repo.getOrCreateSuite(pid, "Web", "web"), jobId, spec, framework: "playwright", validationStatus: "PENDING", meta: { accessibility: true } });
        platform.repo.updateTest(id, { validationStatus: clean ? "VALIDATED" : "NEEDS_REVIEW", reason: clean ? null : issues });
        return id;
    };
    const card = async (id: string, query = "") => ((await call("GET", `/api/projects/${pid}/workspace${query}`)).body.agents as any[]).find((a) => a.id === id);
    const headline = async () => {
        const first = (await card("accessibility")).headline;
        // Read twice: the second read must say the same, from whatever the first one kept.
        expect((await card("accessibility")).headline).toBe(first);
        return first as string | null;
    };

    beforeAll(async () => {
        pid = await project("Fresh Headlines", ["agent"], ["accessibility", "ux"]);
    });

    it("a finished run: a result added or changed later, and a person's not a bug, show on the next read", async () => {
        const done = await run("COMPLETED");
        const home = await audit(done, "/", true);
        expect(await headline()).toBe("Nothing to fix, 1 page checked");
        // A result saved in the finished run (a check run again, a verification): the job itself does not change.
        const cart = await audit(done, "/cart", false);
        expect(await headline()).toBe("1 thing to fix on 1 page, 2 pages checked");
        // A person marks the cart's issue not a bug.
        const store = new CandidateFindingStore(platform.sql);
        const t = platform.repo.getTest(cart)!;
        const failed = { status: "failed", failedStepIndex: 1, steps: [{ index: 1, title: "2", status: "failed", error: issues }], responses: [], error: issues } as unknown as ScriptRun;
        const { finding } = await store.upsert({ projectId: pid, jobId: done, testId: cart, finding: executionFinding({ id: t.id, title: t.title, spec: t.spec }, failed) });
        expect(await headline()).toBe("1 thing to fix on 1 page, 2 pages checked");
        await tick();
        await store.transition(pid, finding.id, { to: "not_a_bug", by: "person", actor: { label: "Asha" }, reason: "Decorative." });
        expect(await headline()).toBe("Nothing to fix, 2 pages checked, 1 page marked not a bug");
        // A saved result that changes in place (same number of tests).
        await tick();
        platform.repo.updateTest(home, { validationStatus: "NEEDS_REVIEW", reason: issues });
        expect(await headline()).toBe("1 thing to fix on 1 page, 2 pages checked, 1 page marked not a bug");
        // Another agent's card is not touched: UX has no runs.
        expect((await card("ux")).headline).toBeNull();
    });

    it("a run that is going: each new result shows on the next poll", async () => {
        const going = await run("GENERATING");
        expect((await card("accessibility")).status).toBe("running");
        await audit(going, "/about", true);
        expect(await headline()).toBe("1 thing to fix on 1 page, 3 pages checked, 1 page marked not a bug");
        await audit(going, "/faq", true);
        expect(await headline()).toBe("1 thing to fix on 1 page, 4 pages checked, 1 page marked not a bug");
        // The run finishes with one more result: still the newest word.
        await audit(going, "/help", false);
        platform.repo.setJobStatus(going, "COMPLETED");
        expect(await headline()).toBe("1 thing to fix on 2 pages, 5 pages checked, 1 page marked not a bug");
    });

    it("?agent= answers that agent's card alone, and none for an agent the project did not choose", async () => {
        const one = await call("GET", `/api/projects/${pid}/workspace?agent=accessibility`);
        expect(one.status).toBe(200);
        expect(one.body.workspace).toBe(true);
        expect((one.body.agents as any[]).map((a) => a.id)).toEqual(["accessibility"]);
        expect(one.body.agents[0]).toEqual(await card("accessibility"));
        expect((await call("GET", `/api/projects/${pid}/workspace?agent=performance`)).body).toEqual({ workspace: true, agents: [] });
    });
});

describe("a schedule and a runbook step belong to one agent (W3, D1)", () => {
    const DAILY = { type: "daily", time: "02:00" };
    const start = async (sid: string) => startScheduledJob(platform.repo, getScheduleServices(platform).store.get(sid)!);
    const until = async (pid: string, runId: string, done: (run: any) => boolean) => {
        for (let i = 0; i < 400; i++) {
            const run = (await call("GET", `/api/projects/${pid}/runbook-runs/${runId}`)).body;
            if (done(run)) return run;
            await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error("the runbook run did not get there");
    };

    it("an Explore again schedule keeps its agent, shows it, and runs that agent's switches only", async () => {
        const pid = await project("Scheduled agents", ["agent"], ["accessibility", "ux"]);
        // Several agents and none named: the schedule asks which, as the Run button's route does.
        expect(await call("POST", `/api/projects/${pid}/schedules`, { kind: "generate", cadence: DAILY })).toMatchObject({ status: 400, body: { error: "Choose which testing agent runs: the Accessibility Testing Agent or the UX Testing Agent." } });
        expect((await call("POST", `/api/projects/${pid}/schedules`, { kind: "generate", cadence: DAILY, agentId: "security" })).status).toBe(409);
        // Only an exploration is an agent's; re-running tests names none.
        expect((await call("POST", `/api/projects/${pid}/schedules`, { kind: "validate", cadence: DAILY, agentId: "ux" })).status).toBe(400);
        const made = await call("POST", `/api/projects/${pid}/schedules`, { kind: "generate", cadence: DAILY, agentId: "ux" });
        expect(made.status, JSON.stringify(made.body)).toBe(201);
        expect(made.body).toMatchObject({ agentId: "ux", agentName: "UX Testing Agent" });
        expect((await call("GET", `/api/projects/${pid}/schedules`)).body.schedules[0]).toMatchObject({ agentId: "ux", agentName: "UX Testing Agent" });
        const job = await start(made.body.id);
        expect(job.options).toMatchObject({ agentId: "ux", trigger: "schedule" });
        expect(switchesOn(job.options)).toEqual(["healthChecks"]);
        platform.repo.setJobStatus(job.id, "COMPLETED");
        // Changed to the other agent, the next run is that agent's.
        expect((await call("PATCH", `/api/projects/${pid}/schedules/${made.body.id}`, { agentId: "accessibility" })).body).toMatchObject({ agentId: "accessibility" });
        const next = await start(made.body.id);
        expect(next.options.agentId).toBe("accessibility");
        expect(switchesOn(next.options)).toEqual(["accessibility"]);
        platform.repo.setJobStatus(next.id, "COMPLETED");
        // Its agent taken off the project: the schedule says so instead of running another agent's checks.
        await testingAgentsOf(platform).set(pid, ["ux"], "test");
        await expect(start(made.body.id)).rejects.toThrow("The Accessibility Testing Agent is not one of this project's testing agents.");
    });

    it("a schedule of a project with one agent is that agent's; a mixed project's schedule names none and runs as before", async () => {
        const one = await project("Scheduled one", ["agent"], ["performance"]);
        const made = await call("POST", `/api/projects/${one}/schedules`, { kind: "generate", cadence: DAILY });
        expect(made.body.agentId).toBe("performance");
        const job = await start(made.body.id);
        expect(job.options).toMatchObject({ agentId: "performance", performanceChecks: true, loadChecks: false });
        const mixed = await project("Scheduled mixed", ["agent", "code"], ["accessibility", "ux"]);
        expect((await call("POST", `/api/projects/${mixed}/schedules`, { kind: "generate", cadence: DAILY, agentId: "ux" })).status).toBe(400);
        const plain = await call("POST", `/api/projects/${mixed}/schedules`, { kind: "generate", cadence: DAILY });
        expect(plain.body.agentId).toBeNull();
        const old = await start(plain.body.id);
        expect(old.options.agentId).toBeUndefined();
        expect(old.options).toMatchObject({ accessibility: true, healthChecks: true });
    });

    it("a runbook's analyze step keeps its agent and runs that agent's switches only; an agent the project did not choose is refused on save", async () => {
        const pid = await project("Runbook agents", ["agent"], ["accessibility", "ux"]);
        const book = (agentId?: string) => call("POST", `/api/projects/${pid}/runbooks`, { version: 1, name: `Book ${agentId ?? "none"}`, steps: [{ id: "a", type: "analyze", ...(agentId ? { agentId } : {}) }] });
        expect((await book("security")).status).toBe(409);
        const made = await book("ux");
        expect(made.status, JSON.stringify(made.body)).toBe(201);
        expect(made.body.definition.steps[0].agentId).toBe("ux");
        const runId = (await call("POST", `/api/projects/${pid}/runbooks/${made.body.id}/run`)).body.runId as string;
        const run = await until(pid, runId, (r) => Boolean(r.steps?.[0]?.jobId) || r.finished);
        const job = platform.repo.getJob(run.steps[0].jobId as string)!;
        expect(job.options.agentId).toBe("ux");
        expect(switchesOn(job.options)).toEqual(["healthChecks"]);
        platform.repo.setJobStatus(job.id, "COMPLETED");
        await until(pid, runId, (r) => r.finished);
        // A step that names no agent in a project of several: the step fails with the question, and no job is made.
        const none = await book();
        const noneRun = (await call("POST", `/api/projects/${pid}/runbooks/${none.body.id}/run`)).body.runId as string;
        const failed = await until(pid, noneRun, (r) => r.finished);
        expect(failed.steps[0]).toMatchObject({ status: "failed", reason: "Choose which testing agent runs: the Accessibility Testing Agent or the UX Testing Agent." });
        expect(failed.steps[0].jobId ?? null).toBeNull();
    });
});

describe("the project list", () => {
    it("carries each agent's newest run with what its checks found, and whether a failed one saved results", async () => {
        const pid = await project("Listed agents", ["agent"], ["api", "localization", "ux"]);
        const appId = platform.repo.getLatestApplicationPublic(pid)!.id as string;
        const run = async (agentId: string, status: "COMPLETED" | "PARTIALLY_COMPLETED" | "FAILED", error?: string) => {
            const j = await platform.repo.createJob(pid, appId, { ...DEFAULT_JOB_OPTIONS, agentId: agentId as never });
            platform.repo.setJobStatus(j.id, status, error);
            await new Promise((r) => setTimeout(r, 5));
            return j.id;
        };
        const summary = (jobId: string, total: number, review: number, failed: number) =>
            platform.db.run(
                "INSERT INTO run_summaries (job_id, project_id, mode, trigger_kind, job_status, finished_at, total, validated, needs_review, failed, flaky, pass_rate, results_json, diff_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                jobId, pid, "generate", "manual", "PARTIALLY_COMPLETED", new Date().toISOString(), total, total - review - failed, review, failed, 0, 50, "[]", "{}",
            );
        summary(await run("api", "PARTIALLY_COMPLETED"), 9, 9, 0);
        summary(await run("api", "PARTIALLY_COMPLETED", "Details expired."), 39, 5, 1);
        const l10n = await run("localization", "FAILED", "Worker lost");
        await run("ux", "FAILED", "Worker lost");
        platform.db.run("INSERT INTO artifacts (id, project_id, job_id, kind, path, created_at) VALUES (?,?,?,?,?,?)", "listed-l10n", pid, l10n, "l10n-report", "x/report.json", new Date().toISOString());

        const want = [
            { agentId: "ux", status: "FAILED", error: "Worker lost", checks: null, saved: false },
            { agentId: "localization", status: "FAILED", error: "Worker lost", checks: null, saved: true },
            { agentId: "api", status: "PARTIALLY_COMPLETED", error: "Details expired.", checks: { total: 39, found: 5, unclear: 1 }, saved: true },
        ];
        const listed = (rows: Array<{ id: string; latest_runs: unknown }>) => rows.find((r) => r.id === pid)!.latest_runs;
        expect(listed((await call("GET", "/api/projects")).body)).toEqual(want);
        expect(listed((await call("GET", "/api/projects?limit=100")).body.projects)).toEqual(want);
    });
});
