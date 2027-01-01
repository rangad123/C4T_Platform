/**
 * A planned test that hands over between two people, in a real browser against a local leave application (fixtures/leave-app.ts), planned
 * and written by a scripted model double (never a real model): an employee submits a request, a manager approves it, the employee sees it
 * approved. The saved script signs each of them in itself, passes, and fails when the approval is broken; a manager who cannot sign in is a
 * sign-in problem, both while the test is written and in a later run.
 * Fixture site: port 9926. Run under the browser lock:
 *   node scripts/with-lock.mjs browser -- npx vitest run tests/engine/authoring/hand-over.test.ts
 */
import { MockLanguageModelV3 } from "ai/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { runGeneration, type GenerationSink } from "../../../src/engine/orchestrator.js";
import type { TestSpec } from "../../../src/engine/spec/schema.js";
import { runScripts, type RunEnv } from "../../../src/engine/validation/runner.js";
import { classifyFailedRun } from "../../../src/engine/validation/validator.js";
import { EMPLOYEE, MANAGER, startLeaveApp, type LeaveApp } from "../../fixtures/leave-app.js";

let app: LeaveApp;
beforeAll(async () => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    app = await startLeaveApp(9926);
}, 30_000);
afterAll(async () => {
    await app?.close();
});

type Call = { tool: string; input: Record<string, unknown> };
const row = { by: "role", role: "row", value: "Trip {{unique}}" };
const as = (account: string): Call => ({ tool: "continueAs", input: { account } });
const submit: Call[] = [
    { tool: "navigate", input: { url: "/leave/new" } },
    { tool: "fill", input: { target: { by: "label", value: "Reason" }, value: "Trip {{unique}}" } },
    { tool: "click", input: { target: { by: "role", role: "button", value: "Submit request" } } },
    { tool: "assert", input: { check: "visible", target: { by: "role", role: "cell", value: "Pending", within: row } } },
];
const approve: Call[] = [
    { tool: "navigate", input: { url: "/approvals" } },
    { tool: "click", input: { target: { by: "role", role: "button", value: "Approve", within: row } } },
];
const seeApproved: Call[] = [
    { tool: "navigate", input: { url: "/requests" } },
    { tool: "assert", input: { check: "visible", target: { by: "role", role: "cell", value: "Approved", within: row }, source: "expected:1" } },
];
const finish: Call = { tool: "finish", input: { result: "complete", explanation: "The request was approved" } };
const HAND_OVER: Call[] = [as("employee"), ...submit, as("manager"), ...approve, as("employee"), ...seeApproved, finish];
const DOES = ["submits a leave request on /leave/new", "approves the request on /approvals", "sees the request as Approved on /requests"];
const PLANNED = {
    title: "Leave request is approved", description: "A request goes from the employee to the manager and back", category: "Leave", priority: "high", journey: "Ask for leave", startPath: "/leave/new", requiresAuth: true,
    preconditions: [], steps: ["Submit a request", "Approve it", "Look at its status"], expectedResults: ['The request shows the status "Approved"'], requirements: [],
    handOver: [{ account: "employee", does: DOES[0] }, { account: "manager", does: DOES[1] }, { account: "employee", does: DOES[2] }],
};

/** Everything the run wrote or sent: prompts, events, saved tests and scripts. */
interface Written {
    prompts: string[];
    events: Array<{ kind: string; message: string }>;
    tests: Array<{ spec: TestSpec; validation: string }>;
    scripts: Map<string, string>;
}
async function explore(calls: Call[], roles: Array<{ name: string; username: string; password: string }>): Promise<Written> {
    const out: Written = { prompts: [], events: [], tests: [], scripts: new Map() };
    const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
    const model = new MockLanguageModelV3({
        doGenerate: async (options) => {
            out.prompts.push(JSON.stringify(options.prompt));
            const next = calls[options.prompt.filter((m) => m.role === "assistant").length];
            if (!next) return { content: [{ type: "text" as const, text: "done" }], finishReason: { unified: "stop" as const, raw: "stop" }, usage, warnings: [] };
            return { content: [{ type: "tool-call" as const, toolCallId: `c${Math.random()}`, toolName: next.tool, input: JSON.stringify(next.input) }], finishReason: { unified: "tool-calls" as const, raw: "tool_calls" }, usage, warnings: [] };
        },
    });
    const llm = {
        modelName: "scripted", model, usage: { inputTokens: 0, outputTokens: 0 }, text: async () => "yes",
        object: async ({ system, prompt, purpose, schema }: { system: string; prompt: string; purpose?: string; schema: { parse(v: unknown): unknown } }) => {
            out.prompts.push(prompt);
            if (/analysing a web application/.test(system)) return { siteType: "business", purpose: "Leave requests", features: ["Leave"], pagePurposes: [], journeys: [], authenticationMechanisms: ["form"] };
            if (purpose === "planning") return schema.parse({ scenarios: [PLANNED] });
            throw new Error(`not scripted: ${purpose ?? system.slice(0, 40)}`);
        },
    } as unknown as LlmClient;
    let n = 0;
    const sink: GenerationSink = {
        phase: async () => undefined,
        counters: async () => undefined,
        saveModel: async () => undefined,
        nextTestKey: async (prefix) => `${prefix}-${String(++n).padStart(3, "0")}`,
        createTest: async ({ spec, validation }) => {
            out.tests.push({ spec, validation });
            return { id: spec.testId, testId: spec.testId };
        },
        updateTest: async (h, patch) => {
            const t = out.tests.find((x) => x.spec.testId === h.testId)!;
            Object.assign(t, { ...(patch.spec ? { spec: patch.spec } : {}), ...(patch.validation ? { validation: patch.validation } : {}) });
        },
        saveScript: async (h, script) => {
            out.scripts.set(h.testId, script.content);
            return `script-${h.testId}`;
        },
        recordExecution: async () => undefined,
        saveTextArtifact: async () => undefined,
        saveBaselines: async () => undefined,
        loadBaselines: async () => [],
        startAgentRun: async (_role, subject) => `run-${subject.split(" ")[0]}`,
        agentAction: () => undefined,
        finishAgentRun: async () => undefined,
    };
    await runGeneration(
        { config: loadConfig({ CONCURRENCY: "1" } as never), llm, emit: (e) => out.events.push({ kind: e.kind, message: e.message + JSON.stringify(e.data ?? {}) }) },
        {
            url: app.url, targets: ["web"], maxPages: 8, maxDepth: 2, maxScenarios: 1, allowMutatingApiTests: true, useMemory: false, credentials: EMPLOYEE, roles, runTestCases: true,
            functionalTests: true, accessibility: false, healthChecks: false, securityChecks: false, inputChecks: false, contractChecks: false, accessChecks: false, visionChecks: false,
        } as never,
        sink,
    );
    return out;
}
const ROLES = [{ name: "employee", ...EMPLOYEE }, { name: "manager", ...MANAGER }];

describe("a planned test that hands over between two test accounts", () => {
    let spec: TestSpec;
    let script: string;
    const run = async (roles: RunEnv["roles"] = ROLES) => (await runScripts(loadConfig({}).scratchDir, [{ testId: spec.testId, filename: "hand-over.spec.ts", content: script }], { baseUrl: app.url, credentials: EMPLOYEE, roles, headless: true }))[0]!;

    it("is planned, written and passed with each person signed in as themselves", async () => {
        const out = await explore(HAND_OVER, ROLES);
        const made = out.tests.find((t) => t.spec.title === PLANNED.title);
        expect(made, JSON.stringify(out.events).slice(-4000)).toMatchObject({ validation: "VALIDATED" });
        spec = made!.spec;
        script = out.scripts.get(spec.testId)!;
        // The test says who does what, and its steps switch in that order.
        expect(spec.preconditions.join("\n")).toContain(`1. “employee”: ${DOES[0]}; 2. “manager”: ${DOES[1]}; 3. “employee”: ${DOES[2]}.`);
        expect(spec.steps.flatMap((s) => (s.action === "continueAs" ? [s.account] : []))).toEqual(["employee", "manager", "employee"]);
        // While it was written and again when it ran: submitted by the one, approved by the other.
        expect(app.requests.length).toBeGreaterThanOrEqual(2);
        for (const r of app.requests) expect(r).toMatchObject({ by: EMPLOYEE.username, approvedBy: MANAGER.username });
        const everything = JSON.stringify([out.prompts, out.events, out.tests, [...out.scripts]]);
        for (const p of [EMPLOYEE, MANAGER]) expect(everything).not.toContain(p.password);
    }, 300_000);

    it("fails at the employee's last check when the approval does nothing", async () => {
        app.approvalWorks = false;
        const r = await run();
        app.approvalWorks = true;
        expect(r.status).toBe("failed");
        expect(r.failedStepIndex).toBe(spec.steps.length - 1);
        expect(classifyFailedRun(spec, r)?.reason ?? "").not.toMatch(/sign in/i);
    }, 120_000);

    it("says the manager could not sign in when their password no longer works, and keeps the password out of it", async () => {
        const r = await run([ROLES[0]!, { ...ROLES[1]!, password: "Old-Password-56" }]);
        expect(r.status).toBe("failed");
        const said = classifyFailedRun(spec, r);
        expect(said).toMatchObject({ status: "FAILED_VALIDATION", reason: expect.stringMatching(/^Could not sign in as the test account “manager”/) });
        expect(JSON.stringify([r, said])).not.toContain("Old-Password-56");
    }, 120_000);

    it("uses the manager's saved sign-in when the account has one, without the form", async () => {
        const cookie = { name: "sid", value: app.session(MANAGER.username), domain: "127.0.0.1", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" };
        const before = app.signIns.length;
        const r = await run([ROLES[0]!, { name: "manager", username: MANAGER.username, password: "", storageState: JSON.stringify({ cookies: [cookie], origins: [], checkUrl: `${app.url}/approvals` }) }]);
        expect(r.error ?? "").toBe("");
        expect(r.status).toBe("passed");
        expect(app.signIns.slice(before)).toEqual([EMPLOYEE.username, EMPLOYEE.username]);
        expect(app.requests.at(-1)).toMatchObject({ by: EMPLOYEE.username, approvedBy: MANAGER.username });
    }, 120_000);

    it("is not written when the manager cannot sign in, and the reason is the sign-in, whatever the writer reports", async () => {
        const blamed: Call = { tool: "finish", input: { result: "defect", explanation: "The approvals page does not open" } };
        const out = await explore([as("employee"), ...submit, as("manager"), blamed], [ROLES[0]!, { ...ROLES[1]!, password: "Old-Password-56" }]);
        expect(out.tests.filter((t) => t.spec.title === PLANNED.title)).toEqual([]);
        expect(out.events.find((e) => e.kind === "scenario_skipped")?.message).toContain("Could not sign in as the test account “manager”");
        expect(JSON.stringify(out)).not.toContain("Old-Password-56");
    }, 240_000);

    it("is not kept when the manager's part was never done as the manager", async () => {
        const out = await explore([as("employee"), ...submit, finish, finish, finish, finish], ROLES);
        expect(out.tests.filter((t) => t.spec.title === PLANNED.title)).toEqual([]);
        expect(out.events.find((e) => e.kind === "scenario_skipped")?.message).toMatch(/never did the part of the test account “manager”/);
    }, 240_000);
});
