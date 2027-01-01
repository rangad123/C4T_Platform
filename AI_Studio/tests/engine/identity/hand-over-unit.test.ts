/**
 * Planned hand-overs between test accounts (fast tier, no browser, no real model): what the planner asks and accepts, which accounts may
 * take part, and what a run treats a test that switches accounts as. The real browser run is ../authoring/hand-over.test.ts.
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { journeyEndPath } from "../../../src/engine/a11y/specs.js";
import { cleanReplayPlan } from "../../../src/engine/explore/clean-account.js";
import { handOverAccounts, handOverGap } from "../../../src/engine/identity/role-differences.js";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { planScenarios, type PlanOptions } from "../../../src/engine/planning/planner.js";
import { TestSpecSchema, type Step } from "../../../src/engine/spec/schema.js";
import type { AppModel, PageModel } from "../../../src/engine/understanding/app-model.js";
import { testAccountLanes } from "../../../src/engine/validation/lanes.js";
import type { ScriptRun } from "../../../src/engine/validation/runner.js";
import { classifyFailedRun } from "../../../src/engine/validation/validator.js";
import { accountOf, attemptOf } from "../../../src/platform/findings/adapters.js";

const page = (path: string): PageModel => ({
    url: `http://leave.test${path}`, path, title: path, type: "content", depth: 1, status: 200, headings: [], forms: [], components: [{ role: "button", name: `${path} button`, locatorHint: "" }],
    links: [], aria: "", text: "", apiCalls: [], revealed: [], consoleErrors: [],
});
const model = {
    url: "http://leave.test", origin: "http://leave.test", siteType: "business", purpose: "Leave", features: [], pages: [page("/"), page("/leave/new")], navigation: [], apis: [], journeys: [], externalDependencies: [],
    documentedTestCases: [], authentication: { required: true, mechanisms: [], loggedIn: true }, stats: { pagesVisited: 2, pagesSkipped: 0, apisFound: 0, durationMs: 0 },
    rolePages: [{ ...page("/approvals"), reachedBy: ["manager"] }],
} as unknown as AppModel;

const planned = (handOver: unknown) => ({
    title: "Leave request is approved", description: "From the employee to the manager", category: "Leave", priority: "high", journey: "Ask for leave", startPath: "/leave/new", requiresAuth: false,
    preconditions: [], steps: ["Submit", "Approve"], expectedResults: ['The request shows the status "Approved"'], requirements: [], handOver,
});
const PARTS = [{ account: "employee", does: "submits a request on /leave/new" }, { account: "manager", does: "approves it on /approvals" }];

async function plan(answer: unknown, over: Partial<PlanOptions> = {}) {
    const prompts: string[] = [];
    const llm = {
        modelName: "scripted", model: {}, usage: { inputTokens: 0, outputTokens: 0 }, text: async () => "",
        object: async ({ prompt, schema }: { prompt: string; schema: { parse(v: unknown): unknown } }) => {
            prompts.push(prompt);
            return schema.parse({ scenarios: [answer] });
        },
    } as unknown as LlmClient;
    const scenarios = await planScenarios({ config: loadConfig({}), llm, emit: () => undefined }, model, { maxScenarios: 1, hasCredentials: true, roles: ["employee", "manager"], ...over } as PlanOptions);
    return { scenario: scenarios[0]!, prompts };
}

describe("planning a hand-over", () => {
    const handOver = ["employee", "manager"];
    it("asks for it, and says in the plan who does what, only when there are accounts to hand over between", async () => {
        const two = await plan(planned(PARTS), { handOver });
        expect(two.prompts[0]).toContain('"handOver"');
        expect(two.scenario).toMatchObject({ handOver: PARTS, requiresAuth: true });
        expect(two.scenario.role).toBeUndefined();
        expect(two.scenario.preconditions.join()).toContain("1. “employee”: submits a request on /leave/new; 2. “manager”: approves it on /approvals.");
        const one = await plan(planned(PARTS));
        expect(one.prompts[0]).not.toMatch(/hand-over|handOver/i);
        expect(one.scenario.handOver).toBeUndefined();
        expect(one.scenario.preconditions).toEqual([]);
    });
    it.each([
        ["an account the project does not have", [PARTS[0], { account: "director", does: "approves it" }]],
        ["one person only", [PARTS[0], { account: "employee", does: "reads it" }]],
        ["a page that account could not open", [PARTS[1], { account: "employee", does: "approves it on /approvals" }]],
    ])("plans a test of one account instead for %s", async (_why, parts) => {
        const { scenario } = await plan(planned(parts), { handOver });
        expect(scenario.title).toBe("Leave request is approved");
        expect(scenario.handOver).toBeUndefined();
        expect(scenario.preconditions).toEqual([]);
    });
});

describe("the accounts that can hand over", () => {
    const main = { username: "own@leave.test", password: "x" };
    const employee = { name: "employee", username: "emp@leave.test", password: "x" };
    const names = (...a: Parameters<typeof handOverAccounts>) => handOverAccounts(...a).map((r) => r.name);
    it("are two people or more who can sign in", () => {
        expect(names([employee], main)).toEqual(["main", "employee"]);
        // The project's own sign-in is the employee: one person, or named once beside another.
        expect(names([employee], { ...main, username: employee.username })).toEqual([]);
        expect(names([employee, { name: "manager", username: "boss@leave.test", password: "", storageState: "{}" }], { ...main, username: employee.username })).toEqual(["employee", "manager"]);
        expect(names([employee, { name: "manager", username: "boss@leave.test", password: "" }], undefined)).toEqual([]);
        expect(names([], main)).toEqual([]);
    });
});

const go = (account: string): Step => ({ action: "continueAs", account, description: "" }) as Step;
const open = (url: string): Step => ({ action: "navigate", url, description: "" }) as Step;
const spec = (id: string, steps: Step[]) => TestSpecSchema.parse({ testId: id, kind: "web", title: id, description: "", category: "Leave", priority: "high", steps });
const handsOver = spec("WEB-001", [go("employee"), open("/leave/new"), go("manager"), open("/approvals")]);

describe("a test that switches accounts", () => {
    it("is unfinished while a person's part is not done as that person, in order", () => {
        expect(handOverGap(handsOver.steps, PARTS)).toBeUndefined();
        expect(handOverGap([go("employee"), open("/leave/new")], PARTS)).toBe(PARTS[1]);
        expect(handOverGap([go("manager"), open("/approvals"), go("employee"), open("/leave/new")], PARTS)).toBe(PARTS[1]);
        // A switch nothing follows is not that person's part.
        expect(handOverGap([go("employee"), open("/leave/new"), go("manager")], PARTS)).toBe(PARTS[1]);
    });
    it("does not run beside another test of any of its accounts", () => {
        const only = (id: string, account: string) => ({ spec: spec(id, [go(account), open("/")]) });
        const [both, employee, manager, other] = testAccountLanes([{ spec: handsOver }, only("WEB-002", "employee"), only("WEB-003", "manager"), only("WEB-004", "auditor")]);
        expect(both).toBeDefined();
        expect([employee, manager]).toEqual([both, both]);
        expect(other).not.toBe(both);
    });
    it("is never replayed as if signed out, nor walked again for a check of one page", () => {
        expect(cleanReplayPlan({ steps: handsOver.steps, roleAccount: false, dataChanges: true })).toMatchObject({ register: false, clean: false });
        expect(journeyEndPath(handsOver, "http://leave.test")).toBeUndefined();
    });
    it("that stops at a switch is a sign-in problem; one that stops after it is not", () => {
        const run = (index: number, error: string) => ({ testId: "WEB-001", status: "failed", durationMs: 1, error, failedStepIndex: index, steps: [{ index, title: "", status: "failed", error }], artifacts: [], responses: [] }) as ScriptRun;
        const refused = run(2, "Error: Could not sign in as “manager”: the sign-in details were not accepted.");
        expect(classifyFailedRun(handsOver, refused)).toMatchObject({ status: "FAILED_VALIDATION", reason: expect.stringMatching(/^Could not sign in as the test account “manager”/) });
        expect(attemptOf(refused, handsOver).environment).toMatch(/^Could not sign in as the test account “manager”/);
        expect(attemptOf(run(3, "Error: expect(locator).toBeVisible() failed"), handsOver).environment).toBeUndefined();
        expect(accountOf(handsOver)).toBe("the “employee” test account, then the “manager” test account");
    });
});
