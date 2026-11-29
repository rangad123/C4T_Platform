/**
 * The browser preflight (CONTRACT.md §5): five chained checks on the browser a run will really launch, where the run executes.
 *
 * The effective browser is the runner's choice (an installed Chrome or Edge, `useChromium`) when there is one; otherwise Playwright's own
 * Chromium of the revision this Playwright expects: the headless shell for a headless run, the full browser for a visible one. It is found in
 * `playwrightBrowsersDir(process.env)`, the same folder Playwright and its installer use, so provisioning and execution agree on one path.
 *
 *  browser.package    → playwright-core resolves, at a version the project's range accepts
 *  browser.binary     → the effective browser's files are complete (provision: Playwright's own `install chromium`, never --with-deps)
 *  browser.executable → this user may run it
 *  browser.os-deps    → Linux: `ldd` finds every library (never installed automatically: that needs sudo, an owner gate)
 *  browser.launch     → a real headless launch, a page, a close; a pass is remembered for 10 minutes per (program, headless)
 *
 * `browserReady` is the same resolution without the launch, for the size checks (variants.ts). Reasons carry no paths (runner rule).
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { BROWSER_LABEL, bundledChromium, candidatePaths, CHROMIUM_LAUNCH_ARGS, compareVersions, NO_WINDOW, playwrightBrowsersDir, revisionsOf, type InstalledName } from "../browsers/choice.js";
import type { CheckAdapter, CheckOutcome, PreflightInput, ProvisionAdapter, Requirement } from "./types.js";

export type Engine = "chromium" | "firefox" | "webkit";
export type Choice = { channel?: string; executablePath?: string };

const require = createRequire(import.meta.url);
const LAUNCH_CACHE_MS = 10 * 60_000;
const LAUNCH_TIMEOUT_MS = 30_000;
/** How long a close may take before the check stops the browser program it started itself (never one found by name). */
let closeTimeoutMs = 10_000;
export const setCloseTimeoutForTests = (ms: number): void => void (closeTimeoutMs = ms);

/** Playwright says one of these when the browser's files are not there (also used by the runner's task results, task-runner.ts). */
export const BROWSER_NOT_INSTALLED = /Executable doesn't exist|npx playwright install|Looks like Playwright (Test|Library) was just installed/i;
/** Playwright or the dynamic loader says one of these when system libraries are missing. */
export const OS_DEPS_MISSING = /Host system is missing dependencies|error while loading shared libraries|install-deps/i;
/** Any of the above, or Playwright's own words for a browser that did not start: the app was never reached. */
export const BROWSER_START_FAILED = new RegExp([BROWSER_NOT_INSTALLED.source, OS_DEPS_MISSING.source, "browserType\\.launch", "Failed to launch"].join("|"), "i");
const OS_DEPS_FIX = "Ask an administrator to run `sudo npx playwright install-deps chromium` on this computer (it installs system packages, so it never runs automatically), then run again.";

// ── where the effective browser is ──────────────────────────────────────────

const isFile = (p: string) => {
    try {
        return fs.statSync(p).isFile();
    } catch {
        return false;
    }
};
const complete = (dir: string, folder: string) => fs.existsSync(path.join(dir, folder, "INSTALLATION_COMPLETE"));

/** The program inside a complete Playwright Chromium folder: `<folder>/<platform dir>/chrome-headless-shell` or Playwright's own path for the full browser. */
function programIn(dir: string, folder: string, shell: boolean): string | undefined {
    if (shell) {
        const name = process.platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell";
        try {
            for (const sub of fs.readdirSync(path.join(dir, folder))) if (isFile(path.join(dir, folder, sub, name))) return path.join(dir, folder, sub, name);
        } catch {
            /* no folder */
        }
        return undefined;
    }
    try {
        // Playwright's path of its full Chromium, moved into `dir` (Playwright fixes its folder when it loads; `dir` follows the env now).
        const parts = (require("playwright-core") as typeof import("playwright-core")).chromium.executablePath().split(/[\\/]/);
        const at = parts.findIndex((p) => /^chromium-\d+$/.test(p));
        const exe = at >= 0 ? path.join(dir, folder, ...parts.slice(at + 1)) : undefined;
        return exe && isFile(exe) ? exe : undefined;
    } catch {
        return undefined;
    }
}

export interface ResolvedBrowser {
    /** "Google Chrome", "Chromium (headless shell)" … */
    label: string;
    source: "choice" | "bundled";
    /** The program to launch, when its files are there. Never sent to the platform. */
    exe?: string;
    /** bundled: the folder name this Playwright expects ("chromium_headless_shell-1254"). */
    folder?: string;
    dir?: string;
}

/** The Chromium-family browser a run with this choice and headless setting launches. */
export function resolveChromium(choice: Choice | undefined, headless: boolean, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): ResolvedBrowser {
    const named = choice?.channel ? (BROWSER_LABEL[choice.channel as InstalledName] ?? choice.channel) : undefined;
    if (choice?.executablePath) return { label: named ?? "The runner's browser", source: "choice", ...(isFile(choice.executablePath) ? { exe: choice.executablePath } : {}) };
    if (choice?.channel) {
        const exe = choice.channel === "chrome" || choice.channel === "msedge" ? candidatePaths(choice.channel, platform, env).find(isFile) : undefined;
        return { label: named!, source: "choice", ...(exe ? { exe } : {}) };
    }
    const dir = playwrightBrowsersDir(env, platform);
    const rev = revisionsOf(headless ? "chromium-headless-shell" : "chromium")[0];
    const folder = rev ? `${headless ? "chromium_headless_shell" : "chromium"}-${rev}` : undefined;
    const exe = folder && complete(dir, folder) ? programIn(dir, folder, headless) : undefined;
    return { label: headless ? "Chromium (headless shell)" : "Chromium", source: "bundled", dir, ...(folder ? { folder } : {}), ...(exe ? { exe } : {}) };
}

function canRun(exe: string): boolean {
    try {
        fs.accessSync(exe, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

/** Playwright's Firefox or WebKit of an expected revision is complete in this process's browser folder. */
function engineReady(engine: "firefox" | "webkit", env: NodeJS.ProcessEnv = process.env): boolean {
    const dir = playwrightBrowsersDir(env);
    return revisionsOf(engine).some((r) => complete(dir, `${engine}-${r}`));
}

/**
 * Can this engine be launched here, judged from files (no launch): for Chromium the effective browser of `choice` and `headless`, its
 * program present and runnable. The size checks (variants.ts `detectBrowsers`) answer from this, so they see the runner's Chrome or Edge
 * and the headless shell exactly as the run does.
 */
export function browserReady(engine: Engine, choice?: Choice, headless = true): boolean {
    if (engine !== "chromium") return engineReady(engine);
    const r = resolveChromium(choice, headless);
    return !!r.exe && canRun(r.exe);
}

// ── the checks ──────────────────────────────────────────────────────────────

const pass = (detected: string): CheckOutcome => ({ status: "pass", detected });
const fail = (reason: string, remediation: string, extra: Partial<CheckOutcome> = {}): CheckOutcome => ({ status: "fail", reason, remediation, owner: "platform", ...extra });
const trim = (s: string) => hideCredentials(s.replace(/\u001b\[[0-9;]*m/g, "")).slice(0, 2000);
const resolvedOf = (input: PreflightInput) => resolveChromium(input.browserChoice, input.headless);

/** "^1.65.0" accepts v: same major (or same minor under 1.0), not older. Other range forms are not judged. */
export function satisfiesCaret(version: string, range: string): boolean | undefined {
    const m = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(range.trim());
    if (!m) return undefined;
    const [maj, min] = version.split(".").map(Number);
    if (maj !== Number(m[1]) || (maj === 0 && min !== Number(m[2]))) return false;
    return compareVersions(version, `${m[1]}.${m[2]}.${m[3]}`) >= 0;
}

const checkPackage: CheckAdapter = async () => {
    let version: string;
    try {
        version = (JSON.parse(fs.readFileSync(require.resolve("playwright-core/package.json"), "utf8")) as { version: string }).version;
    } catch {
        return fail("The browser automation package (Playwright) is not installed here.", "Run `npm ci` in the platform folder on this computer, then run again.");
    }
    let range: string | undefined;
    try {
        // The project's own package.json (a checkout or the Docker image); the runner kit has none, and then only the version is shown.
        const pkg = JSON.parse(fs.readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
        range = pkg.dependencies?.playwright ?? pkg.devDependencies?.["@playwright/test"];
    } catch {
        range = undefined;
    }
    if (range && satisfiesCaret(version, range) === false) {
        return fail(`Playwright ${version} is installed; this platform needs ${range}.`, "Run `npm ci` in the platform folder so the pinned Playwright is installed, then run again.", { failure: "incompatible", detected: `Playwright ${version}` });
    }
    return pass(`Playwright ${version}`);
};

const checkBinary: CheckAdapter = async (_req, input) => {
    const r = resolvedOf(input);
    if (r.source === "choice") {
        return r.exe ? pass(r.label) : fail(`${r.label}, which this runner is set to use, is not on this computer any more.`, "Install it again, or restart the runner so it chooses a browser again (--browser auto).");
    }
    const bundled = bundledChromium();
    if (r.exe) return pass(`${r.label} ${bundled?.version ?? ""}`.trim() + (r.folder ? `, revision ${r.folder.split("-").pop()}` : ""));
    const install = "Run `npx playwright install chromium` in the platform folder with the same PLAYWRIGHT_BROWSERS_PATH as the runs, then run again.";
    if (!r.folder || !r.dir) return fail("The Chromium revision this Playwright needs could not be read.", "Run `npm ci` in the platform folder, then run again.");
    const want = r.folder.split("-").pop()!;
    const prefix = r.folder.slice(0, r.folder.lastIndexOf("-"));
    let entries: string[] = [];
    try {
        entries = fs.readdirSync(r.dir);
    } catch {
        /* no folder at all */
    }
    if (entries.includes(r.folder)) return fail(`${r.label} was only partly downloaded (the download did not finish).`, install, { diagnostics: `${r.folder} has no INSTALLATION_COMPLETE marker` });
    const others = entries.filter((f) => f.startsWith(`${prefix}-`) && complete(r.dir!, f)).map((f) => f.slice(prefix.length + 1));
    if (others.length) return fail(`Chromium ${others.join(", ")} is there; this Playwright needs ${want}.`, install, { failure: "incompatible", detected: `Chromium revision ${others.join(", ")}` });
    // A different browser folder than Playwright's usual one is in use and lacks it, while the usual one has it: the paths disagree.
    if (process.env.PLAYWRIGHT_BROWSERS_PATH) {
        const usual = playwrightBrowsersDir({ ...process.env, PLAYWRIGHT_BROWSERS_PATH: undefined });
        if (path.resolve(usual) !== path.resolve(r.dir) && complete(usual, r.folder)) {
            return fail(`${r.label} is installed in Playwright's usual folder, but this process looks in the folder PLAYWRIGHT_BROWSERS_PATH names, which does not have it.`, "Install Chromium with the same PLAYWRIGHT_BROWSERS_PATH the runs use (`npx playwright install chromium`), or remove the variable, then run again.", { diagnostics: "PLAYWRIGHT_BROWSERS_PATH is set and differs from the default browser folder" });
        }
    }
    return fail(`${r.label} ${bundled?.major ?? ""} is not installed for this Playwright.`.replace("  ", " "), install);
};

const checkExecutable: CheckAdapter = async (_req, input) => {
    const r = resolvedOf(input);
    if (!r.exe) return fail(`${r.label} is not there.`, "Fix the Chromium check above first.");
    return canRun(r.exe) ? pass("Can be started by this user") : fail(`${r.label} is there, but this user is not allowed to start it.`, "Give this user permission to run the browser's files (for Playwright's folder: `chmod -R a+rx` on it), or install it again as this user.");
};

/** The libraries `ldd` could not find ("libnss3.so => not found"). */
export function missingLibraries(lddOutput: string): string[] {
    return [...new Set([...lddOutput.matchAll(/^\s*(\S+)\s*=>\s*not found/gm)].map((m) => m[1]!))];
}

const checkOsDeps: CheckAdapter = async (_req, input, signal) => {
    if (process.platform !== "linux") return pass("Not needed on this system");
    const r = resolvedOf(input);
    if (!r.exe) return fail(`${r.label} is not there.`, "Fix the Chromium check above first.");
    const out = await new Promise<string | undefined>((resolve) => {
        try {
            execFile("ldd", [r.exe!], { timeout: 10_000, signal, maxBuffer: 1024 * 1024 }, (error, stdout) => resolve(error && !stdout ? undefined : String(stdout)));
        } catch {
            resolve(undefined);
        }
    });
    if (out === undefined) return { status: "warn", detected: "Not checked", reason: "The library check (ldd) could not run here; the launch check below decides." };
    const missing = missingLibraries(out);
    return missing.length ? fail(`The browser needs system libraries this computer does not have: ${missing.slice(0, 8).join(", ")}${missing.length > 8 ? ", …" : ""}.`, OS_DEPS_FIX, { diagnostics: missing.join("\n") }) : pass("All system libraries found");
};

const launched = new Map<string, number>();
export const forgetLaunches = (): void => launched.clear();

/** A launch error in plain words, by the same classes the run's own classifiers use. */
export function launchFailure(message: string, label: string): CheckOutcome {
    // Playwright's "<launching> <program> <every argument>" line is long and says nothing about why: the browser's own lines go first.
    const diagnostics = trim(message.split("\n").filter((l) => !l.startsWith("<launching>")).join("\n"));
    if (OS_DEPS_MISSING.test(message)) return fail(`${label} could not start: system libraries it needs are missing.`, OS_DEPS_FIX, { diagnostics });
    if (BROWSER_NOT_INSTALLED.test(message)) return fail(`${label} could not start: its files are not where Playwright looks.`, "Run `npx playwright install chromium` with the same PLAYWRIGHT_BROWSERS_PATH as the runs, then run again.", { diagnostics });
    return fail(`${label} could not start.`, "Open Technical details for the browser's own message. Installing the browser again (`npx playwright install chromium`) or restarting the computer usually helps.", { diagnostics });
}

const within = (p: Promise<unknown>, ms: number): Promise<boolean> =>
    new Promise((resolve) => {
        const t = setTimeout(() => resolve(false), ms);
        p.then(
            () => (clearTimeout(t), resolve(true)),
            () => (clearTimeout(t), resolve(true)),
        );
    });

/**
 * One real launch, a page and a close. The browser is started as a server so the check holds the program it started: when the close does
 * not finish within closeTimeoutMs, that program (and only it) is killed, and the answer says so (`stopped`) instead of hanging.
 */
async function launchOnce(engine: Engine, opts: { headless: boolean; channel?: string; executablePath?: string }, signal: AbortSignal): Promise<{ version: string; stopped?: number }> {
    const pw = (await import("playwright-core")) as typeof import("playwright-core");
    const type = pw[engine];
    const server = await type.launchServer({ ...(engine === "chromium" ? { args: CHROMIUM_LAUNCH_ARGS } : {}), ...opts, timeout: LAUNCH_TIMEOUT_MS });
    const kill = () => void server.kill().catch(() => undefined);
    signal.addEventListener("abort", kill, { once: true });
    let version = "";
    let failed: unknown;
    try {
        const browser = await type.connect(server.wsEndpoint(), { timeout: LAUNCH_TIMEOUT_MS });
        const page = await browser.newPage();
        await page.setContent("<p>preflight</p>");
        version = browser.version();
    } catch (e) {
        failed = e;
    }
    signal.removeEventListener("abort", kill);
    let stopped: number | undefined;
    if (!(await within(server.close(), closeTimeoutMs))) {
        stopped = server.process().pid ?? 0;
        await server.kill().catch(() => undefined);
    }
    if (failed !== undefined) throw failed;
    return { version, ...(stopped === undefined ? {} : { stopped }) };
}

/** A pass, or a warning when the browser started but had to be stopped because its close hung. */
const launchedOutcome = (label: string, r: { version: string; stopped?: number }): CheckOutcome =>
    r.stopped === undefined
        ? pass(`${label} ${r.version} started`)
        : { status: "warn", detected: `${label} ${r.version} started`, reason: `The browser did not close within ${Math.round(closeTimeoutMs / 1000)} s, so the check stopped the program it had started.`, diagnostics: `close timed out; killed process ${r.stopped || "(no pid)"}` };

const checkLaunch: CheckAdapter = async (_req, input, signal) => {
    const r = resolvedOf(input);
    if (!r.exe) return fail(`${r.label} is not there.`, "Fix the Chromium check above first.");
    const key = `${r.exe}|${input.headless}`;
    const at = launched.get(key);
    if (at !== undefined && Date.now() - at < LAUNCH_CACHE_MS) return pass(`${r.label} started (checked in the last 10 minutes)`);
    const opts = { ...(input.browserChoice?.channel ? { channel: input.browserChoice.channel } : {}), executablePath: r.exe };
    try {
        const started = await launchOnce("chromium", { ...opts, headless: input.headless }, signal);
        launched.set(key, Date.now());
        return launchedOutcome(r.label, started);
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        // A visible run on a computer with no screen falls back to a hidden window (launchChromium), so a hidden start is enough.
        if (!input.headless && NO_WINDOW.test(message)) {
            const hidden = resolveChromium(input.browserChoice, true);
            if (hidden.exe) {
                try {
                    const started = await launchOnce("chromium", { ...opts, executablePath: hidden.exe, headless: true }, signal);
                    return { status: "warn", detected: `${hidden.label} ${started.version} started`, reason: "No window can be shown on this computer, so the browser runs hidden." };
                } catch (e2) {
                    return launchFailure(e2 instanceof Error ? e2.message : String(e2), r.label);
                }
            }
        }
        return launchFailure(message, r.label);
    }
};

/** Firefox or WebKit for a run on other browsers: its files, then a real headless launch. */
const checkEngine = (engine: "firefox" | "webkit"): CheckAdapter => async (_req, _input, signal) => {
    const label = BROWSER_LABEL[engine];
    if (!engineReady(engine)) return fail(`${label} is not installed for this Playwright.`, `Run \`npx playwright install ${engine}\` with the same PLAYWRIGHT_BROWSERS_PATH as the runs, then run again.`);
    try {
        return launchedOutcome(label, await launchOnce(engine, { headless: true }, signal));
    } catch (e) {
        return launchFailure(e instanceof Error ? e.message : String(e), label);
    }
};

// ── provisioning: Playwright's own installer only ───────────────────────────

/** Hide a user name and password inside any address in a line (a proxy address can carry them). */
export const hideCredentials = (s: string): string => s.replace(/\/\/[^\s/@:]+:[^\s/@]*@/g, "//***:***@");

/** The last line of the installer's output that says what went wrong (credentials in addresses hidden, short). */
export function failureReason(output: string): string {
    const lines = output
        .split(/\r?\n|\r/)
        .map((l) => l.replace(/\u001b\[[0-9;]*m/g, "").replace(/[│║╔╗╚╝═─┌┐└┘|■]/g, " ").replace(/\s+/g, " ").trim())
        .filter((l) => l && !/% of /.test(l) && !/^at /.test(l) && !/<3 Playwright Team/.test(l));
    const latest = (re: RegExp) => [...lines].reverse().find((l) => re.test(l));
    // The line that names the cause (a server answer, a network error) beats Playwright's closing summary ("Failed to install browsers").
    const telling = latest(/Download failed|server returned|ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|ETIMEDOUT|certificate|self[- ]signed|proxy|socket|\b40[37]\b/i) ?? latest(/error|fail|refused|timed? ?out/i) ?? lines[lines.length - 1];
    // A bare line of Node's error dump ("code: 'ECONNREFUSED',", MM-LIVE B12) is said in words.
    const code = /^code: '?(E[A-Z_]+)'?,?$/.exec(telling ?? "")?.[1];
    if (code) return `The browser could not be downloaded: ${NETWORK_ERROR[code] ?? "the network connection failed"} (${code}). Check this computer's network and proxy settings.`;
    return hideCredentials((telling ?? "the installer stopped without saying why").replace(/^Error:\s*/, "")).slice(0, 240);
}
const NETWORK_ERROR: Record<string, string> = {
    ECONNREFUSED: "the download server refused the connection",
    ENOTFOUND: "the download server's address could not be found",
    EAI_AGAIN: "the download server's address could not be looked up",
    ECONNRESET: "the connection to the download server was cut",
    ETIMEDOUT: "the download server did not answer in time",
};

/** Proxy and certificate settings a download needs even if they were exported into this process after the agent's environment was copied. */
const NETWORK_ENV = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "NODE_USE_ENV_PROXY", "NODE_USE_SYSTEM_CA"];
export const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;

export interface InstallOptions {
    /** The environment of the runs (PLAYWRIGHT_BROWSERS_PATH decides where the browser goes, so the install lands where runs look). */
    env: NodeJS.ProcessEnv;
    label: string;
    timeoutMs?: number;
    /** Playwright's command line. Default: the cli.js of the installed playwright-core. */
    cli?: string;
    /** Stops the installer this call started (the runner passes killTree, which stops its downloader child too). */
    kill: (child: ChildProcess) => void;
    log?: (line: string) => void;
    signal?: AbortSignal;
    /** The runner tracks its installers so stopping the runner stops them. */
    onChild?: (child: ChildProcess, running: boolean) => void;
    stopped?: () => boolean;
}

/**
 * Playwright's own installer (`cli.js install <what>`) for the pinned Playwright, with a time limit. It downloads only what is missing
 * (Playwright skips a complete revision), never system packages (no --with-deps). Only the process started here is ever stopped.
 */
export function playwrightInstall(what: "chromium" | "ffmpeg" | "firefox" | "webkit", o: InstallOptions): Promise<{ ok: true } | { ok: false; reason: string }> {
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(o.env)) if (v !== undefined && !k.toUpperCase().startsWith("AITP_")) env[k] = v; // the runner's own settings (the token) stay out
    for (const k of NETWORK_ENV) if (env[k] === undefined && process.env[k] !== undefined) env[k] = process.env[k];
    delete env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD;
    const limit = o.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
    return new Promise((resolve) => {
        let child: ChildProcess;
        try {
            const cli = o.cli ?? path.join(path.dirname(require.resolve("playwright-core/package.json")), "cli.js");
            // Started from the system's temporary folder: a process's current folder cannot be removed on Windows. Playwright writes to its own folder either way.
            child = spawn(process.execPath, [cli, "install", what], { cwd: os.tmpdir(), env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
        } catch (e) {
            resolve({ ok: false, reason: e instanceof Error ? e.message : "the installer could not be started" });
            return;
        }
        o.onChild?.(child, true);
        let tail = "";
        let buf = "";
        let shown = 0;
        const read = (d: Buffer) => {
            const text = String(d);
            tail = `${tail}${text}`.slice(-4000);
            buf = `${buf}${text}`.slice(-2000);
            // Progress lines look like "|■■■■     |  40% of 170.3 MiB" (one every 10% when the output is not a terminal).
            for (const m of buf.matchAll(/(\d{1,3})% of ([\d.]+ ?[KMG]i?B)/g)) {
                const pct = Number(m[1]);
                if (pct >= 100) continue; // "Downloaded" says that
                const step = [25, 50, 75].filter((s) => pct >= s).pop() ?? 0;
                if (step > shown) {
                    shown = step;
                    o.log?.(`${o.label} download: ${step}% of ${m[2]}.`);
                }
            }
            buf = buf.slice(Math.max(0, buf.lastIndexOf("\n")));
        };
        child.stdout?.on("data", read);
        child.stderr?.on("data", read);
        let timedOut = false;
        let aborted = false;
        const timer = setTimeout(() => {
            timedOut = true;
            o.kill(child);
        }, limit);
        const onAbort = () => {
            aborted = true;
            o.kill(child);
        };
        o.signal?.addEventListener("abort", onAbort, { once: true });
        const done = (code: number | null, error?: Error) => {
            clearTimeout(timer);
            o.signal?.removeEventListener("abort", onAbort);
            o.onChild?.(child, false);
            if (o.stopped?.()) return resolve({ ok: false, reason: "the runner was stopped" });
            if (aborted) return resolve({ ok: false, reason: "the preflight time limit was reached" });
            if (timedOut) return resolve({ ok: false, reason: `it took longer than ${limit < 60_000 ? `${Math.round(limit / 1000)} seconds` : `${Math.round(limit / 60_000)} minute${Math.round(limit / 60_000) === 1 ? "" : "s"}`} and was stopped` });
            if (code === 0 && !error) {
                o.log?.(`Downloaded ${o.label}.`);
                return resolve({ ok: true });
            }
            resolve({ ok: false, reason: error ? error.message : failureReason(tail) });
        };
        child.on("error", (e) => done(null, e));
        child.on("close", (code) => done(code));
    });
}

/** Stops the installer and the downloader it forks (it leads its own process group on Mac and Linux). */
function killInstaller(child: ChildProcess): void {
    if (!child.pid) return;
    try {
        if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill("SIGKILL"));
        else process.kill(-child.pid, "SIGKILL");
    } catch {
        child.kill("SIGKILL");
    }
}

/** One installer per browser per process at a time; a second request waits for the first. */
const pending = new Map<string, Promise<{ ok: boolean; reason?: string }>>();
const provision = (what: "chromium" | "firefox" | "webkit"): ProvisionAdapter => async (_req, input, signal, log) => {
    if (what === "chromium" && input.browserChoice && (input.browserChoice.channel || input.browserChoice.executablePath)) {
        return { ok: false, reason: "This runner is set to use an installed browser; downloading Playwright's Chromium would not change that." };
    }
    let p = pending.get(what);
    if (!p) {
        log(`Installing ${BROWSER_LABEL[what]} with Playwright's installer (only what is missing).`);
        p = playwrightInstall(what, { env: process.env, label: BROWSER_LABEL[what], kill: killInstaller, log, signal }).finally(() => pending.delete(what));
        pending.set(what, p);
    }
    return p;
};

// ── the declarations ────────────────────────────────────────────────────────

const variantsAsk = (o: PreflightInput, engine: string) => Array.isArray(o.options.variants) && (o.options.variants as unknown[]).includes(engine);

export const BROWSER_REQUIREMENTS: Requirement[] = [
    { id: "browser.package", label: "Browser automation package", kind: "browser", level: "required", check: "browser.package", site: "executor" },
    { id: "browser.binary", label: "Chromium", kind: "browser", level: "required", check: "browser.binary", provision: "browser.install", site: "executor", after: ["browser.package"] },
    { id: "browser.executable", label: "Browser can be started by this user", kind: "browser", level: "required", check: "browser.executable", site: "executor", after: ["browser.binary"] },
    { id: "browser.os-deps", label: "Browser dependencies", kind: "os-deps", level: "required", check: "browser.os-deps", site: "executor", after: ["browser.executable"] },
    { id: "browser.launch", label: "Browser starts", kind: "browser", level: "required", check: "browser.launch", site: "executor", after: ["browser.os-deps"] },
    ...(["firefox", "webkit"] as const).map((e): Requirement => ({
        id: `browser.engine.${e}`,
        label: BROWSER_LABEL[e],
        kind: "browser",
        level: "conditional",
        condition: { when: `the run includes ${BROWSER_LABEL[e]}`, applies: (o) => variantsAsk(o, e) },
        coverage: `Runs on ${BROWSER_LABEL[e]}`,
        check: `browser.engine.${e}`,
        provision: `browser.install.${e}`,
        site: "executor",
        after: ["browser.package"],
    })),
];

export const BROWSER_CHECKS: Record<string, CheckAdapter> = {
    "browser.package": checkPackage,
    "browser.binary": checkBinary,
    "browser.executable": checkExecutable,
    "browser.os-deps": checkOsDeps,
    "browser.launch": checkLaunch,
    "browser.engine.firefox": checkEngine("firefox"),
    "browser.engine.webkit": checkEngine("webkit"),
};

export const BROWSER_PROVISIONERS: Record<string, ProvisionAdapter> = {
    "browser.install": provision("chromium"),
    "browser.install.firefox": provision("firefox"),
    "browser.install.webkit": provision("webkit"),
};
