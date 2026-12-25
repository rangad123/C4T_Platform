/**
 * Starting a run signed in, and serving its email steps: what the script runner does around one Playwright run (see
 * ../validation/runner.ts, which calls these and nothing else of this feature).
 *
 *  - Saved session: when the run carries the project's saved sign-in (RunEnv.storageState) and a script is marked to use it
 *    (ScriptInput.session), the session is written to the run's own folder (owner-only permissions), the script's file gets one line,
 *    `test.use({ storageState: process.env.AITP_STORAGE_STATE, trace: "off" })`, right after its Playwright import, and the file is removed when the run
 *    ends. The stored script is never changed: the line exists only in the run's copy.
 *  - A test account's saved sign-in (RunEnv.roles[].storageState): written to the run's folder the same way, its path in
 *    TEST_<NAME>_STORAGE_STATE, for the checks that sign in as that account (identity/access.ts accessSignIn). Only for an account whose
 *    check page is on the run's own address; removed when the run ends.
 *  - Email steps: when the run has a mail source and a script waits for an email, the request folder is created and answered
 *    (./mail-rpc.ts).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { startMailRpc, type MailRpc } from "./mail-rpc.js";
import type { MailSource } from "./mail.js";
import { parseStorageState, playwrightState, RESTORE_SESSION_STORAGE_SOURCE, secretValuesOf, sessionStorageText, SIGN_IN_PATH } from "./storage-state.js";

const PLAYWRIGHT_IMPORT = 'import { test, expect } from "@playwright/test";\n';
/** No trace for these scripts: a trace records every request with its cookies, and the session's cookies are as good as a password. */
export const SESSION_LINE =
    "// Starts signed in with the project's saved sign-in (added for this run only; no trace, it would hold the session's cookies).\ntest.use({ storageState: process.env.AITP_STORAGE_STATE, trace: \"off\" });\n";

/** Restores the session's sessionStorage before the site's own code runs (only when the session has some). */
export const SESSION_STORAGE_LINE = `// The saved sign-in's sessionStorage, put back in every page before the site's own code runs (added for this run only).\ntest.beforeEach(async ({ context }) => {\n    if (process.env.AITP_SESSION_STORAGE) await context.addInitScript({ content: "(" + ${JSON.stringify(RESTORE_SESSION_STORAGE_SOURCE)} + ")(" + process.env.AITP_SESSION_STORAGE + ");" });\n});\n`;

/** After each test: the sign-in renewal between tests (sessionSetupSource renewAfterTest), when the run has a renewal. */
export const RENEW_LINE = `// The saved sign-in can run out during the run: the second test in a row that ends on the sign-in page signs in again for the tests after it.\nimport { renewAfterTest } from "./signed-in.setup";\ntest.afterEach(async ({ page }, testInfo) => renewAfterTest(page, testInfo));\n`;

/** The script text a run writes: with the session line when the script uses the saved sign-in (and is a generated Playwright script). */
export function withSessionLine(content: string, sessionStorage = false, renew = false): string {
    const i = content.indexOf(PLAYWRIGHT_IMPORT);
    if (i < 0) return content;
    const at = i + PLAYWRIGHT_IMPORT.length;
    // A signed-in run keeps the real date: a session can depend on it, so a pinned date (TestSpec.pinnedTime) is left out of this run's copy.
    const rest = content.slice(at).replace(PINNED_LINE, "");
    return content.slice(0, at) + SESSION_LINE + (sessionStorage ? SESSION_STORAGE_LINE : "") + (renew ? RENEW_LINE : "") + rest;
}

/**
 * Tests in a row that ended signed out (a failed test on a sign-in address with a password field): the first is only reported
 * (../auth/captcha-run.ts savedSignInRanOut), the second also signs in again for the tests after it.
 * Pasted into the run's setup file (sessionSetupSource).
 */
export function signedOutStreak(before: number, signedOut: boolean): { streak: number; renew: boolean } {
    if (!signedOut) return { streak: 0, renew: false };
    return before + 1 >= 2 ? { streak: 0, renew: true } : { streak: before + 1, renew: false };
}

const PINNED_LINE = /^    await page\.clock\.setFixedTime\(new Date\("[^"\n]*"\)\);\n/gm;

/** The file Playwright runs once before the tests of a run that starts signed in (see sessionSetupSource). */
export const SESSION_SETUP_FILE = "signed-in.setup.ts";
/** What the setup prints when it signed in again; the run's output carries it. */
export const RENEWED_LINE = "AITP: the saved sign-in had run out, so the run signed in again once with the stored username and password.";

/**
 * A run's sign-in renewal (Playwright's global setup): before any test, open the check page with the saved sign-in. Still signed in: nothing
 * happens. Signed out, and the run has the stored username and password: sign in once on the application's own site (the password is typed
 * only when the page is on the check page's site), check again, and write the new sign-in over the run's copy, so every test starts signed
 * in instead of every test failing. The stored sign-in itself is not changed. Anything that goes wrong leaves the run as it was.
 */
export function sessionSetupSource(checkUrl: string): string {
    return `import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { chromium, type FullConfig, type Page, type TestInfo } from "@playwright/test";

const CHECK_URL = ${JSON.stringify(checkUrl)};
const SIGN_IN_PATH = ${SIGN_IN_PATH.toString()};
const USER_CSS = 'input[type=email]:visible, input[autocomplete=username]:visible, input[name*="user" i]:visible, input[name*="email" i]:visible, input[name*="login" i]:visible, input[type=text]:visible';

export default async function renewSignIn(config: FullConfig): Promise<void> {
    const file = process.env.AITP_STORAGE_STATE;
    const user = process.env.TEST_USERNAME;
    const pass = process.env.TEST_PASSWORD;
    if (!file || !user || !pass) return;
    const use = (config.projects[0]?.use ?? {}) as { channel?: string; launchOptions?: Record<string, unknown>; proxy?: { server: string; bypass?: string } };
    const browser = await chromium.launch({ headless: process.env.PW_HEADLESS !== "false", ...(use.channel ? { channel: use.channel } : {}), ...(use.launchOptions ?? {}) }).catch(() => undefined);
    if (!browser) return;
    try {
        // The run's proxy (a runner's address guard) holds for this browser too: the sign-in it renews may be sent on anywhere by a redirect.
        const context = await browser.newContext({ storageState: file, serviceWorkers: "block", acceptDownloads: false, ...(use.proxy ? { proxy: use.proxy } : {}) });
        const page = await context.newPage();
        const open = async () => {
            await page.goto(CHECK_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
            await page.waitForLoadState("networkidle", { timeout: 4_000 }).catch(() => undefined);
        };
        const signedIn = async () => {
            if ((await page.locator("input[type=password]:visible").count()) > 0) return false;
            const at = new URL(page.url());
            return at.origin === new URL(CHECK_URL).origin && !(SIGN_IN_PATH.test(at.pathname) && !SIGN_IN_PATH.test(new URL(CHECK_URL).pathname));
        };
        await open();
        if (await signedIn()) return;
        // Typed only on the application's own site, never on another one a redirect led to.
        if (new URL(page.url()).origin !== new URL(CHECK_URL).origin) return console.log("AITP: the saved sign-in has run out and the sign-in page is on another site, so the run did not sign in again.");
        const password = page.locator("input[type=password]:visible").first();
        if ((await password.count()) === 0) return;
        const username = page.locator(USER_CSS).first();
        if ((await username.count()) > 0) await username.fill(user);
        await password.fill(pass);
        await password.press("Enter");
        await password.waitFor({ state: "hidden", timeout: 15_000 }).catch(() => undefined);
        await open();
        if (!(await signedIn())) return console.log("AITP: the saved sign-in has run out, and signing in again with the stored username and password did not work.");
        // Written beside it and renamed over it: another worker starting a test reads the old sign-in or the new one, never half of one.
        const tmp = file + "." + process.pid + ".tmp";
        await context.storageState({ path: tmp, indexedDB: true });
        renameSync(tmp, file);
        console.log(${JSON.stringify(RENEWED_LINE)});
    } catch (e) {
        console.log("AITP: the saved sign-in could not be checked before the run: " + String((e as Error)?.message ?? e).split("\\n")[0]);
    } finally {
        await browser.close().catch(() => undefined);
    }
}

// The same rule as the platform's (signedOutStreak in run-session.ts), whatever name a bundler gave it there.
const signedOutStreak = ${signedOutStreak.toString()};

/** After each test (the run's copy of each signed-in script imports this): count the tests in a row that ended signed out, and renew on the second. */
export async function renewAfterTest(page: Page, testInfo: TestInfo): Promise<void> {
    const file = process.env.AITP_STORAGE_STATE + ".signed-out";
    let signedOut = false;
    try {
        signedOut = testInfo.status !== testInfo.expectedStatus && SIGN_IN_PATH.test(new URL(page.url()).pathname) && (await page.locator("input[type=password]:visible").count()) > 0;
    } catch {
        /* a closed page: nothing to judge */
    }
    let before = 0;
    try {
        before = Number(readFileSync(file, "utf8")) || 0;
    } catch {
        /* the first test of the run */
    }
    const next = signedOutStreak(before, signedOut);
    writeFileSync(file, String(next.streak));
    if (next.renew) await renewSignIn(testInfo.config);
}
`;
}

const sameOrigin = (a: string, b: string | undefined): boolean => {
    try {
        return b !== undefined && new URL(a).origin === new URL(b).origin;
    } catch {
        return false;
    }
};

/** Does a script read an email (so the run must answer it)? */
export const scriptWaitsForEmail = (content: string): boolean => content.includes("AITP_MAIL_DIR");

export interface RunExtras {
    /** Extra environment variables for the Playwright child. */
    env: Record<string, string>;
    /** The text to write for script `i`. */
    content(script: { content: string; session?: boolean }): string;
    /** Does this script start from the saved sign-in in this run? */
    signedIn(script: { content: string; session?: boolean }): boolean;
    /** Values that must be masked in anything the run keeps (cookie and storage values of the session). */
    secrets: string[];
    /** Removes the session file and stops answering email steps. Never throws. */
    end(): Promise<void>;
}

export async function prepareRunExtras(
    runDir: string,
    scripts: ReadonlyArray<{ content: string; session?: boolean }>,
    storageState: string | undefined,
    mail: MailSource | undefined,
    run: { baseUrl?: string; roles?: ReadonlyArray<{ name: string; storageState?: string }> } = {},
): Promise<RunExtras> {
    const env: Record<string, string> = {};
    const files: string[] = [];
    let sessionFile: string | undefined;
    const secrets: string[] = [];
    for (const [i, r] of (run.roles ?? []).entries()) {
        if (!r.storageState) continue;
        let state: ReturnType<typeof parseStorageState>;
        try {
            state = parseStorageState(r.storageState);
        } catch {
            continue; // a saved sign-in that does not parse: the account types its password, as before
        }
        if (!state.checkUrl || !sameOrigin(state.checkUrl, run.baseUrl)) continue;
        const file = path.join(runDir, `.signed-in-account-${i}.json`);
        await fs.writeFile(file, JSON.stringify(playwrightState(state)), { mode: 0o600 });
        files.push(file);
        secrets.push(...secretValuesOf(state));
        env[`TEST_${r.name.toUpperCase().replace(/-/g, "_")}_STORAGE_STATE`] = file;
    }
    let withStorage = false;
    let renew = false;
    const useSession = Boolean(storageState) && scripts.some((s) => s.session);
    if (useSession) {
        const state = parseStorageState(storageState);
        secrets.push(...secretValuesOf(state));
        sessionFile = path.join(runDir, ".signed-in.json");
        await fs.writeFile(sessionFile, JSON.stringify(playwrightState(state)), { mode: 0o600 });
        env.AITP_STORAGE_STATE = sessionFile;
        const session = sessionStorageText(state);
        if (session) {
            env.AITP_SESSION_STORAGE = session;
            withStorage = true;
        }
        // A sign-in that runs out during a run is renewed once, before the tests (the config gets a global setup).
        if (state.checkUrl && /^https?:\/\//.test(state.checkUrl)) {
            const config = path.join(runDir, "playwright.config.ts");
            const text = await fs.readFile(config, "utf8").catch(() => "");
            if (text.includes('    testDir: ".",\n')) {
                await fs.writeFile(path.join(runDir, SESSION_SETUP_FILE), sessionSetupSource(state.checkUrl));
                await fs.writeFile(config, text.replace('    testDir: ".",\n', () => `    testDir: ".",\n    globalSetup: "./${SESSION_SETUP_FILE}",\n`));
                renew = true;
            }
        }
    }
    let rpc: MailRpc | undefined;
    if (mail && scripts.some((s) => scriptWaitsForEmail(s.content))) {
        rpc = await startMailRpc(path.join(runDir, "mail"), mail);
        env.AITP_MAIL_DIR = rpc.dir;
    }
    const signedIn = (s: { content: string; session?: boolean }) => useSession && Boolean(s.session) && s.content.includes(PLAYWRIGHT_IMPORT);
    return {
        env,
        content: (s) => (signedIn(s) ? withSessionLine(s.content, withStorage, renew) : s.content),
        signedIn,
        secrets,
        async end() {
            await rpc?.stop().catch(() => undefined);
            for (const f of [sessionFile, sessionFile && `${sessionFile}.signed-out`, ...files]) if (f) await fs.rm(f, { force: true }).catch(() => undefined);
        },
    };
}
