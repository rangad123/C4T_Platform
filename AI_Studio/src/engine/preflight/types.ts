/**
 * Preflight: what an agent run needs before it starts, checked where it runs (CONTRACT.md §2-§3, preflight-responsive programme).
 * No platform imports: the runner bundle imports this file.
 */

export type RequirementKind =
    | "runner"
    | "ai-provider"
    | "browser"
    | "package"
    | "os-deps"
    | "app-reachable"
    | "api-reachable"
    | "credentials"
    | "input"
    | "permission"
    | "storage"
    | "network"
    | "phone"
    | "tool";
export type RequirementLevel = "required" | "optional" | "conditional";
/** Who must act on a failure. "user": their settings or inputs. "platform": the computer or environment. */
export type FailureOwner = "user" | "platform";
/** Where the check must run. "server": the platform process. "executor": the machine that runs the engine (the runner in runners mode, else the server). */
export type CheckSite = "server" | "executor";

export interface Requirement {
    /** Stable, dotted: "browser.launch", "ai.provider", "input.openapi". */
    id: string;
    /** The table row in the UI: "Chromium", "Browser dependencies", "Application URL". */
    label: string;
    kind: RequirementKind;
    level: RequirementLevel;
    /** "conditional" (or "optional"): when it applies, in words (shown) and as a predicate over the run's options; not applying is "not-needed". */
    condition?: { when: string; applies: (o: PreflightInput) => boolean };
    /** What it unlocks when optional: the coverage the report must say is missing if it fails. */
    coverage?: string;
    /** A CheckAdapter id. */
    check: string;
    /** A ProvisionAdapter id (safe, automatic only). */
    provision?: string;
    site: CheckSite;
    /** Ids that must pass first; a failed dependency makes this "skipped" (never "failed" twice for one cause). */
    after?: string[];
}

/** What a check sees: the run's options and the facts of where it runs. Plain data so it crosses to the runner. */
export interface PreflightInput {
    agentId: string | null;
    mode: string;
    targets: string[];
    platforms: string[];
    /** The job options (variants, visionChecks, accessChecks, requirementsOnly…). */
    options: Record<string, unknown>;
    url?: string;
    apiBaseUrl?: string;
    openApiUrl?: string;
    /** The runner's BrowserLaunch, or none (Playwright's Chromium). */
    browserChoice?: { channel?: string; executablePath?: string };
    headless: boolean;
}

export interface CheckOutcome {
    /** warn: works, with something worth saying (old browser, slow host). */
    status: "pass" | "fail" | "warn";
    /** fail only: "incompatible" when something is there but the wrong one (a wrong browser revision); default "missing". */
    failure?: "missing" | "incompatible";
    /** Version / path-free configuration ("Chromium 158.0.8127.18, Playwright 1.65.0"). */
    detected?: string;
    /** One plain sentence, no paths to the platform (runner rule), no secrets. */
    reason?: string;
    /** What to do, imperative, one or two sentences. */
    remediation?: string;
    /** Default from kind: input/credentials/permission/ai-provider → user; the rest → platform. */
    owner?: FailureOwner;
    /** Trimmed raw error (≤2000 chars, redacted), for "Technical details" only. */
    diagnostics?: string;
}
export type CheckAdapter = (req: Requirement, input: PreflightInput, signal: AbortSignal) => Promise<CheckOutcome>;
export type ProvisionAdapter = (req: Requirement, input: PreflightInput, signal: AbortSignal, log: (line: string) => void) => Promise<{ ok: boolean; reason?: string }>;

export type ItemResult = "ready" | "missing" | "incompatible" | "skipped" | "not-needed" | "degraded" | "at-start";
export interface PreflightItem {
    id: string;
    label: string;
    kind: RequirementKind;
    level: RequirementLevel;
    /** The condition's words; applied → shown as "required (because …)". */
    condition?: string;
    /** not-needed: conditional that does not apply; degraded: optional that failed; at-start: a check-only run found it missing, and the run sets it up when it starts. */
    result: ItemResult;
    detected?: string;
    reason?: string;
    remediation?: string;
    owner: FailureOwner;
    /** ok:true only after a passing RE-check. */
    recovery: { attempted: false } | { attempted: true; ok: boolean; reason?: string };
    site: CheckSite;
    diagnostics?: string;
}
export interface PreflightResult {
    version: 1;
    agentId: string | null;
    mode: string;
    checkedAt: string;
    durationMs: number;
    where: "server" | "runner";
    runnerName?: string;
    items: PreflightItem[];
    /** ready: every required item ready; degraded: ready, with some optional items failed; blocked: a required item is not ready. */
    readiness: "ready" | "degraded" | "blocked";
    /** blocked only: who must act. "user" when every failing required item is the user's, else "platform". */
    blockedBy?: FailureOwner;
    /** degraded: the coverage strings of failed optional items, for the report's limitations. */
    reducedCoverage: string[];
}

export const okResult = (r: ItemResult): boolean => r === "ready" || r === "not-needed" || r === "at-start";
/** The item a blocked run names: the first required one that is not ready, else the first required one left unchecked. */
export function firstBlocker<T extends Pick<PreflightItem, "level" | "result">>(items: readonly T[]): T | undefined {
    return items.find((i) => i.level !== "optional" && !okResult(i.result) && i.result !== "skipped") ?? items.find((i) => i.level !== "optional" && i.result === "skipped");
}

export const PREFLIGHT_BLOCKED = "Preflight: this run did not start. ";
/** "includes", not "startsWith": a runner's error comes wrapped ("The exploration could not finish: Preflight: …", task-runner.ts). */
export const isPreflightBlocked = (error: string | null | undefined): boolean => Boolean(error?.includes(PREFLIGHT_BLOCKED));
/** What a blocked run's error says was missing and what to do, without the PREFLIGHT_BLOCKED words (or anything a runner put before them). */
export const preflightWhy = (error: string): string => error.slice(error.indexOf(PREFLIGHT_BLOCKED) + PREFLIGHT_BLOCKED.length).trim();
