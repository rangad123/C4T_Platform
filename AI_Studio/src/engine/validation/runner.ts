/**
 * Executes rendered scripts with the real Playwright Test runner and parses its JSON report.
 * Nothing here is simulated: a script is "passed" only if Playwright says so.
 *
 * Scripts are written to an isolated directory *inside the repo tree* (config.scratchDir) so they
 * resolve `@playwright/test` from this project's node_modules.
 */
import { KNOWN_BUG_FAILURE, type KnownBugFailure } from "../generators/types.js";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { createdFileName } from "../cleanup/helper.js";
import { EVIDENCE_ATTACHMENT } from "../evidence/capture.js";
import { parseEvidence, secretsOfRun } from "../evidence/model.js";
import { scrubRunTraces, traceSecretsOfRun } from "../evidence/trace-scrub.js";
import { maskSnapshot } from "../evidence/observed-text.js";
import { PROOF_SHOT_STYLE } from "../evidence/proof-style.js";
import { parseCreatedLog, type CreatedLine } from "../cleanup/ledger.js";
import { parseMetrics } from "../performance/specs.js";
import { checkScript, describeErrors } from "../custom/guard.js";
import { helperPath } from "../custom/helpers.js";
import { prepareRunExtras } from "../auth/run-session.js";
import type { MailSource } from "../auth/mail.js";
import type { BrowserLaunch } from "../browsers/choice.js";
import { withTestProxy } from "../net/test-proxy.js";
import { GuardProxy, privateTargetsBlocked } from "../discovery/guard-proxy.js";
import { maskSecrets } from "../frameworks/plugin.js";
import { baselinesFor, machineName, machineType } from "../visual/baseline.js";
import { runLimitMs } from "./lanes.js";

export interface RunEnv {
    baseUrl: string;
    apiBaseUrl?: string;
    credentials?: { username: string; password: string; totpSecret?: string };
    /**
     * Named test accounts: TEST_<NAME>_USERNAME / _PASSWORD / _TOTP_SECRET for scripts that sign in as them. `storageState`: the account's
     * saved sign-in ("Signed in by hand", JSON text like `storageState` below), written to the run folder as TEST_<NAME>_STORAGE_STATE.
     */
    roles?: Array<{ name: string; username: string; password: string; totpSecret?: string; apiToken?: string; storageState?: string }>;
    apiToken?: string;
    apiAuthHeader?: string;
    /** Variables of a named environment, read by scripts as TEST_ENV_<NAME> ({{env.NAME}}). */
    vars?: Record<string, string>;
    /**
     * Who removes the records data-changing API tests create (see ../cleanup/helper.ts). Unset: the script removes them itself (a script run
     * on its own). "platform": the platform does after the run; "off": nobody does. Either way the script only writes down what it created.
     */
    cleanup?: "platform" | "off";
    headless: boolean;
    /**
     * The project's saved sign-in (a Playwright storage state as JSON text; see ../auth/run-session.ts). Scripts marked `session` start
     * signed in with it. Written to the run folder for the run only. A secret: never logged, never stored with a result.
     */
    storageState?: string;
    /** The run's database check service (../database/service.ts): loopback, for this run only. Unset: database check steps are skipped with a note. */
    dbCheck?: { url: string; token: string };
    /**
     * The Q4 gate this run holds for risky saved checks (validation/risky.ts): set only by a job that checked it (data changes on, and an
     * authorization for the app's own origin or a bench/fixture app). Unset: risky tests skip themselves.
     */
    riskyChecks?: "bench" | "fixture" | "authorization";
    /** The language and time zone the project's exploring browser used (saved with the project): every run shows dates and numbers the same way. */
    browserLocale?: BrowserLocale;
}

export interface BrowserLocale {
    locale: string;
    timezoneId: string;
}

/** A locale and time zone a browser accepts, or undefined (a value from a runner or the database is checked before a run uses it). */
export function browserLocaleOf(v: unknown): BrowserLocale | undefined {
    const o = v as Partial<BrowserLocale> | null | undefined;
    if (typeof o?.locale !== "string" || typeof o.timezoneId !== "string" || o.locale.length > 35 || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/.test(o.locale)) return undefined;
    // The runner protocol's rule too (WireRunEnv): an offset zone such as "+05:30" passes Intl but would fail every runner task.
    if (o.timezoneId.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(o.timezoneId)) return undefined;
    try {
        new Intl.DateTimeFormat(o.locale, { timeZone: o.timezoneId });
    } catch {
        return undefined;
    }
    return { locale: o.locale, timezoneId: o.timezoneId };
}

export interface ScriptInput {
    testId: string;
    filename: string;
    content: string;
    /** Approved baseline screenshots for this test's screenshot assertions (visual regression). */
    baselines?: Array<{ name: string; path: string }>;
    /** Which framework the script belongs to (a web and an API script share one Playwright process; project settings differ per framework). Not sent anywhere. */
    framework?: string;
    /** A hand-written script (taken over, written or imported). It runs only when the machine allowed it, and only after the guard passed it again. */
    custom?: boolean;
    /** Start this script signed in with RunEnv.storageState (the project's saved sign-in). Ignored when the run has none. */
    session?: boolean;
    /** The account it signs in as (./lanes.ts), set only for a runner that keeps lanes itself: scripts of one lane never run at the same time. */
    lane?: string;
}

export interface StepResult {
    index: number;
    title: string;
    status: "passed" | "failed";
    error?: string;
    /** How long the step took, from the test runner's own report (missing when it gave none). */
    durationMs?: number;
}

export interface ScriptRun {
    testId: string;
    status: "passed" | "failed" | "timedOut" | "skipped" | "error";
    durationMs: number;
    error?: string;
    /** 0-based index of the first failing recorded step, or -1 if unknown. */
    failedStepIndex: number;
    steps: StepResult[];
    artifacts: Array<{ kind: "screenshot" | "trace" | "video" | "visual-actual" | "visual-diff" | "vision-shot" | "evidence"; path: string }>;
    /** Screenshots the script took for its `looksRight` steps (step = 0-based step index) and what the check looks for. Judged by the platform, see ../vision/judge.ts. */
    vision?: Array<{ step: number; path: string; expected?: string }>;
    /** Plain notes to keep with a passing run (for example a low-confidence AI judgement). */
    notes?: string[];
    /** Set once the platform judged this run's screenshots. */
    visionJudged?: "ok" | "finding" | "unavailable";
    /** Baseline screenshots Playwright wrote during this run because none existed (first visual run). */
    newBaselines?: Array<{ name: string; path: string }>;
    /** API tests only: every HTTP response the script received, in order. */
    responses: Array<{ method: string; path: string; tpl?: string; status: number; /** Shape (types only) of a successful GET body, or null; see contracts/drift.ts. */ obs?: unknown }>;
    /** Page-speed runs: the measured values (also when within budget). */
    metrics?: Array<{ metric: string; value: number; unit: string; budget?: number }>;
    /** Cross-browser / responsive runs only: the Playwright project (variant id) this result belongs to. */
    variant?: string;
    /** A failed run: what the page showed at the failing check (Playwright's accessibility snapshot, masked with the run's secrets). Read by repair. */
    errorContext?: string;
    /** API tests with RunEnv.cleanup set: what the script wrote down about records it created (and DELETEs it made), in order. Paths and ids only. */
    created?: CreatedLine[];
    /**
     * The run was cancelled before this script finished, so there is no result for it: neither a pass nor a failure. Set by the
     * validation loop (never by the runner of a finished batch); such a run is never stored as an execution.
     */
    notRun?: true;
}

/**
 * One extra Playwright project (a browser + device profile) for cross-browser / responsive runs.
 * `device` is a name from Playwright's built-in device list; `viewport` overrides its screen size.
 */
export interface RunnerProject {
    name: string;
    device: string;
    viewport?: { width: number; height: number };
    /** Conditions on top of the device (dark mode, locale and time zone, forced colours, reduced motion, JavaScript off): Playwright `use` options. */
    use?: Record<string, string | boolean>;
}

const require = createRequire(import.meta.url);
// eslint-disable-next-line no-control-regex
export const ANSI = /\u001b\[[0-9;]*m/g;

/** Environment variables the Playwright child may inherit (compared upper-case; Windows names vary in case). */
export const CHILD_ENV_ALLOW = new Set([
    "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE", "PROGRAMFILES", "PROGRAMDATA",
    "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "TMPDIR", "XDG_CACHE_HOME",
    "LANG", "LC_ALL", "TZ", "PLAYWRIGHT_BROWSERS_PATH", "DISPLAY", "WAYLAND_DISPLAY",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
    // Company networks (engine/net, agent/net.ts): the same certificate trust as the runner, and --proxy-tests.
    "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA", "AITP_PROXY_TESTS",
    // The address check every generated script makes when a step runs (engine/spec/run-address.ts).
    "BLOCK_PRIVATE_TARGETS",
    // A runner's own address guard (src/agent/address-guard.ts, engine/net/test-proxy.ts); the platform never sets it.
    "AITP_ADDRESS_GUARD",
]);

function playwrightCli(): string {
    return require.resolve("@playwright/test/cli");
}

const CONFIG = `import { defineConfig } from "@playwright/test";
export default defineConfig({
    testDir: ".",
    testMatch: /.*\\.spec\\.ts$/,
    timeout: 60_000,
    expect: { timeout: 8_000 },
    retries: 0,
    fullyParallel: true,
    reporter: [["json", { outputFile: "report.json" }]],
    outputDir: "artifacts",
    // Approved baselines are placed here by the validator; missing ones are written here (see runScripts).
    snapshotPathTemplate: "{testDir}/__baselines__/{arg}{ext}",
    use: {
        headless: process.env.PW_HEADLESS !== "false",
        // Proof of every test: a picture the moment the test's own code ends (at the failing step when it fails, before any afterEach), with
        // secret fields covered while it is taken (../evidence/proof-style.ts).
        screenshot: { mode: "on", style: ${JSON.stringify(PROOF_SHOT_STYLE)} },
        // Kept for a failing run (and any retry), with the accessibility tree at each action next to the page itself.
        trace: { mode: "retain-on-failure-and-retries", snapshots: { dom: true, aria: true, screen: true } },
        // No recording (owner 2026-11-24, V9): a video shows every value on screen and cannot be masked. The screenshot and trace are the proof.
        video: "off",
        // Routes (the bearer token, deliberate faults) must see every request: a service worker would answer some itself.
        serviceWorkers: "block",
        actionTimeout: 10_000,
        navigationTimeout: 30_000,
        viewport: { width: 1280, height: 800 },
    },
});
`;

/**
 * The same config with one Playwright project per browser / screen-size variant. Without projects it is
 * exactly the base config, so the normal validation run is untouched.
 */
export function configFor(projects: RunnerProject[], testTimeoutMs?: number, browser?: BrowserLaunch, browserLocale?: BrowserLocale): string {
    // The project's own per-test limit (framework settings); unset, or equal to the usual 60 s, the config is exactly the base one.
    const limited = testTimeoutMs !== undefined && testTimeoutMs !== 60_000 ? CONFIG.replace("    timeout: 60_000,", () => `    timeout: ${Math.round(testTimeoutMs)},`) : CONFIG;
    // The exploring browser's language and time zone (owner 2026-12-18); a language variant's own `use` still wins over it.
    const timed = browserLocale ? limited.replace("    use: {\n", () => `    use: {\n        locale: ${JSON.stringify(browserLocale.locale)},\n        timezoneId: ${JSON.stringify(browserLocale.timezoneId)},\n`) : limited;
    // A runner that uses the computer's Chrome or Edge (../browsers/choice.ts): Chromium tests run in it. Firefox and WebKit variants keep their own engine.
    const launch = browser?.channel || browser?.executablePath ? `${browser.channel ? `channel: ${JSON.stringify(browser.channel)}, ` : ""}${browser.executablePath ? `launchOptions: { executablePath: ${JSON.stringify(browser.executablePath)} }, ` : ""}`.replace(/, $/, "") : "";
    const base = launch && projects.length === 0 ? timed.replace("    use: {\n", () => `    use: {\n        ${launch},\n`) : timed;
    if (projects.length === 0) return base;
    const list = projects
        .map((p) => `        { name: ${JSON.stringify(p.name)}, use: { ...devices[${JSON.stringify(p.device)}]${p.viewport ? `, viewport: ${JSON.stringify(p.viewport)}` : ""}${p.use ? `, ...${JSON.stringify(p.use)}` : ""}${launch ? `, ...(devices[${JSON.stringify(p.device)}]?.defaultBrowserType === "firefox" || devices[${JSON.stringify(p.device)}]?.defaultBrowserType === "webkit" ? {} : { ${launch} })` : ""} } },`)
        .join("\n");
    return base.replace("import { defineConfig }", () => "import { defineConfig, devices }").replace("    use: {", () => `    projects: [\n${list}\n    ],\n    use: {`);
}

const TRACE_LINE = `        trace: { mode: "retain-on-failure-and-retries", snapshots: { dom: true, aria: true, screen: true } },\n`;
/** The run config before the proxy and the overall limit. `video` is kept for callers; no run records one (see CONFIG). `trace: false`: no trace is recorded. */
export const runConfigOf = (projects: RunnerProject[], opts: { testTimeoutMs?: number; browser?: BrowserLaunch; video?: false; trace?: false }, browserLocale?: BrowserLocale): string => {
    const config = configFor(projects, opts.testTimeoutMs, opts.browser, browserLocale);
    return opts.trace === false ? config.replace(TRACE_LINE, () => `        trace: "off",\n`) : config;
};

/** One test finished (Playwright's list reporter, read from the runner's output). Only produced when a caller asks for progress. */
export interface RunProgress {
    done: number;
    total: number;
    status: "passed" | "failed" | "skipped";
    /** The test's title as the script named it (no file name, no browser tag). */
    title: string;
}

const BASE_REPORTER = 'reporter: [["json", { outputFile: "report.json" }]],';

/** The config with Playwright's own time limit for the whole run, a little under `killAfterMs` (the runner's kill timer). Exported for the unit tests. */
export function withGlobalTimeout(config: string, killAfterMs: number): string {
    const ms = Math.max(1_000, Math.round(killAfterMs - Math.min(30_000, killAfterMs / 10)));
    return config.replace("    retries: 0,\n", () => `    retries: 0,\n    globalTimeout: ${ms},\n`);
}

/** The same config plus extra reporters (each a Playwright reporter entry written as source text). With none it is the base config itself. */
function withReporters(config: string, extra: string[]): string {
    return extra.length ? config.replace(BASE_REPORTER, () => `reporter: [["json", { outputFile: "report.json" }], ${extra.join(", ")}],`) : config;
}

/** Name of the file the partial-results reporter writes next to the config (one JSON line per finished test). */
const PARTIAL_FILE = "partial-results.ndjson";

/**
 * A tiny reporter that writes every test's result the moment it ends. Playwright's own JSON report is written only when the whole
 * run ends, so a run that is cancelled (and killed) half way would lose the results of the tests that had already finished.
 * Plain JavaScript, no dependencies; it only appends to a file and never throws into the run.
 */
const PARTIAL_REPORTER = `import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const file = path.join(path.dirname(fileURLToPath(import.meta.url)), ${JSON.stringify(PARTIAL_FILE)});
const steps = (list, depth) => (depth > 6 ? [] : (list || []).filter((s) => s.category === "test.step").map((s) => ({ title: s.title, ...(s.error ? { error: { message: s.error.message } } : {}), steps: steps(s.steps, depth + 1) })));
export default class PartialReporter {
    onTestEnd(test, result) {
        try {
            const project = test.parent && test.parent.project ? test.parent.project() : undefined;
            const record = {
                file: test.location.file,
                title: test.title,
                project: project ? project.name : "",
                result: {
                    status: result.status,
                    duration: result.duration,
                    error: result.error ? { message: result.error.message } : undefined,
                    steps: steps(result.steps, 0),
                    attachments: result.attachments.map((a) => ({ name: a.name, contentType: a.contentType, path: a.path, body: a.body ? a.body.toString("base64") : undefined })),
                },
            };
            fs.appendFileSync(file, JSON.stringify(record) + "\\n");
        } catch {
            /* a result that cannot be written down is simply not kept */
        }
    }
    printsToStdio() {
        return false;
    }
}
`;

/**
 * A runner agent's live view of a run: each test and each top-level step as it starts and ends, and each failure screenshot once Playwright
 * has written it. Only produced when a caller asks (`onLive`); the run and its result are the same either way.
 */
export type LiveRunEvent =
    | { type: "test_started"; testId: string; variant?: string; title: string }
    | { type: "test_finished"; testId: string; variant?: string; title: string; status: ScriptRun["status"]; durationMs: number; error?: string; stack?: string }
    | { type: "step_started"; testId: string; variant?: string; index: number; title: string }
    | { type: "step_finished"; testId: string; variant?: string; index: number; title: string; status: "passed" | "failed"; durationMs: number; error?: string }
    | { type: "screenshot"; testId: string; variant?: string; path: string };

/** The prefix of a live reporter line on Playwright's output (a control character no test title or list-reporter line starts with). */
const LIVE_MARK = "\u001eAITP-LIVE ";
const LIVE_REPORTER_FILE = "live-reporter.mjs";

/**
 * The live reporter (plain JavaScript, no dependencies): one line per test or top-level step start and end, written to Playwright's own
 * output where the caller reads it. It works for every script as it is: generated scripts wrap each step in `test.step("N. ...")`, and a
 * hand-written script's own steps are reported too. It never throws into the run and prints nothing a person reads.
 */
const LIVE_REPORTER = `import path from "node:path";
const MARK = ${JSON.stringify(LIVE_MARK)};
const out = (o) => { try { process.stdout.write(MARK + JSON.stringify(o) + "\\n"); } catch { /* a line that cannot be written is simply not live */ } };
const where = (test) => { const p = test.parent && test.parent.project ? test.parent.project() : undefined; return { file: path.basename(test.location.file), project: p ? p.name : "", title: test.title }; };
const top = (step) => step && step.category === "test.step" && !step.parent;
const msg = (e) => (e && typeof e.message === "string" ? e.message.slice(0, 2000) : undefined);
export default class LiveReporter {
    onTestBegin(test) { out({ t: "test_started", ...where(test) }); }
    onStepBegin(test, _result, step) { if (top(step)) out({ t: "step_started", ...where(test), step: step.title }); }
    onStepEnd(test, _result, step) { if (top(step)) out({ t: "step_finished", ...where(test), step: step.title, ok: !step.error, durationMs: step.duration, error: msg(step.error) }); }
    onTestEnd(test, result) {
        out({ t: "test_finished", ...where(test), status: result.status, durationMs: result.duration, error: msg(result.error), stack: result.error && typeof result.error.stack === "string" ? result.error.stack.slice(0, 4000) : undefined });
        for (const a of result.attachments || []) if (a.name === "screenshot" && a.path && /^image\\//.test(a.contentType || "")) out({ t: "screenshot", ...where(test), path: a.path });
    }
    printsToStdio() { return false; }
}
`;

/**
 * Reads the live reporter's lines from chunks of Playwright's output and turns them into LiveRunEvents with the script's test id (the
 * file name is the script's own) and step index ("3. ..." is step index 2; an unnumbered step counts on from the last one). Exported for
 * the unit tests.
 */
export class LiveParser {
    private buf = "";
    private readonly steps = new Map<string, number>();
    constructor(
        private readonly scripts: ReadonlyArray<{ testId: string; filename: string }>,
        private readonly variants: boolean,
        private readonly emit: (e: LiveRunEvent) => void,
    ) {}

    push(chunk: string): void {
        this.buf += chunk;
        let at: number;
        while ((at = this.buf.indexOf("\n")) >= 0) {
            this.line(this.buf.slice(0, at).replace(/\r$/, ""));
            this.buf = this.buf.slice(at + 1);
        }
        if (this.buf.length > 64_000) this.buf = "";
    }

    private line(text: string): void {
        const i = text.indexOf(LIVE_MARK);
        if (i < 0) return;
        let o: Record<string, unknown>;
        try {
            o = JSON.parse(text.slice(i + LIVE_MARK.length)) as Record<string, unknown>;
        } catch {
            return;
        }
        const script = this.scripts.find((s) => s.filename === o.file);
        if (!script) return;
        const str = (v: unknown, n: number): string | undefined => (typeof v === "string" && v ? v.replace(ANSI, "").slice(0, n) : undefined);
        const base = { testId: script.testId, ...(this.variants && typeof o.project === "string" && o.project ? { variant: o.project } : {}) };
        const title = str(o.title, 300) ?? script.testId;
        const key = `${script.testId}|${String(o.project ?? "")}|${title}`;
        const ms = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
        const indexOf = (stepTitle: string, starting: boolean): number => {
            const m = /^(\d+)\.\s/.exec(stepTitle);
            const last = this.steps.get(key) ?? -1;
            const index = m ? Number(m[1]) - 1 : starting ? last + 1 : Math.max(0, last);
            if (starting) this.steps.set(key, index);
            return index;
        };
        switch (o.t) {
            case "test_started":
                this.steps.delete(key);
                return this.emit({ type: "test_started", ...base, title });
            case "step_started": {
                const step = str(o.step, 300) ?? "";
                return this.emit({ type: "step_started", ...base, index: indexOf(step, true), title: step });
            }
            case "step_finished": {
                const step = str(o.step, 300) ?? "";
                const error = str(o.error, 800);
                return this.emit({ type: "step_finished", ...base, index: indexOf(step, false), title: step, status: o.ok === true ? "passed" : "failed", durationMs: ms(o.durationMs), ...(error ? { error } : {}) });
            }
            case "test_finished": {
                const status: ScriptRun["status"] = o.status === "passed" ? "passed" : o.status === "timedOut" ? "timedOut" : o.status === "skipped" ? "skipped" : o.status === "failed" ? "failed" : "error";
                const error = str(o.error, 2000);
                const stack = str(o.stack, 4000);
                return this.emit({ type: "test_finished", ...base, title, status, durationMs: ms(o.durationMs), ...(error ? { error } : {}), ...(stack ? { stack } : {}) });
            }
            case "screenshot":
                if (typeof o.path === "string" && o.path) this.emit({ type: "screenshot", ...base, path: o.path });
                return;
        }
    }
}

/** The risky-check gate for a run's scripts: on, its kind, and the folder that counts the run's identity writes (at most 8). */
export function riskyEnv(env: Pick<RunEnv, "riskyChecks">, runDir: string): Record<string, string> {
    return env.riskyChecks ? { TEST_RISKY_CHECKS: "1", TEST_RISKY_GATE: env.riskyChecks, TEST_RISKY_DIR: path.join(runDir, "risky") } : {};
}

/**
 * When a run was cancelled and killed, Playwright never wrote its report. The tests that had finished are in the partial file;
 * put them into a report of the same shape, so the one parser reads them. Tests that had not finished are simply absent. Returns
 * whether anything was written.
 */
export async function reportFromPartialResults(runDir: string): Promise<boolean> {
    const text = await fs.readFile(path.join(runDir, PARTIAL_FILE), "utf8").catch(() => "");
    const byFile = new Map<string, Array<{ title: string; file: string; tests: unknown[] }>>();
    let any = false;
    for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
            const r = JSON.parse(line) as { file: string; title: string; project: string; result: { status: string } };
            const list = byFile.get(r.file) ?? byFile.set(r.file, []).get(r.file)!;
            list.push({ title: r.title, file: r.file, tests: [{ projectName: r.project, status: r.result.status === "passed" ? "expected" : "unexpected", results: [r.result] }] });
            any = true;
        } catch {
            /* a half-written last line: that test was still finishing */
        }
    }
    if (!any) return false;
    const report = { suites: [...byFile].map(([file, specs]) => ({ file, specs })), errors: [] };
    await fs.writeFile(path.join(runDir, "report.json"), JSON.stringify(report));
    return true;
}

/**
 * After a cancelled job: a run that produced nothing at all (no steps, only an error) is not a result. Runs that finished before
 * the cancel keep what they found. Applied to every adapter, because each one stops differently.
 */
export function markUnfinishedAsNotRun(runs: ScriptRun[], signal: AbortSignal | undefined): void {
    if (!signal?.aborted) return;
    for (const r of runs) if (r.status === "error" && r.steps.length === 0 && r.artifacts.length === 0) r.notRun = true;
}

/**
 * Reads Playwright's list-reporter lines ("Running 12 tests using 2 workers", "  ok 3 file:1:1 › title (1.2s)") from chunks of output.
 * Anything else (failure details, summaries) is ignored. Exported for the unit tests.
 */
export class ProgressParser {
    private buf = "";
    private total = 0;
    private done = 0;
    constructor(private readonly emit: (p: RunProgress) => void) {}

    push(chunk: string): void {
        this.buf += chunk;
        let at: number;
        while ((at = this.buf.indexOf("\n")) >= 0) {
            this.line(this.buf.slice(0, at).replace(/\r$/, ""));
            this.buf = this.buf.slice(at + 1);
        }
        if (this.buf.length > 4000) this.buf = ""; // a runaway line is not progress
    }

    private line(text: string): void {
        const run = /^Running (\d+) tests?\b/.exec(text);
        if (run) {
            this.total = Number(run[1]);
            return;
        }
        // Playwright writes "ok"/"x" where the terminal has no Unicode and "✓"/"✘" where it has (Linux and macOS, also when piped).
        const m = /^\s*(ok|x|-|\u2713|\u2718)\s+(\d+)\s+(.+?)(?:\s+\(\d+(?:\.\d+)?(?:ms|s|m)\))?$/.exec(text);
        if (!m || this.total === 0) return;
        const title = m[3]!.split(" › ").pop()!.trim().slice(0, 160);
        this.done = Math.min(this.total, this.done + 1);
        this.emit({ done: this.done, total: this.total, status: m[1] === "ok" || m[1] === "\u2713" ? "passed" : m[1] === "x" || m[1] === "\u2718" ? "failed" : "skipped", title });
    }
}

/** Why each hand-written script in the batch may not be started here (index -> plain sentence). Empty = all may run. Exported for the unit tests. */
export function customRefusals(scripts: ScriptInput[], helpers: ReadonlyArray<{ name: string; content: string }>, allow: boolean): Map<number, string> {
    const out = new Map<number, string>();
    if (!allow) {
        scripts.forEach((s, i) => s.custom && out.set(i, "Code tests are not allowed to run on this machine. Start the runner agent with --allow-custom-scripts, or set ALLOW_CUSTOM_SCRIPTS=true on the server."));
        return out;
    }
    const badHelper = helpers.map((h) => ({ h, r: checkScript(h.content, { kind: "helper" }) })).find((x) => !x.r.ok);
    scripts.forEach((s, i) => {
        if (!s.custom) return;
        const r = checkScript(s.content, { kind: "test" });
        if (!r.ok) out.set(i, `The script was not run because it did not pass the safety check: ${describeErrors(r.diagnostics)}`);
        else if (badHelper) out.set(i, `The script was not run because the helper “${badHelper.h.name}” did not pass the safety check: ${describeErrors(badHelper.r.diagnostics)}`);
    });
    return out;
}

/** Where a verification attempt registers its new account (ExecutionOptions.freshAccount). */
export interface FreshAccount {
    signupPath: string;
    loginPath?: string;
}

/** The first note of each run of a verification attempt (H1): "Attempt 2 of 3 (clean state): as a newly registered account". */
export const attemptNote = (i: number, n: number, account?: { clean: boolean; note: string }): string =>
    account ? `Attempt ${i} of ${n} (${account.clean ? "clean state" : "shared account"}): ${account.note}` : `Attempt ${i} of ${n}: in a fresh browser`;
const ATTEMPT_NOTE = /^Attempt (\d+) of (\d+)(?: \((clean state|shared account)\))?: ([^]*)$/;
/** attemptNote read back: which attempt, and (with a fresh-account attempt) whether it ran on clean state and why. */
export function parseAttemptNote(note: string | undefined): { attempt: number; of: number; clean?: boolean; note: string } | undefined {
    const m = ATTEMPT_NOTE.exec(note ?? "");
    return m ? { attempt: Number(m[1]), of: Number(m[2]), ...(m[3] ? { clean: m[3] === "clean state" } : {}), note: m[4]! } : undefined;
}

/**
 * Verification attempts (Phase 5 hook H1): the batch runs `attempts` times (1 to 5), each a run of its own (a fresh browser), and, with
 * `freshAccount`, each signed in as an account registered just before it through the application's sign-up page (explore/clean-account.ts;
 * when none can be made the attempt runs on the shared account and its note says why). Results come attempt by attempt, in input order
 * within each, every run's first note being attemptNote. No AI calls.
 */
async function runAttempts(scratchDir: string, scripts: ScriptInput[], env: RunEnv, opts: NonNullable<Parameters<typeof runScripts>[3]>): Promise<ScriptRun[]> {
    const { attempts, freshAccount, ...once } = opts;
    const n = Math.min(5, Math.max(1, Math.floor(attempts ?? 1)));
    const out: ScriptRun[] = [];
    for (let i = 1; i <= n; i++) {
        if (opts.signal?.aborted) throw new Error("Job cancelled");
        const account = freshAccount ? await freshAccountFor(env.baseUrl, freshAccount, opts.browser) : undefined;
        const runs = await runScripts(scratchDir, scripts, account?.credentials ? freshAccountEnv(env, account.credentials) : env, once);
        out.push(...runs.map((r) => ({ ...r, notes: [attemptNote(i, n, account), ...(r.notes ?? [])] })));
    }
    return out;
}

/** The run as a newly registered account: the project's own and every named account with the same sign-in (it is the same account). */
export function freshAccountEnv(env: RunEnv, fresh: { username: string; password: string }): RunEnv {
    const own = env.credentials?.username;
    return { ...env, credentials: fresh, ...(env.roles ? { roles: env.roles.map((r) => (own && r.username === own ? { name: r.name, ...fresh } : r)) } : {}) };
}

/** One newly registered account in a browser of its own (closed again), or the shared account with the reason. */
async function freshAccountFor(baseUrl: string, fresh: FreshAccount, browser: BrowserLaunch | undefined) {
    const [{ registerFreshAccount, replayAccountPreparer }, { chromium }] = await Promise.all([import("../explore/clean-account.js"), import("playwright")]);
    return replayAccountPreparer({ register: true, signupPath: fresh.signupPath }, async () => {
        const b = await chromium.launch({ headless: true, ...(browser?.channel ? { channel: browser.channel } : {}), ...(browser?.executablePath ? { executablePath: browser.executablePath } : {}) });
        try {
            return await registerFreshAccount(b, baseUrl, fresh.signupPath, fresh.loginPath ? { loginPath: fresh.loginPath } : {});
        } finally {
            await b.close().catch(() => undefined);
        }
    })();
}

/** What a run may be told: the options of `runScripts`. */
export type RunScriptsOptions = { workers: number; timeoutMs?: number; signal?: AbortSignal; /** Run every script once per project (cross-browser / responsive). */ projects?: RunnerProject[]; /** Per-test time limit in ms (project setting); unset = 60 s. */ testTimeoutMs?: number; /** Called as each test finishes. Leaves the run itself untouched. */ onProgress?: (p: RunProgress) => void; /** Called as each test and top-level step starts and ends, and when a failure screenshot is written (a runner agent's live view). Leaves the run itself untouched. */ onLive?: (e: LiveRunEvent) => void; /** This machine agreed to run code tests. Without it they are refused here, whoever asked. */ allowCustom?: boolean; /** Shared helper modules for code tests, written to ./helpers/<name>.ts in the run folder. */ helpers?: Array<{ name: string; content: string }>; /** Where email steps read their email (the project's test mailbox). Unset: email steps fail with a plain message. */ mail?: MailSource; /** A runner's installed Chrome or Edge for Chromium tests (in the config only). Unset: Playwright's own Chromium. */ browser?: BrowserLaunch; /** false: no recording (verification attempts, ExecutionOptions.video). */ video?: false; /** false: no trace, even on failure (deliberate-fault runs, ExecutionOptions.trace). */ trace?: false; /** Verification (H1): run the whole batch this many times, each in a fresh browser. */ attempts?: number; /** With `attempts`: each attempt signs in as an account newly registered through this sign-up page. */ freshAccount?: FreshAccount };

/**
 * Runs the scripts with Playwright. With private targets blocked on this machine and no guard of a runner around the run
 * (AITP_ADDRESS_GUARD), the run's browser and API calls go through the address guard the platform's own browsers use
 * (discovery/guard-proxy.ts): the step check in a script sees only the address a step names, not a redirect hop or a page's own request.
 */
export async function runScripts(scratchDir: string, scripts: ScriptInput[], env: RunEnv, opts: RunScriptsOptions = { workers: 2 }): Promise<ScriptRun[]> {
    if (scripts.length === 0 || !privateTargetsBlocked() || process.env.AITP_ADDRESS_GUARD !== undefined) return runScriptsWith(scratchDir, scripts, env, opts, process.env);
    const guard = await GuardProxy.start();
    try {
        return await runScriptsWith(scratchDir, scripts, env, opts, { ...process.env, AITP_ADDRESS_GUARD: guard.address });
    } finally {
        await guard.close().catch(() => undefined);
    }
}

async function runScriptsWith(scratchDir: string, scripts: ScriptInput[], env: RunEnv, opts: RunScriptsOptions, proxyEnv: NodeJS.ProcessEnv): Promise<ScriptRun[]> {
    if (scripts.length === 0) return [];
    if (opts.signal?.aborted) throw new Error("Job cancelled");
    if (opts.attempts !== undefined) return runAttempts(scratchDir, scripts, env, opts);
    // Code tests are arbitrary code. Whatever called this, they are not started unless the caller said this machine allows it, and
    // each one (and every helper) passes the guard again right before it is written. The others in the batch run as usual.
    if (scripts.some((s) => s.custom)) {
        const refusal = customRefusals(scripts, opts.helpers ?? [], opts.allowCustom === true);
        if (refusal.size > 0) {
            const rest = scripts.filter((_, i) => !refusal.has(i));
            const ran = rest.length ? await runScriptsWith(scratchDir, rest, env, opts, proxyEnv) : [];
            let k = 0;
            return scripts.map((s, i) => (refusal.has(i) ? { testId: s.testId, status: "error" as const, durationMs: 0, error: refusal.get(i)!, failedStepIndex: -1, steps: [], artifacts: [], responses: [] } : ran[k++]!));
        }
    }
    const projects = opts.projects ?? [];
    const runDir = path.join(scratchDir, `run-${Date.now()}-${randomUUID().slice(0, 8)}`);
    await fs.mkdir(runDir, { recursive: true });
    // A run that can be cancelled also keeps each finished test's result as it ends (a cancelled run is killed before Playwright writes its report).
    // --proxy-tests on a runner (AITP_PROXY_TESTS=1): the browser gets the proxy; otherwise the config is unchanged (engine/net/test-proxy.ts).
    const limit = opts.timeoutMs ?? runLimitMs(scripts, Math.max(1, projects.length), opts.testTimeoutMs);
    // Just under the kill timer below: Playwright stops the run itself first and still writes report.json for every test.
    const config = withGlobalTimeout(withTestProxy(runConfigOf(projects, opts, browserLocaleOf(env.browserLocale)), proxyEnv), limit);
    await fs.writeFile(path.join(runDir, "playwright.config.ts"), withReporters(config, [...(opts.onProgress ? ['["list"]'] : []), ...(opts.signal ? ['["./partial-reporter.mjs"]'] : []), ...(opts.onLive ? [`["./${LIVE_REPORTER_FILE}"]`] : [])]));
    if (opts.signal) await fs.writeFile(path.join(runDir, "partial-reporter.mjs"), PARTIAL_REPORTER);
    if (opts.onLive) await fs.writeFile(path.join(runDir, LIVE_REPORTER_FILE), LIVE_REPORTER);
    // Saved sign-in and email steps (see ../auth/run-session.ts): nothing changes for a run that uses neither.
    const extras = await prepareRunExtras(runDir, scripts, env.storageState, opts.mail, env);
    for (const s of scripts) await fs.writeFile(path.join(runDir, s.filename), extras.content(s));
    if (scripts.some((s) => s.custom) && opts.helpers?.length) {
        await fs.mkdir(path.join(runDir, "helpers"), { recursive: true });
        for (const h of opts.helpers) await fs.writeFile(helperPath(runDir, h.name), h.content);
    }
    const baselineDir = path.join(runDir, "__baselines__");
    const provided = new Set<string>();
    const machine = machineType(opts.browser);
    for (const s of scripts) {
        for (const b of baselinesFor(s.baselines ?? [], machine)) {
            await fs.mkdir(baselineDir, { recursive: true });
            await fs.copyFile(b.path, path.join(baselineDir, b.name));
            provided.add(b.name);
        }
    }

    // Generated scripts derive from untrusted input (page content, OpenAPI documents, LLM output), so
    // the child gets only what Playwright needs to run — never the platform's own secrets
    // (LLM keys, SECRET_KEY, API_KEY) that live in process.env.
    const passthrough = Object.fromEntries(
        Object.entries(process.env).filter(([k]) => CHILD_ENV_ALLOW.has(k.toUpperCase())),
    );
    const childEnv: NodeJS.ProcessEnv = {
        ...passthrough,
        BASE_URL: env.baseUrl,
        API_BASE_URL: env.apiBaseUrl ?? env.baseUrl,
        PW_HEADLESS: String(env.headless),
        FORCE_COLOR: "0",
        TEST_USERNAME: env.credentials?.username ?? "",
        TEST_PASSWORD: env.credentials?.password ?? "",
        TEST_TOTP_SECRET: env.credentials?.totpSecret ?? "",
        ...Object.fromEntries(
            (env.roles ?? []).flatMap((r) => {
                const k = `TEST_${r.name.toUpperCase().replace(/-/g, "_")}`;
                return [[`${k}_USERNAME`, r.username], [`${k}_PASSWORD`, r.password], [`${k}_TOTP_SECRET`, r.totpSecret ?? ""], [`${k}_API_TOKEN`, r.apiToken ?? ""]] as Array<[string, string]>;
            }),
        ),
        // AITP_EVIDENCE=always keeps the full network/console evidence for passing tests too (they keep only a footprint otherwise); =failures keeps nothing for them.
        ...(process.env.AITP_EVIDENCE === "always" || process.env.AITP_EVIDENCE === "failures" ? { AITP_EVIDENCE: process.env.AITP_EVIDENCE } : {}),
        // A runner caps the heap of the test runner and its workers (agent/resources.ts): a number only, never other Node options.
        ...(/^[1-9]\d{2,5}$/.test(process.env.AITP_TEST_HEAP_MB ?? "") ? { NODE_OPTIONS: `--max-old-space-size=${process.env.AITP_TEST_HEAP_MB}` } : {}),
        API_TOKEN: env.apiToken ?? "",
        API_AUTH_HEADER: env.apiAuthHeader ?? "",
        ...(env.dbCheck ? { DB_CHECK_URL: env.dbCheck.url, DB_CHECK_TOKEN: env.dbCheck.token } : {}),
        ...riskyEnv(env, runDir),
        ...(env.cleanup ? { AITP_CLEANUP: env.cleanup, AITP_CREATED_DIR: path.join(runDir, "created") } : {}),
        // {{env.NAME}} in a spec: the variables of the environment this run targets (TEST_ENV_<NAME>).
        ...Object.fromEntries(Object.entries(env.vars ?? {}).map(([k, val]) => [`TEST_ENV_${k.toUpperCase()}`, val])),
        ...extras.env,
    };

    const { stderr, timedOut } = await new Promise<{ stderr: string; timedOut: boolean }>((resolve) => {
        const child = spawn(process.execPath, [playwrightCli(), "test", "--config", "playwright.config.ts", `--workers=${opts.workers}`, "--update-snapshots=missing"], {
            cwd: runDir,
            env: childEnv,
            stdio: ["ignore", "pipe", "pipe"],
        });
        let err = "";
        child.stderr.on("data", (d) => (err += d));
        const progress = opts.onProgress ? new ProgressParser(opts.onProgress) : undefined;
        const onLive = opts.onLive;
        const live = onLive
            ? new LiveParser(scripts, projects.length > 0, (e) => {
                  try {
                      onLive(e);
                  } catch {
                      /* a live view that fails must not change the run */
                  }
              })
            : undefined;
        child.stdout.on("data", (d) => {
            progress?.push(String(d));
            live?.push(String(d));
        });
        let killed = false;
        const timer = setTimeout(() => {
            killed = true;
            child.kill("SIGKILL");
        }, limit);
        const onAbort = () => child.kill("SIGKILL");
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        child.on("close", () => {
            clearTimeout(timer);
            opts.signal?.removeEventListener("abort", onAbort);
            resolve({ stderr: err, timedOut: killed });
        });
        child.on("error", (e) => {
            clearTimeout(timer);
            resolve({ stderr: String(e), timedOut: false });
        });
    });
    await extras.end();

    // Cancelled while running: the tests that had finished still count; the others have no result.
    if (opts.signal?.aborted && !timedOut) await reportFromPartialResults(runDir).catch(() => false);
    const evidenceTexts = new Map<string, string>();
    const runs = await parseReport(runDir, scripts, stderr, timedOut, "Playwright", projects.map((p) => p.name), evidenceTexts);
    await storeEvidence(runDir, runs, evidenceTexts, [...secretsOfRun(env), ...extras.secrets], new Set(scripts.filter((s) => extras.signedIn(s)).map((s) => s.testId)));
    // The page snapshot at the failure is read by repair (an AI prompt): field values and the shared redaction's kinds go as well.
    for (const run of runs) if (run.errorContext) run.errorContext = maskSnapshot(maskSecrets(run.errorContext, [...traceSecretsOfRun(env), ...extras.secrets]));
    // Failure traces keep what the test typed and what the browser sent: masked with the run's secrets, or not kept (../evidence/trace-scrub.ts).
    await scrubRunTraces(runs, [...traceSecretsOfRun(env), ...extras.secrets]);
    // Records data-changing API tests created: written as they happened, so a run that was killed still reports them.
    if (env.cleanup && projects.length === 0) {
        for (const run of runs) {
            const text = await fs.readFile(path.join(runDir, "created", createdFileName(run.testId)), "utf8").catch(() => "");
            const lines = text ? parseCreatedLog(text) : [];
            if (lines.length) run.created = lines;
        }
    }
    // Baselines that did not exist before the run were just written by Playwright (first visual run on this machine type), stored as this
    // machine's. A new screenshot is named for this machine too, so accepting it (POST /api/tests/:id/baseline) replaces this machine's baseline.
    const written = (await fs.readdir(baselineDir).catch(() => [] as string[])).filter((f) => !provided.has(f));
    for (const run of runs) {
        run.newBaselines = written.filter((f) => f.startsWith(`${run.testId}-`)).map((name) => ({ name: machineName(name, machine), path: path.join(baselineDir, name) }));
        for (const a of run.artifacts) {
            if (a.kind !== "visual-actual") continue;
            const named = path.join(path.dirname(a.path), machineName(path.basename(a.path), machine));
            if (await fs.rename(a.path, named).then(() => true, () => false)) a.path = named;
        }
    }
    return runs;
}

/**
 * Failure evidence (see ../evidence): the script attached the page's network calls and console lines because the test failed.
 * Here, and only here, it becomes a file: parsed against the strict schema, masked again with the credentials of this run,
 * capped. The raw attachment is never written anywhere. Evidence that does not pass is dropped, the run is unaffected.
 */
async function storeEvidence(runDir: string, runs: ScriptRun[], texts: Map<string, string>, secrets: string[], signedIn: ReadonlySet<string>): Promise<void> {
    for (const run of runs) {
        const text = texts.get(`${run.testId}|${run.variant ?? ""}`);
        if (!text) continue;
        const evidence = parseEvidence(text, secrets);
        if (!evidence) continue;
        // The test started from the saved sign-in: a sign-in page at its failure means the sign-in ran out (../auth/captcha-run.ts).
        if (signedIn.has(run.testId)) evidence.savedSignIn = true;
        withStepTimes(evidence, run.steps);
        const file = path.join(runDir, "artifacts", `${run.testId}${run.variant ? `-${run.variant}` : ""}-evidence.json`);
        try {
            await fs.mkdir(path.dirname(file), { recursive: true });
            await fs.writeFile(file, JSON.stringify(evidence));
            run.artifacts.push({ kind: "evidence", path: file });
        } catch {
            /* evidence is a bonus: a write problem must not change a result */
        }
    }
}

/** Each evidence step gets how long it took (ms), from the run's step results: step n is the result with index n - 1. */
export function withStepTimes(evidence: { steps: Array<{ n: number; t: number; ms?: number }> }, steps: readonly StepResult[]): void {
    const took = new Map(steps.filter((x) => x.durationMs !== undefined).map((x) => [x.index + 1, x.durationMs!]));
    for (const st of evidence.steps) {
        const ms = took.get(st.n);
        if (ms !== undefined) st.ms = ms;
    }
}

interface PwStep {
    title: string;
    duration?: number;
    error?: { message?: string };
    steps?: PwStep[];
}
interface PwResult {
    status: string;
    duration: number;
    error?: { message?: string };
    steps?: PwStep[];
    attachments?: Array<{ name: string; path?: string; body?: string; contentType: string }>;
}

interface Hit {
    file: string;
    project: string;
    result: PwResult | undefined;
    status: string;
    /** The test's title, which carries the row of a data-driven script ("... [row 2/5]"). */
    title: string;
    /** "failed" for a test marked `test.fail()` (it tracks a known bug). */
    expectedStatus?: string;
    annotations?: Array<{ type: string; description?: string }>;
}

/** The ways the tracked bug fails this test, from its script's annotation; undefined when the script carries none (any failure is it). */
function knownFailuresOf(annotations: Hit["annotations"]): KnownBugFailure[] | undefined {
    const raw = annotations?.find((x) => x.type === KNOWN_BUG_FAILURE)?.description;
    if (!raw) return undefined;
    try {
        const v = JSON.parse(raw) as unknown;
        return Array.isArray(v) ? v.filter((x): x is KnownBugFailure => Boolean(x) && typeof x === "object") : undefined;
    } catch {
        return undefined;
    }
}

const firstLineOf = (s: string | undefined) => (s ?? "").replace(ANSI, "").split("\n")[0]!.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/**
 * V1's same-failure rule for a tracked test: the same failing step (the step is the check, its target and expected value), else, for a
 * bug known only by its error, the same first error line. No known ways: any failure is the tracked one, as before.
 */
export function failsAsTracked(known: readonly KnownBugFailure[] | undefined, failedIndex: number | undefined, error: string | undefined): boolean {
    if (!known?.length) return true;
    return known.some((k) => (k.step !== undefined ? failedIndex !== undefined && k.step === failedIndex + 1 : Boolean(k.firstLine) && firstLineOf(k.firstLine) === firstLineOf(error)));
}

/** The start of the error of a run that tracks a known bug and passed: the bug seems fixed. */
export const KNOWN_BUG_FIXED = "The bug this test tracks seems fixed";

function* walk(suite: any): Generator<Hit> {
    for (const spec of suite.specs ?? []) {
        for (const test of spec.tests ?? []) {
            const results: PwResult[] = test.results ?? [];
            const last = results[results.length - 1] as (PwResult & { annotations?: Hit["annotations"] }) | undefined;
            yield { file: spec.file ?? suite.file, project: test.projectName ?? "", result: last, status: test.status, title: String(spec.title ?? ""), expectedStatus: test.expectedStatus, annotations: [...(test.annotations ?? []), ...(last?.annotations ?? [])] };
        }
    }
    for (const child of suite.suites ?? []) yield* walk(child);
}

/**
 * A data-driven script (one test per data row, see testdata/dataset.ts) has several results under one file name: it passed only if
 * every row did, and the first failing row speaks for it. Durations add up and every row's HTTP responses are kept (drift,
 * findings). A script with one test (all of them, until now) is returned unchanged.
 */
function mergeRowResults(hits: Hit[] | undefined): { hit: Hit; row?: { n: number; of: number } } | undefined {
    if (!hits?.length) return undefined;
    if (hits.length === 1) return { hit: hits[0]! };
    const failing = hits.find((h) => !h.result || h.result.status !== "passed");
    const rep = failing ?? hits[0]!;
    const rowOf = (h: Hit) => /\[row (\d+)\/(\d+)\]\s*$/.exec(h.title);
    const m = failing ? rowOf(failing) : null;
    const responses: unknown[] = [];
    for (const h of hits) {
        for (const a of h.result?.attachments ?? []) {
            if (a.name !== "responses" || !a.body) continue;
            try {
                const list: unknown = JSON.parse(Buffer.from(a.body, "base64").toString("utf8"));
                if (Array.isArray(list)) responses.push(...list);
            } catch {
                /* malformed attachment — ignore */
            }
        }
    }
    if (!rep.result) return { hit: rep, ...(m ? { row: { n: Number(m[1]), of: Number(m[2]) } } : {}) };
    const result: PwResult = {
        ...rep.result,
        duration: hits.reduce((sum, h) => sum + (h.result?.duration ?? 0), 0),
        attachments: [...(rep.result.attachments ?? []).filter((a) => a.name !== "responses"), ...(responses.length ? [{ name: "responses", body: Buffer.from(JSON.stringify(responses)).toString("base64"), contentType: "application/json" }] : [])],
    };
    return { hit: { ...rep, result, status: failing ? rep.status : "passed" }, ...(m ? { row: { n: Number(m[1]), of: Number(m[2]) } } : {}) };
}

/**
 * `variants` (Playwright project names): results are matched per (script, project) and returned script by
 * script, variant by variant, each tagged with its `variant`. Without it, one result per script.
 */
export async function parseReport(runDir: string, scripts: ScriptInput[], stderr: string, timedOut: boolean, runnerName = "Playwright", variants: string[] = [], evidence?: Map<string, string>): Promise<ScriptRun[]> {
    const targets = variants.length ? scripts.flatMap((s) => variants.map((v) => ({ s, v }))) : scripts.map((s) => ({ s, v: undefined as string | undefined }));
    const tag = (v: string | undefined) => (v ? { variant: v } : {});
    let report: any;
    try {
        report = JSON.parse(await fs.readFile(path.join(runDir, "report.json"), "utf8"));
    } catch {
        const reason = timedOut ? "Validation run exceeded its time limit" : `${runnerName} produced no report: ${stderr.replace(ANSI, "").slice(0, 600)}`;
        return targets.map(({ s, v }) => ({ testId: s.testId, status: "error", durationMs: 0, error: reason, failedStepIndex: -1, steps: [], artifacts: [], responses: [], ...tag(v) }));
    }

    const byFile = new Map<string, Hit[]>();
    for (const suite of report.suites ?? []) {
        for (const r of walk(suite)) {
            const key = variants.length ? `${path.basename(r.file)}|${r.project}` : path.basename(r.file);
            byFile.set(key, [...(byFile.get(key) ?? []), r]);
        }
    }
    const topLevelErrors: string = (report.errors ?? []).map((e: any) => e.message).join("\n");
    const globalTimedOut = /Timed out waiting [\d.]+s for the .+ to run/.test(topLevelErrors.replace(ANSI, ""));

    return Promise.all(targets.map(async ({ s, v }): Promise<ScriptRun> => {
        const merged = mergeRowResults(byFile.get(v ? `${s.filename}|${v}` : s.filename));
        const hit = merged?.hit;
        if (!hit || !hit.result) {
            return {
                testId: s.testId,
                status: "error",
                durationMs: 0,
                error: (topLevelErrors || "Script did not execute (syntax or import error?)").replace(ANSI, "").slice(0, 1500),
                failedStepIndex: -1,
                steps: [],
                artifacts: [],
                responses: [],
                ...tag(v),
            };
        }
        const r = hit.result;
        const steps: StepResult[] = [];
        for (const st of r.steps ?? []) {
            const m = /^(\d+)\.\s/.exec(st.title);
            if (!m) continue;
            steps.push({
                index: Number(m[1]) - 1,
                // A data-driven script has one test per row: say which row a failing step belongs to.
                title: st.error && merged?.row ? `${st.title} (data row ${merged.row.n} of ${merged.row.of})` : st.title,
                status: st.error ? "failed" : "passed",
                error: st.error?.message?.replace(ANSI, "").slice(0, 800),
                ...(typeof st.duration === "number" && Number.isFinite(st.duration) && st.duration >= 0 ? { durationMs: Math.round(st.duration) } : {}),
            });
        }
        const failed = steps.find((x) => x.status === "failed");
        // Playwright's own time limit for the run (globalTimeout) stops the tests still running: they did not finish, so they ran out of time.
        const cutOff = r.status === "interrupted" || (r.status === "skipped" && globalTimedOut);
        let status: ScriptRun["status"] = r.status === "passed" ? "passed" : r.status === "timedOut" || cutOff ? "timedOut" : r.status === "skipped" ? "skipped" : "failed";
        let error = r.error?.message?.replace(ANSI, "").slice(0, 2000) ?? (cutOff ? "The run reached its time limit before this test finished." : undefined);
        const artifacts: ScriptRun["artifacts"] = [];
        let responses: ScriptRun["responses"] = [];
        let metrics: ScriptRun["metrics"];
        const notes: string[] = [];
        let errorContext: string | undefined;
        const visionShots: Array<{ step: number; path: string }> = [];
        const visionAsks = new Map<number, string>();
        for (const a of r.attachments ?? []) {
            // Handed to the caller as text, not kept in the result: it is stored only after redaction (storeEvidence).
            if (a.name === EVIDENCE_ATTACHMENT) {
                if (evidence && a.body) evidence.set(`${s.testId}|${v ?? ""}`, Buffer.from(a.body, "base64").toString("utf8"));
                continue;
            }
            // Playwright's failure context: the accessibility snapshot at the failing check (or of the page when the test ended).
            if (a.name === "error-context" && a.path) {
                const text = await fs.readFile(a.path, "utf8").catch(() => "");
                const at = text.search(/^# (Error details|Page snapshot)/m);
                if (text) errorContext = (at >= 0 ? text.slice(at) : text).slice(0, 6000);
                continue;
            }
            if (a.name === "metrics" && a.body) {
                metrics = parseMetrics(Buffer.from(a.body, "base64").toString("utf8"));
                continue;
            }
            // Plain notes a passing check wants kept with its run (e.g. a load check that was stopped by a rate limit).
            if (a.name === "notes" && a.body) {
                try {
                    const parsed = JSON.parse(Buffer.from(a.body, "base64").toString("utf8")) as unknown;
                    if (Array.isArray(parsed)) notes.push(...parsed.filter((n): n is string => typeof n === "string").map((n) => n.slice(0, 500)));
                } catch {
                    /* malformed attachment — ignore */
                }
                continue;
            }
            if (a.name === "responses" && a.body) {
                try {
                    responses = JSON.parse(Buffer.from(a.body, "base64").toString("utf8"));
                } catch {
                    /* malformed attachment — ignore */
                }
                continue;
            }
            // `looksRight` steps: the screenshot to judge and what to look for (see vision/capture.ts). Kept as evidence too.
            const shot = /^vision-shot-(\d+)$/.exec(a.name);
            if (shot && (a.path || a.body)) {
                const step = Number(shot[1]);
                let file = a.path;
                if (!file) {
                    file = path.join(runDir, "artifacts", `${s.testId}${v ? `-${v}` : ""}-vision-${step}.jpg`);
                    await fs.mkdir(path.dirname(file), { recursive: true });
                    await fs.writeFile(file, Buffer.from(a.body!, "base64"));
                }
                artifacts.push({ kind: "vision-shot", path: file });
                visionShots.push({ step, path: file });
                continue;
            }
            const ask = /^vision-ask-(\d+)$/.exec(a.name);
            if (ask && a.body) {
                try {
                    const parsed = JSON.parse(Buffer.from(a.body, "base64").toString("utf8")) as { expected?: unknown };
                    if (typeof parsed.expected === "string" && parsed.expected.trim()) visionAsks.set(Number(ask[1]), parsed.expected.trim());
                } catch {
                    /* malformed attachment — the screenshot is then judged without a specific question */
                }
                continue;
            }
            // Mobile scripts attach their failure screenshot inline (base64) instead of as a file.
            if (!a.path && a.name === "screenshot" && a.body && a.contentType === "image/png") {
                const file = path.join(runDir, "artifacts", `${s.testId}${v ? `-${v}` : ""}-failure.png`);
                await fs.mkdir(path.dirname(file), { recursive: true });
                await fs.writeFile(file, Buffer.from(a.body, "base64"));
                artifacts.push({ kind: "screenshot", path: file });
                continue;
            }
            if (!a.path) continue;
            if (a.name === "screenshot") artifacts.push({ kind: "screenshot", path: a.path });
            else if (a.name === "trace" || a.name === "taqwright-trace") artifacts.push({ kind: "trace", path: a.path });
            else if (a.name === "video" || a.name === "taqwright-video") artifacts.push({ kind: "video", path: a.path });
            else if (a.name.endsWith("-actual.png")) artifacts.push({ kind: "visual-actual", path: a.path });
            else if (a.name.endsWith("-diff.png")) artifacts.push({ kind: "visual-diff", path: a.path });
        }
        // A test marked test.fail() tracks a known bug: failing the way that bug does is its expected result, and passing says the bug
        // seems fixed. Failing another way is a failure of its own (a new finding).
        if (hit.expectedStatus === "failed") {
            const bug = hit.annotations?.find((x) => x.type === "fail" && x.description)?.description ?? "a known bug";
            if (status === "passed") {
                status = "failed";
                error = `${KNOWN_BUG_FIXED} (${bug}): the test passed, but it is marked to fail until that bug is fixed. Check the bug, then remove its link from this test.`;
            } else if (status === "failed" && !failsAsTracked(knownFailuresOf(hit.annotations), failed?.index, failed?.error ?? error)) {
                notes.push(`It failed another way than the bug it tracks (${bug}): this is a failure of its own.`);
            } else if (status === "failed") {
                status = "passed";
                notes.push(`Failed as expected: the bug this test tracks (${bug}) is still there.`);
                error = undefined;
            }
        }
        return {
            testId: s.testId,
            status,
            durationMs: r.duration,
            error,
            ...(errorContext && status !== "passed" ? { errorContext } : {}),
            failedStepIndex: failed && status !== "passed" ? failed.index : -1,
            steps,
            artifacts,
            responses,
            ...(metrics?.length ? { metrics } : {}),
            ...(notes.length ? { notes } : {}),
            ...(visionShots.length ? { vision: visionShots.map((x) => ({ ...x, ...(visionAsks.has(x.step) ? { expected: visionAsks.get(x.step) } : {}) })) } : {}),
            ...tag(v),
        };
    }));
}
