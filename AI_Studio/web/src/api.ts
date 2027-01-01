export interface Counters {
    pagesDiscovered: number;
    apisDiscovered: number;
    journeysIdentified: number;
    scenariosPlanned: number;
    testsGenerated: number;
    testsValidated: number;
    testsFailedValidation: number;
    testsNeedingReview: number;
    scenariosSkipped: number;
    requirementsTotal?: number;
    requirementsCovered?: number;
    llmInputTokens?: number;
    llmOutputTokens?: number;
    /** Browser / screen-size checks that ran, and how many of them failed. */
    variantChecks?: number;
    variantFailures?: number;
    /** Testing the tests: tests replayed with deliberate faults, faults that took effect, faults they caught, tests given a stronger check. */
    strengthChecked?: number;
    faultsInjected?: number;
    faultsCaught?: number;
    testsStrengthened?: number;
    /** A creation that continued a stopped one: the stopped one's tests it ran (not counted in testsGenerated). */
    testsCarried?: number;
    /** Phone exploration (additive, present only for a phone job): screens the AI has seen and actions it has taken so far. */
    screensSeen?: number;
    actionsTaken?: number;
}
export type PhaseState = "pending" | "running" | "done" | "skipped" | "failed";
export type PhaseKey = "discovery" | "understanding" | "planning" | "generation" | "validation";
export type JobStatus = "QUEUED" | "DISCOVERING" | "ANALYZING" | "PLANNING" | "GENERATING" | "VALIDATING" | "COMPLETED" | "PARTIALLY_COMPLETED" | "FAILED";

export type { PreflightItem, PreflightResult } from "../../src/engine/preflight/types.js";
import type { PreflightResult } from "../../src/engine/preflight/types.js";
import type { TriageSettings } from "./features/triage/types.js";

/** The user journeys a run could not turn into test scripts, each with its reason in plain words (progress_json.journeys). */
export interface JourneyFailures {
    total: number;
    failed: Array<{ scenarioId: string; title: string; reason: string }>;
}

export interface Job {
    jobId: string;
    projectId: string;
    status: JobStatus;
    mode?: "generate" | "validate" | "variants" | "environment" | "plain" | "agent" | "verify";
    /** An exploration that stops at a plan: nothing is created or run until the person confirms it (see features/onboarding). */
    planOnly?: boolean;
    /** Creation that starts from the plan an earlier exploration kept (that plan job's id). */
    fromPlan?: string;
    /** A stopped exploration, or a stopped creation from a plan, that can carry on from where it stopped (POST /projects/:id/explorations/:jobId/continue). */
    canContinue?: true;
    /** This job carries on the stopped one with this id. */
    continues?: string;
    /** Name of the environment (staging, production...) a run in "environment" mode targeted. */
    environment?: string | null;
    /** A verification run that checks a claimed fix (Check the fix). */
    fixCheck?: true;
    /** Who started the run: a person, a schedule, or a deploy pipeline. */
    trigger?: "manual" | "schedule" | "deploy";
    scheduleId?: string | null;
    /** Where a validation, variant or environment run happened (the platform server or a runner agent). */
    ranOn?: RanOn;
    /** True while this job is in a browser-driven part a person can watch (the Explorer view). */
    canWatch?: boolean;
    /** What an exploration looks at ("mobile" is an Android app on a phone or emulator). Absent on jobs made before phone exploration. */
    targets?: Array<"web" | "api" | "mobile">;
    /** Whose run it is (Agent Workspace D1): absent for runs of projects without the Workspace and for older runs. */
    agentId?: string;
    /** Its checks are fixed rules, not the AI (the server decides: testing-agents/rule-based.ts ruleBasedRun). */
    byRules?: true;
    /** Deploy runs: what the pipeline said about the deploy. */
    deploy?: { commit?: string; environment?: string; label?: string } | null;
    /** Each phase's state, and the checks made before the run (preflight; the server and the runner's results merged, src/platform/preflight). */
    progress: Record<PhaseKey, PhaseState> & { preflight?: PreflightResult; journeys?: JourneyFailures };
    counters: Counters;
    /** A job that builds a written test case's script (Generate test scripts): that case's id. */
    caseId?: string;
    /** With `caseId`: how many test cases are queued to be built after this one. */
    casesLeft?: number;
    error: string | null;
    /** Only for a run that was cancelled: how many tests reached a result and how many did not run, and a sentence made from those facts. */
    cancelled?: { planned: number; ran: number; notRun: number; note: string } | null;
    createdAt: string;
    startedAt: string | null;
    finishedAt: string | null;
}

export type ValidationStatus = "PENDING" | "VALIDATING" | "VALIDATED" | "FAILED_VALIDATION" | "NEEDS_REVIEW";
/** Where a run happened (a small field on the job objects). */
export type RanOn = { kind: "platform" } | { kind: "agent"; agentId: string; name: string; /** The browser the runner's web tests used (from a runner that reports it). */ browser?: WebBrowserUsed };
/** A Chromium-family browser on a runner: Playwright's own Chromium (already there, or downloaded by the runner) or the computer's Chrome or Edge. */
export interface WebBrowserUsed {
    name: "chromium" | "chrome" | "msedge";
    version?: string;
    source: "installed" | "downloaded" | "bundled";
}
export type Severity = "critical" | "high" | "medium" | "low";

export interface TestSummary {
    id: string;
    projectId: string;
    testId: string;
    title: string;
    suite: string;
    kind: "web" | "api" | "mobile" | "desktop";
    type: string;
    priority: "critical" | "high" | "medium" | "low";
    framework: string;
    validationStatus: ValidationStatus;
    validationReason: string | null;
    /** Its stored steps cannot be read: it is left out of runs (validationReason says so). */
    unreadable?: true;
    attempts: number;
    /** Only for NEEDS_REVIEW findings. */
    severity: { severity: Severity; basis: string } | null;
    /** Does the test check anything? Advice only; never changes the test's status. */
    quality?: { level: "good" | "weak"; reasons: string[] } | null;
    /** Other browsers / screen sizes this test was checked on (null = never checked). */
    compat?: import("./features/variants/variants.js").CompatBrief | null;
    /** Present only while the test is in quarantine: it still runs and is shown, but counts for nothing. */
    quarantine?: { reason: string; since: string; expiresAt: string };
    /** Present only for a hand-written test: its script, not a specification, is the source of truth. */
    custom?: import("./features/code/code.js").CustomInfo;
    updatedAt: string;
}

export interface ProjectRow {
    id: string;
    name: string;
    created_at: string;
    test_count: number;
    validated_count: number;
    url: string | null;
    last_job_status: JobStatus | null;
    /** The newest job's mode ("agent" for an Agent Workspace run); absent from older servers. */
    last_job_mode?: Job["mode"] | null;
    /** The folder the project is in, and when it was archived (archived ones are listed only with ?archived=include). */
    folder_id?: string | null;
    archived_at?: string | null;
    organization_id?: string | null;
    /** What the project tests and how (the server sends them with every row); read through `projectKind`. */
    platforms?: Platform[];
    testingModes?: TestingMode[];
    /** How many written test cases the project has (absent from older servers). */
    case_count?: number;
    /** A Bug Triage project has no platform, URL, tests or runs (absent = "testing"). */
    projectType?: ProjectType;
    triageSettings?: TriageSettings;
    /** Each of its agents' newest run, newest first (src/platform/testing-agents/workspace.ts listedRuns); absent from older servers. */
    latest_runs?: ListedRun[];
}

export interface ListedRun {
    /** Null: a run that names no agent. */
    agentId: string | null;
    status: JobStatus;
    error: string | null;
    /** Its checks with a result, those that found a problem and those without a clear result; null when it counts none. */
    checks: { total: number; found: number; unclear: number } | null;
    /** It saved something to read, also when it failed. */
    saved: boolean;
}

export interface ProjectDetail {
    id: string;
    name: string;
    created_at: string;
    test_count: number;
    validated_count: number;
    /** How many written test cases the project has (absent from older servers). */
    case_count?: number;
    application: { id: string; url: string; config: Record<string, unknown> } | null;
    latestJob: Job | null;
    suites: Array<{ id: string; name: string; slug: string; total: number; validated: number }>;
    mobile: MobileApp | null;
    /** What the project tests and how (US-010). Absent from older servers; read through `projectShape`. */
    platforms?: Platform[];
    testingModes?: TestingMode[];
    codeEngines?: { web?: "playwright"; mobile?: "taqwright" };
    organization_id?: string | null;
    /** The Crowd4Test project this one is linked to, for reference only (it grants nobody access). */
    c4tProject?: { id: string; reference: string | null; title: string | null } | null;
    /** What the person asking may do on this project, and whether they are its Project Admin. */
    access?: { projectAdmin: boolean; permissions: string[] };
    /** Set while the project is archived (read-only, no runs). */
    archived_at?: string | null;
    folder_id?: string | null;
    projectType?: ProjectType;
    triageSettings?: TriageSettings;
}

export type ProjectType = "testing" | "triage";
export type Platform = "web" | "android" | "ios";
export type TestingMode = "agent" | "code";
export const PLATFORM_WORDS: Record<Platform, string> = { web: "Web", android: "Android", ios: "iOS" };
export const MODE_WORDS: Record<TestingMode, string> = { agent: "AI agent", code: "Code" };
/** A project's platforms and modes, with the defaults an older server or an older project implies. */
export function projectShape(p: Pick<ProjectDetail, "platforms" | "testingModes"> | null | undefined): { platforms: Platform[]; testingModes: TestingMode[] } {
    return { platforms: p?.platforms?.length ? p.platforms : ["web"], testingModes: p?.testingModes?.length ? p.testingModes : ["agent", "code"] };
}
/** The kind of project, which decides its tabs and dashboard: "agent" (tested by the AI agent only), "code" (code only), "mixed" (both modes, made before a project had one), or "triage" (a Bug Triage project). */
export type ProjectKind = "agent" | "code" | "mixed" | "triage";
export function projectKind(p: (Pick<ProjectDetail, "platforms" | "testingModes"> & { projectType?: ProjectType }) | null | undefined): ProjectKind {
    if (p?.projectType === "triage") return "triage";
    const m = projectShape(p).testingModes;
    return m.includes("agent") && m.includes("code") ? "mixed" : m.includes("code") ? "code" : "agent";
}

export interface EventRow {
    id: number;
    stage: string;
    kind: string;
    level: string;
    message: string;
    createdAt: string;
    /** The event's facts when it has some (phone explorations: counters, the stop reason, a question waiting for a person). */
    data?: unknown;
}

export interface MobileApp {
    appPackage: string | null;
    apk: string | null;
    avd: string | null;
    /** iOS app already installed on the simulator, and the simulator by name (present only when set). */
    iosBundleId?: string;
    simulator?: string;
    /** Android: clear the app's data before every test, and permissions granted before every test (present only when on). */
    cleanStart?: boolean;
    grantPermissions?: string[];
    /** Android: the screen that opens the app, as the last run resolved it on the phone (read-only). */
    appActivity?: string;
}

export interface PlatformConfig {
    /** `via`: the server's own key, or (none on the server) the working Crowd4Test configuration named `label` that managed projects use. */
    llm: { provider: string; model: string; configured: boolean; via?: "server" | "configuration" | "none"; label?: string };
    /** Whether a run or an exploration started now would start: false while tests are switched off on this server (no worker). */
    runsHere?: boolean;
    /** "runners" on the hosted platform: every run goes to a runner and this server runs no test itself. "local" (or absent): as before. */
    executionMode?: "local" | "runners";
    /** Can this machine run mobile tests (Android toolchain + emulator)? */
    mobile?: { available: boolean; reason?: string; avds: string[]; toolchain: "managed" | "system" | "none" };
    authRequired: boolean;
    /** Which Playwright browsers are installed on the computer that runs the platform. */
    browsers?: { chromium: boolean; firefox: boolean; webkit: boolean };
    /** The extra browsers / screen sizes a user can ask for, and whether each can run here. */
    variants?: Array<{ id: string; label: string; description: string; available: boolean; reason?: string }>;
    frameworks: Array<{ framework: string; kind: string; executable: boolean }>;
    /** Every testing framework this server has; the ones added by an adapter plug-in carry `plugin`. */
    adapters?: Array<{ id: string; label: string; kinds: string[]; executable: boolean; plugin?: { name: string; version: string } }>;
    /** Adapter plug-ins: whether they are on, what loaded, and what did not and why (names only, never server paths). */
    adapterPlugins?: {
        requested: boolean;
        enabled: boolean;
        configured: number;
        reason?: string;
        loaded: Array<{ name: string; version: string; description: string; adapters: Array<{ id: string; label: string }> }>;
        problems: Array<{ plugin: string; message: string }>;
    };
}

const KEY = "aitp.apiKey";
// Browser storage can be blocked (private windows, strict settings): the key then lives for this visit only, and the app still opens.
let keyInMemory = "";
export const getKey = () => {
    try {
        return localStorage.getItem(KEY) ?? keyInMemory;
    } catch {
        return keyInMemory;
    }
};
export const setKey = (k: string) => {
    keyInMemory = k;
    try {
        localStorage.setItem(KEY, k);
    } catch {
        /* kept in memory */
    }
};

/**
 * A signed-in browser proves each change comes from this page: it echoes the session's CSRF token (a cookie the page can read,
 * set at sign-in) in a header. Reads need nothing; without a session (access key, open platform) there is no cookie and no header.
 */
export function csrfHeader(method = "GET"): Record<string, string> {
    if (["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase())) return {};
    const m = /(?:^|;\s*)aitp_csrf=([^;]+)/.exec(typeof document === "undefined" ? "" : document.cookie);
    // Signed in with Crowd4Test there is no CSRF cookie; this header is the proof instead (a page elsewhere cannot add it).
    return m ? { "x-csrf-token": decodeURIComponent(m[1]!), "x-requested-with": "ai-studio" } : { "x-requested-with": "ai-studio" };
}

/** What a refusal says when the person signs in on crowd4test.com (see the server's auth/crowd4test.ts). */
export interface Crowd4TestLinks {
    crowd4test: "sign-in" | "renew" | "refused" | "unreachable";
    signInUrl: string;
    refreshUrl: string;
    portalUrl: string;
}
export const crowd4testOf = (details: unknown): Crowd4TestLinks | undefined =>
    details && typeof details === "object" && typeof (details as Crowd4TestLinks).crowd4test === "string" ? (details as Crowd4TestLinks) : undefined;

/**
 * When this tab was last sent to crowd4test.com to sign in (sessionStorage, so it lasts through the round trip). crowd4test.com sends
 * a signed-in person straight back; if their sign-in still does not arrive here, going again would bounce between the two sites
 * until the browser gives up with "too many redirects".
 */
const SIGN_IN_TRIPS = "aitp_c4t_sign_in_trips";
const TRIP_WINDOW_MS = 60_000;
const TRIPS_BEFORE_STOPPING = 2;

function recentSignInTrips(now = Date.now()): number[] {
    try {
        const list = JSON.parse(sessionStorage.getItem(SIGN_IN_TRIPS) ?? "[]") as unknown;
        return Array.isArray(list) ? list.filter((t): t is number => typeof t === "number" && now - t < TRIP_WINDOW_MS) : [];
    } catch {
        return [];
    }
}

/** This tab came back from crowd4test.com twice within a minute and is still not signed in here: sending it again would loop. */
export function crowd4testSignInStuck(): boolean {
    return recentSignInTrips().length >= TRIPS_BEFORE_STOPPING;
}

/** Signed in, or the person asked to try again: the next trip to crowd4test.com starts a fresh count. */
export function forgetCrowd4TestTrips(): void {
    try {
        sessionStorage.removeItem(SIGN_IN_TRIPS);
    } catch {
        // storage not available: nothing was counted
    }
}

/** crowd4test.com's hand-off, back to the page open now once the person has signed in there. False when that would loop. */
export function crowd4testSignIn(signInUrl: string): boolean {
    if (crowd4testSignInStuck()) return false;
    try {
        sessionStorage.setItem(SIGN_IN_TRIPS, JSON.stringify([...recentSignInTrips(), Date.now()]));
    } catch {
        // storage not available: the trip is not counted
    }
    location.assign(crowd4testSignInHref(signInUrl));
    return true;
}

/** The same AI Studio page, opened after signing in on crowd4test.com (its hand-off route takes `?to=` back to it). */
export function crowd4testSignInHref(signInUrl: string): string {
    const page = location.hash.replace(/^#/, "") || "/";
    return `${signInUrl}?to=${encodeURIComponent(page)}`;
}

const signInEndedListeners = new Set<(links?: Crowd4TestLinks) => void>();
/** Told when a request came back "signed out on Crowd4Test" even after renewing, or "sign in first" here. Returns the unsubscribe. */
export function onSignInEnded(listener: (links?: Crowd4TestLinks) => void): () => void {
    signInEndedListeners.add(listener);
    return () => void signInEndedListeners.delete(listener);
}
function noteSignInEnded(links?: Crowd4TestLinks): void {
    for (const l of signInEndedListeners) l(links);
}

/**
 * Set by the sign-in gate once it has found the session ended, cleared when the person is back. While it is set, a refused
 * request is not renewed (there is nothing to renew, and every poll would ask crowd4test.com again) and polling waits.
 */
let sessionEnded = false;
const sessionEndedListeners = new Set<(ended: boolean) => void>();
export const sessionHasEnded = (): boolean => sessionEnded;
export function setSessionEnded(ended: boolean): void {
    if (ended === sessionEnded) return;
    sessionEnded = ended;
    for (const l of sessionEndedListeners) l(ended);
}
/** Told when the session is found ended, and when the person is back. Returns the unsubscribe. */
export function onSessionEndedChange(listener: (ended: boolean) => void): () => void {
    sessionEndedListeners.add(listener);
    return () => void sessionEndedListeners.delete(listener);
}

let renewing: Promise<void> | null = null;
/**
 * Asks crowd4test.com to renew an expired session. Its answer cannot be read from here (another address), and does not need to
 * be: the renewed cookies arrive with it, and the request that was refused is simply sent again. Calls made together share one.
 */
export function renewCrowd4Test(refreshUrl: string): Promise<void> {
    renewing ??= fetch(refreshUrl, { mode: "no-cors", credentials: "include", cache: "no-store" })
        .then(() => undefined, () => undefined)
        .finally(() => setTimeout(() => (renewing = null), 2_000));
    return renewing;
}

export class ApiError extends Error {
    constructor(
        readonly status: number,
        message: string,
        readonly details?: unknown,
        /** The whole refusal (a 422 carries `diagnostics`, a 409 from the recorder names the session already running). */
        readonly body: Record<string, unknown> = {},
    ) {
        super(message);
    }
}

/** The server's sentence for a refused request, else `fallback` (the server was not reached, or something broke in the page). */
export const apiErrorText = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback);

/** A refused request: an expired Crowd4Test session is renewed and the request sent once more (`again`); signed out there, sign in there. */
async function refused<T>(res: Response, data: unknown, again: (() => Promise<T>) | undefined): Promise<T> {
    const body = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
    const c4t = crowd4testOf(body.details);
    if (c4t?.crowd4test === "renew" && again && !sessionEnded) {
        await renewCrowd4Test(c4t.refreshUrl);
        return again();
    }
    // Never a page change from here: this may be a background read (a poll, a stream's ticket) while the person is mid-form. The
    // sign-in gate checks once more and, only when the session really ended, says so over the page (features/auth/AuthGate.tsx).
    if (c4t && (c4t.crowd4test === "sign-in" || c4t.crowd4test === "renew")) noteSignInEnded(c4t);
    // This server's own session ended (idle, signed out everywhere): the gate checks and shows sign-in. A wrong password is not that.
    else if (res.status === 401 && !res.url.includes("/api/auth/")) noteSignInEnded();
    // A proxy's own page (a 502, 504 or 413 in HTML) has no error, and over HTTP/2 no status text either: never an empty message.
    throw new ApiError(res.status, (typeof body.error === "string" && body.error) || res.statusText || `The server could not answer (${res.status}). Try again in a moment.`, body.details, body);
}

/**
 * A refused raw request (an upload, a download of bytes) that is not sent through `api`: the same refusal handling, so a signed-out page
 * is told, and a proxy's HTML error (no JSON, no status text over HTTP/2) still gets a sentence. `fallback` is used when the server gave none.
 */
export async function failWith(res: Response, fallback?: string): Promise<never> {
    const body = await res.json().catch(() => ({}));
    const o = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    return refused(res, fallback && typeof o.error !== "string" ? { ...o, error: fallback } : o, undefined);
}

export async function api<T = any>(path: string, init?: { method?: string; body?: unknown }, renewed = false): Promise<T> {
    let res: Response;
    try {
        res = await fetch(`/api${path}`, {
            method: init?.method ?? "GET",
            // Only declare JSON when sending some: Fastify rejects an empty body labelled application/json.
            headers: { ...(init?.body !== undefined ? { "content-type": "application/json" } : {}), ...(getKey() ? { "x-api-key": getKey() } : {}), ...csrfHeader(init?.method) },
            body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
        });
    } catch {
        throw new ApiError(0, "Could not reach the platform server");
    }
    const text = await res.text();
    const data = text && (text.startsWith("{") || text.startsWith("[")) ? JSON.parse(text) : text;
    if (!res.ok) return refused(res, data, renewed ? undefined : () => api<T>(path, init, true));
    return data as T;
}

/** A download (a report, an export, a zip): sent like every request, then saved under the server's file name, else `fallbackName`. */
export async function downloadFrom(path: string, fallbackName: string, renewed = false): Promise<void> {
    let res: Response;
    try {
        res = await fetch(`/api${path}`, { headers: { ...(getKey() ? { "x-api-key": getKey() } : {}), ...csrfHeader("GET") } });
    } catch {
        throw new ApiError(0, "Could not reach the platform server");
    }
    if (!res.ok) return refused(res, await res.json().catch(() => ({})), renewed ? undefined : () => downloadFrom(path, fallbackName, true));
    const name = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(res.headers.get("content-disposition") ?? "")?.[1];
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement("a");
    a.href = url;
    a.download = name ? decodeURIComponent(name) : fallbackName;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Send an Android app file as the raw request body (it can be large, so it is not wrapped in JSON). The server reads the app's package from it:
 * `apkPackage` when it could, and `notice` when that replaced a different saved package.
 */
export async function uploadApk(projectId: string, file: File): Promise<{ apkPackage?: string; notice?: string }> {
    let res: Response;
    try {
        res = await fetch(`/api/projects/${projectId}/mobile-app/apk?filename=${encodeURIComponent(file.name)}`, {
            method: "POST",
            headers: { "content-type": "application/vnd.android.package-archive", ...(getKey() ? { "x-api-key": getKey() } : {}), ...csrfHeader("POST") },
            body: file,
        });
    } catch {
        throw new ApiError(0, "Could not reach the platform server");
    }
    // Too big for this server's own limit, or for the web server in front of it (which answers with a page, not a reason).
    if (res.status === 413) throw new ApiError(413, "This app file is too big for this server to accept.");
    if (!res.ok) return failWith(res);
    return (await res.json().catch(() => ({}))) as { apkPackage?: string; notice?: string };
}

/** The app a project tests, by platform (GET /api/projects/:id/app-details). */
export interface AppDetails {
    webUrl: string | null;
    android: { apk: string | null; appPackage: string | null; playStoreUrl: string | null };
    ios: { bundleId: string | null };
}

/** One page of the project list (GET /api/projects with limit and offset). */
export interface ProjectPage {
    projects: ProjectRow[];
    total: number;
    limit: number;
    offset: number;
}

/** URL for an artifact (screenshot, video...) that works in <img>/<video>/<a>, including when an API key is required. */
export const artifactUrl = (id: string) => `/api/artifacts/${id}${getKey() ? `?key=${encodeURIComponent(getKey())}` : ""}`;
