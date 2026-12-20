/**
 * What each testing agent needs before its run starts (preflight; CONTRACT.md §1.1, §2). Declarations only: every check is a shared adapter
 * (engine/preflight/run.ts ENGINE_CHECKS, engine/preflight/browser.ts BROWSER_CHECKS, preflight/adapters.ts serverChecks), named by `check`.
 * No platform imports at run time: the runner's explore-child reads EXECUTOR_REQUIREMENTS from here.
 *
 * Built from what each agent really executes (testing-agents.ts agentRunOptions, job-runner.ts, orchestrator.ts):
 *   - every web exploration launches Chromium first (orchestrator.ts runWebAndApiGeneration), the API agent's API-only run included;
 *   - a Test Case Generation run from requirements alone (options.requirementsOnly) needs no browser and no address; a phone-only run
 *     drives the phone, not a browser (the phone itself is checked when the run is created, server.ts assertPhoneExploration);
 *   - the application must answer when pages are explored (target "web"); an API address when one is given (target "api").
 */
import type { EngineEvent } from "../../engine/context.js";
import { BROWSER_REQUIREMENTS, BROWSER_START_FAILED } from "../../engine/preflight/browser.js";
import { z } from "zod";
import type { PreflightInput, PreflightResult, Requirement } from "../../engine/preflight/types.js";
import type { AgentId } from "../testing-agents/agents.js";

const EXPLORING_MODES = new Set(["generate", "plain", "agent"]);
/** The run drives a browser: an exploration, a described test or an agent run, of a web app or its API, not from requirements alone. */
export const explores = (o: PreflightInput): boolean => EXPLORING_MODES.has(o.mode || "generate") && o.options.requirementsOnly !== true && o.targets.some((t) => t === "web" || t === "api");
/**
 * A plan-only continue of a stopped exploration (`resumeFrom`) starts from the pages and API calls its checkpoint kept and opens none of
 * them again (orchestrator `from`), so the application's addresses are not needed. Without a checkpoint it crawls again, and a closed
 * address then fails in discovery, as before the checks existed.
 */
const fromCheckpoint = (o: PreflightInput): boolean => o.options.planOnly === true && typeof o.options.resumeFrom === "string" && o.options.resumeFrom !== "";
const pages = (o: PreflightInput): boolean => explores(o) && o.targets.includes("web") && !fromCheckpoint(o);
const apis = (o: PreflightInput): boolean => explores(o) && o.targets.includes("api") && !fromCheckpoint(o);

const EXPLORES = { when: "the run explores the application in a browser", applies: explores };

/**
 * PF2's browser items: Chromium is required whenever the run explores. Another engine (Firefox, WebKit) keeps its own condition (the run's
 * variants name it) but is optional: without it those sizes are not tested and the report says so (CONTRACT.md §4.6), the rest runs.
 */
const BROWSER: Requirement[] = BROWSER_REQUIREMENTS.map((r) => (r.id.startsWith("browser.engine.") ? { ...r, level: "optional" as const } : { ...r, level: "conditional" as const, condition: EXPLORES }));

/** A Test Case Generation run from requirements alone is written on the platform (job-runner.ts writeCasesFromRequirements): no runner. */
const USES_RUNNER = { when: "the run uses your runner", applies: (o: PreflightInput) => o.options.requirementsOnly !== true };
const RUNNER: Requirement[] = [
    { id: "runner.online", label: "Runner connected", kind: "runner", level: "conditional", condition: USES_RUNNER, check: "runner.online", site: "server" },
    // What the runner last reported about its browser; the runner itself checks it for real before its engine starts.
    { id: "runner.capability", label: "Runner has a browser", kind: "runner", level: "conditional", condition: EXPLORES, check: "runner.capability", site: "server", after: ["runner.online"] },
];

/**
 * What the machine that runs the engine checks (the runner in runners mode, else the server): the browser and the addresses it must reach.
 * The same for every agent, so the runner needs no agent id to pick them.
 */
export const EXECUTOR_REQUIREMENTS: Requirement[] = [
    ...BROWSER,
    { id: "app.reachable", label: "Application URL", kind: "app-reachable", level: "conditional", condition: { when: "the run explores the application's pages", applies: pages }, check: "app.reachable", site: "executor" },
    { id: "api.reachable", label: "API address", kind: "api-reachable", level: "conditional", condition: { when: "the run tests the API", applies: apis }, check: "api.reachable", site: "executor" },
];

const AI: Requirement = { id: "ai.provider", label: "AI provider configuration", kind: "ai-provider", level: "required", check: "ai.provider", site: "server" };
const STORAGE: Requirement = { id: "storage.writable", label: "Evidence storage", kind: "storage", level: "required", check: "storage.writable", site: "server" };
/** The person who started the run may still run this project's tests (their access can change between the click and the start). */
const PERMISSION: Requirement = { id: "permission", label: "Allowed to run tests in this project", kind: "permission", level: "required", check: "permission", site: "server" };

/** Every agent run: the runner, the AI, the starter's permission, somewhere to keep what it finds, the browser and the addresses. */
const COMMON: Requirement[] = [...RUNNER, AI, PERMISSION, STORAGE, ...EXECUTOR_REQUIREMENTS];
/** A rule-based agent (testing-agents.ts RULE_BASED_AGENTS) asks the AI nothing about web pages: only a phone app's exploration needs it. */
const RULES: Requirement[] = COMMON.map((r) => (r === AI ? { ...AI, level: "conditional" as const, condition: { when: "the run explores a phone app", applies: (o: PreflightInput) => o.targets.includes("mobile") } } : r));

/** Runs of existing tests, described tests and agent runs without an agent of the Workspace: the runner and, when they explore, the browser. */
export const BASELINE_REQUIREMENTS: Requirement[] = [...RUNNER, ...EXECUTOR_REQUIREMENTS];

export const AGENT_REQUIREMENTS: Record<AgentId, Requirement[]> = {
    "test-generation": COMMON,
    // The OpenAPI document or the calls earlier explorations captured (testing-agents/inputs-routes.ts missingInputs, the creation route's 409 rule).
    api: [...COMMON, { id: "input.openapi", label: "API documentation or captured API calls", kind: "input", level: "required", check: "input.present", site: "server" }],
    accessibility: [...RULES, { id: "package.@axe-core/playwright", label: "Accessibility rules (axe-core)", kind: "package", level: "required", check: "package.resolve", site: "server" }],
    security: [
        ...RULES,
        // Access checks compare test accounts: without them the passive checks still run, and the report says the access checks did not.
        { id: "credentials.accounts", label: "Test accounts", kind: "credentials", level: "optional", condition: { when: "access checks are on", applies: (o) => o.options.accessChecks === true }, coverage: "Access checks: whether restricted pages and API calls stay closed to lesser accounts", check: "credentials.present", site: "server" },
    ],
    // Screenshot storage is in COMMON (baselines and size pictures); the sizes' and engines' browsers are the browser items above.
    "responsive-ui": RULES,
    // The same browser and addresses as the other rule-based agents; the languages are checked when the run is started (server.ts, 422).
    localization: RULES,
    // Without AI screen review its checks are rules too (rule-based.ts ruleBasedRun): the AI is needed only when the review is asked for.
    ux: [
        ...COMMON.map((r) => (r === AI ? { ...AI, level: "conditional" as const, condition: { when: "AI screen review is on", applies: (o: PreflightInput) => o.options.visionChecks === true } } : r)),
        { id: "ai.vision", label: "AI model that can read images", kind: "ai-provider", level: "optional", condition: { when: "AI screen review is on", applies: (o) => o.options.visionChecks === true }, coverage: "AI screen review: whether each key page looks right", check: "ai.vision", site: "server" },
    ],
    performance: RULES,
    // Not available: never runs, so nothing to check.
    chatbot: [],
};

// ── after a ready preflight ─────────────────────────────────────────────────────────────────────────────

/** A browser that could not start or died, or an address that stopped answering: the computer's problem, never a finding about the app. */
const INFRA_FAILURE = new RegExp([BROWSER_START_FAILED.source, "Target page, context or browser has been closed", "Browser closed", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "ETIMEDOUT", "net::ERR_"].join("|"), "i");

/**
 * The run's one `infra_failure` event when it ended on such a problem (CONTRACT.md §4.7), with the raw error for Technical details; else
 * undefined. The run stays failed: what it had not reached is not tested, and nothing about the application is judged from it.
 */
export function infraFailureEvent(message: string): EngineEvent | undefined {
    if (!INFRA_FAILURE.test(message)) return undefined;
    return {
        stage: "orchestration",
        kind: "infra_failure",
        level: "error",
        message: "The run stopped on a problem with the computer that runs it, not with the application. What it had not reached is not tested.",
        data: { diagnostics: message.slice(0, 2000) },
    };
}

// ── a runner's result, as the platform reads it ─────────────────────────────────────────────────────────

const text = (max: number) => z.string().max(max);
const ItemWire = z.object({
    id: text(200),
    label: text(200),
    kind: z.enum(["runner", "ai-provider", "browser", "package", "os-deps", "app-reachable", "api-reachable", "credentials", "input", "permission", "storage", "network", "phone", "tool"]),
    level: z.enum(["required", "optional", "conditional"]),
    condition: text(300).optional(),
    result: z.enum(["ready", "missing", "incompatible", "skipped", "not-needed", "degraded"]),
    detected: text(300).optional(),
    reason: text(1000).optional(),
    remediation: text(1000).optional(),
    owner: z.enum(["user", "platform"]),
    recovery: z.union([z.object({ attempted: z.literal(false) }), z.object({ attempted: z.literal(true), ok: z.boolean(), reason: text(1000).optional() })]),
    site: z.literal("executor"),
    diagnostics: text(2000).optional(),
});
const ResultWire = z.object({
    version: z.literal(1),
    agentId: text(64).nullable(),
    mode: text(32),
    checkedAt: text(40),
    durationMs: z.number().nonnegative(),
    where: z.literal("runner"),
    runnerName: text(200).optional(),
    items: z.array(ItemWire).max(50),
    readiness: z.enum(["ready", "degraded", "blocked"]),
    blockedBy: z.enum(["user", "platform"]).optional(),
    reducedCoverage: z.array(text(300)).max(50),
});

const EXECUTOR_IDS = new Set(EXECUTOR_REQUIREMENTS.map((r) => r.id));

/**
 * A runner's `preflight` event data, when it is one: only the executor's own items (by id, so a runner cannot overwrite a server item
 * such as the permission or AI check in the stored result), sizes capped. Anything else is not kept as the job's preflight (the
 * event row itself stays, as every runner event does). Readiness is worked out again from the items when it is merged (service.ts).
 */
export function runnerPreflightOf(data: unknown): PreflightResult | undefined {
    const r = ResultWire.safeParse(data);
    return r.success && r.data.items.every((i) => EXECUTOR_IDS.has(i.id)) ? (r.data as PreflightResult) : undefined;
}
