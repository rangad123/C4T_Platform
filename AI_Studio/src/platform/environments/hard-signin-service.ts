/**
 * Hard sign-ins on the platform side: "Sign in once yourself" browsers (one per project, in memory, like recordings), the "Still signed
 * in?" check, and what a job needs before it runs (the saved session for its tests and exploration, the test mailbox for email steps).
 */
import { randomUUID } from "node:crypto";
import { chromium, type Browser } from "playwright";
import type { Config } from "../../config.js";
import { SignInCapture, type CaptureState } from "../../engine/auth/capture.js";
import { checkStillSignedIn, type SignedInVerdict, type StorageState } from "../../engine/auth/storage-state.js";
import type { EngineContext } from "../../engine/context.js";
import type { ExecutionBatch, ExecutionEnv, ExecutionOptions, ScriptExecutor, ScriptRun } from "../../engine/frameworks/types.js";
import { localExecutor } from "../../engine/frameworks/executor.js";
import { SIGN_IN_BROWSER_REFUSED } from "../runners/runner-only.js";
import type { MailSource } from "../../engine/auth/mail.js";
import type { Db } from "../db/db.js";
import { HttpError } from "../http/http-error.js";
import { mailboxAddressFor, mailSourceFor } from "../mailbox/feed.js";
import { assertAllowedTarget } from "../http/net-guard.js";
import { SecretBox } from "../secrets/secrets.js";
import { IdentityStore } from "./identity-store.js";
import { MAIN_ACCOUNT, SessionStore, type PublicSession } from "./session-store.js";

export interface CaptureView extends CaptureState {
    id: string;
    account: string;
}

interface Active {
    id: string;
    projectId: string;
    account: string;
    appUrl: string;
    capture: SignInCapture;
}

export interface HardSignInOptions {
    /** Tests launch their own (headless) browser. */
    launch?: (headless: boolean) => Promise<Browser>;
    guard?: (url: string) => Promise<void>;
}

/** The words of the message a run stops with when the saved sign-in no longer works. */
export function signInAgainMessage(account: string, why: string): string {
    const who = account === MAIN_ACCOUNT ? "this project" : `the test account “${account}”`;
    return `The saved sign-in for ${who} no longer works (${why.replace(/\.$/, "")}). Sign in again in Settings → Sign-in (“Signed in by hand” under the account), then run again. No test was run, so no result changed.`;
}

export class HardSignInService {
    private readonly active = new Map<string, Active>();

    constructor(
        private readonly store: SessionStore,
        private readonly opts: HardSignInOptions = {},
        /** False when the platform runs tests only on runners (EXECUTION_MODE=runners): capturing or checking a sign-in opens a browser here. */
        private readonly serverBrowser = true,
    ) {}

    static for(db: Db, config: Pick<Config, "dataDir" | "SECRET_KEY"> & Partial<Pick<Config, "EXECUTION_MODE">>, opts: HardSignInOptions = {}): HardSignInService {
        return new HardSignInService(new SessionStore(db, new SecretBox(config.dataDir, config.SECRET_KEY)), opts, config.EXECUTION_MODE !== "runners");
    }

    private refuseWithoutServerBrowser(): void {
        if (!this.serverBrowser) throw new HttpError(409, SIGN_IN_BROWSER_REFUSED, { cannotRunHere: true, executionMode: "runners" });
    }

    get sessions(): SessionStore {
        return this.store;
    }

    // ── "Sign in once yourself" ────────────────────────────────────────────

    startCapture(projectId: string, account: string, appUrl: string, startUrl: string, headed: boolean): CaptureView {
        this.refuseWithoutServerBrowser();
        const current = this.active.get(projectId);
        if (current && (current.capture.state().status === "open" || current.capture.state().status === "starting")) {
            throw new HttpError(409, "A sign-in browser is already open for this project. Save or cancel it first.");
        }
        const capture = new SignInCapture({ startUrl, headed, guard: this.opts.guard ?? assertAllowedTarget, ...(this.opts.launch ? { launch: this.opts.launch } : {}) });
        const a: Active = { id: randomUUID(), projectId, account, appUrl, capture };
        this.active.set(projectId, a);
        capture.start();
        return view(a);
    }

    capture(projectId: string): CaptureView | undefined {
        const a = this.active.get(projectId);
        return a ? view(a) : undefined;
    }

    /** The capture's browser (tests drive its page as the person). */
    captureHandle(projectId: string): SignInCapture | undefined {
        return this.active.get(projectId)?.capture;
    }

    async saveCapture(projectId: string): Promise<PublicSession> {
        const a = this.active.get(projectId);
        if (!a) throw new HttpError(404, "There is no sign-in browser open for this project.");
        let saved: { state: StorageState; checkUrl: string };
        try {
            saved = await a.capture.save();
        } catch (e) {
            throw new HttpError(409, e instanceof Error ? e.message : String(e));
        }
        // The check page must be on the application's own site: a sign-in that ended elsewhere is checked at the application's address.
        const checkUrl = sameOrigin(saved.checkUrl, a.appUrl) ? saved.checkUrl : a.appUrl;
        return this.store.saveSession(projectId, a.account, { state: saved.state, appUrl: a.appUrl, checkUrl, how: "browser" });
    }

    async cancelCapture(projectId: string): Promise<void> {
        const a = this.active.get(projectId);
        if (!a) return;
        await a.capture.cancel();
    }

    /** Platform shutdown: close every browser this service opened. */
    async dispose(): Promise<void> {
        await Promise.all([...this.active.values()].map((a) => a.capture.cancel().catch(() => undefined)));
    }

    // ── "Still signed in?" ─────────────────────────────────────────────────

    async check(projectId: string, account: string): Promise<SignedInVerdict & { session?: PublicSession }> {
        const s = this.store.sessionState(projectId, account);
        if (!s) throw new HttpError(404, "No sign-in is saved for this account.");
        this.refuseWithoutServerBrowser();
        const browser = await (this.opts.launch ?? ((headless) => chromium.launch({ headless })))(true);
        try {
            const v = await checkStillSignedIn(browser, s.state, s.row.checkUrl);
            if (!v.unreachable) this.store.recordCheck(projectId, account, v.signedIn, v.reason);
            return { ...v, session: this.store.publicSession(projectId, account) };
        } finally {
            await browser.close().catch(() => undefined);
        }
    }
}

function view(a: Active): CaptureView {
    return { id: a.id, account: a.account, ...a.capture.state() };
}

const sameOrigin = (a: string, b: string) => {
    try {
        return new URL(a).origin === new URL(b).origin;
    } catch {
        return false;
    }
};
const originOf = (u: string) => {
    try {
        return new URL(u).origin;
    } catch {
        return u;
    }
};

// ── what a job does before it runs ───────────────────────────────────────────

/** A script signs in by itself (it types the stored password or a one-time code, or starts from a test account's saved sign-in): it starts signed out, as before. */
export const signsInByItself = (content: string): boolean =>
    /process\.env\.TEST_[A-Z0-9_]*(PASSWORD|TOTP_SECRET|STORAGE_STATE)\b/.test(content) ||
    // Access checks open pages as a visitor and as named accounts: they must never start signed in as the project.
    content.includes("await accessAssert(");

type SavedSignIn = { state: StorageState; appUrl: string; checkUrl?: string };
/** A saved sign-in as a run carries it (RunEnv.storageState, a test account's storageState): the state, with its check page. */
const runStateOf = (s: SavedSignIn): string => JSON.stringify({ ...s.state, ...(s.checkUrl ? { checkUrl: s.checkUrl } : {}) });

/**
 * Wraps the job's executor: Playwright runs against the session's own site start signed in (scripts that sign in by themselves, code
 * tests and other sites excepted), test accounts signed in by hand carry their saved sign-in to the checks that sign in as them, and
 * email steps are answered from the project's test mailbox. Nothing changes for a project that has none of these.
 */
export class HardSignInExecutor implements ScriptExecutor {
    readonly name: string;
    readonly remote?: boolean;
    readonly keepsLanes?: boolean;

    constructor(
        private readonly inner: ScriptExecutor,
        private readonly session: SavedSignIn | undefined,
        private readonly mail: MailSource | undefined,
        /** The test accounts' saved sign-ins, by account name (checked before the run, like the project's). */
        private readonly accounts: Record<string, SavedSignIn> = {},
    ) {
        this.name = inner.name;
        if (inner.remote) this.remote = true;
        if (inner.keepsLanes) this.keepsLanes = true;
    }

    execute(adapterId: string, batch: ExecutionBatch, env: ExecutionEnv, opts: ExecutionOptions): Promise<ScriptRun[]> {
        const sessionApplies = this.session && sameOrigin(env.run.baseUrl, this.session.appUrl);
        const scripts = sessionApplies ? batch.scripts.map((s) => (s.custom || signsInByItself(s.content) ? s : { ...s, session: true })) : batch.scripts;
        let run = sessionApplies && scripts.some((s) => s.session) ? { ...env.run, storageState: runStateOf(this.session!) } : env.run;
        // A test account's saved sign-in goes only to a run of its own site (scheme, host and port).
        const roles = run.roles?.map((r) => {
            const s = this.accounts[r.name];
            return s && !r.storageState && sameOrigin(run.baseUrl, s.appUrl) ? { ...r, storageState: runStateOf(s) } : r;
        });
        if (roles) run = { ...run, roles };
        return this.inner.execute(adapterId, { ...batch, scripts }, { ...env, run }, this.mail && !this.inner.remote ? { ...opts, mail: this.mail } : opts);
    }
}

export interface JobSignIn {
    /** The run must not start: a saved sign-in no longer works (a plain sentence for the job). */
    stop?: string;
    /** For exploration: start the browser signed in and skip the form sign-in. */
    savedSession?: { storageState: StorageState; landingUrl: string };
    /** The test accounts that start from their saved sign-in in this run: account name → the saved sign-in as a run carries it. */
    accountSessions?: Record<string, string>;
}

/**
 * Before a job runs: for each saved sign-in on the job's site (the project's own account's, and each test account's),
 * check it ("Still signed in?") and either stop the job with a plain message (nothing has run, so no verdict changes) or wrap the executor
 * so its tests start signed in, and the checks that sign in as a test account start from that account's. A project with a test mailbox
 * gets email steps answered. `launch` lets tests pass their own browser launcher.
 */
export async function prepareJobSignIn(
    ctx: EngineContext,
    db: Db,
    config: Pick<Config, "dataDir" | "SECRET_KEY"> & Partial<Pick<Config, "EXECUTION_MODE">>,
    projectId: string,
    appUrl: string,
    o: { launch?: (headless: boolean) => Promise<Browser>; mailOnly?: boolean } = {},
): Promise<JobSignIn> {
    let store: SessionStore;
    let box: SecretBox;
    try {
        box = new SecretBox(config.dataDir, config.SECRET_KEY);
        store = new SessionStore(db, box);
    } catch {
        return {};
    }
    const mail = mailSourceFor(store, projectId);
    let names: string[] = [];
    try {
        names = new IdentityStore(db, box).get(projectId).map((r) => r.name);
    } catch {
        // Accounts that cannot be read are not used by the run either (job-runner.ts).
    }
    // Environment runs never use a saved sign-in, only the test mailbox.
    const accounts = o.mailOnly ? [] : [MAIN_ACCOUNT, ...names.filter((a) => a !== MAIN_ACCOUNT)];
    const usable = new Map<string, SavedSignIn>();
    const toCheck: Array<[string, SavedSignIn]> = [];
    for (const account of accounts) {
        const main = account === MAIN_ACCOUNT;
        const saved = store.sessionState(projectId, account);
        // A test account whose saved sign-in is not used signs in with its user name and password, as before.
        const instead = main ? "it starts signed out" : `the test account “${account}” signs in with its user name and password`;
        const which = main ? "The saved sign-in" : `The saved sign-in of the test account “${account}”`;
        if (!saved) {
            if (db.get("SELECT 1 AS x FROM saved_sessions WHERE project_id = ? AND account = ?", projectId, account) !== undefined)
                ctx.emit({ stage: "orchestration", kind: "sign_in_not_used", level: "warn", message: `${which} could not be read (the platform's secret key changed), so ${main ? "this run starts signed out" : instead}. Sign in again in Settings → Sign-in.` });
            continue;
        }
        if (!sameOrigin(saved.row.appUrl, appUrl)) {
            ctx.emit({ stage: "orchestration", kind: "sign_in_not_used", level: "warn", message: `${which} is for ${originOf(saved.row.appUrl)}; this run tests ${originOf(appUrl)}, so ${instead}. Sign in again for the new address in Settings → Sign-in.` });
            continue;
        }
        // The check page goes with the session, so a run can sign in again once when the session runs out meanwhile (auth/run-session.ts).
        const s: SavedSignIn = { state: saved.state, appUrl: saved.row.appUrl, checkUrl: saved.row.checkUrl };
        if (config.EXECUTION_MODE === "runners") {
            // This server opens no browser (runner-only.ts): the sign-in is not checked first. It goes to the runner as it is, and a test that finds it expired fails and says so.
            ctx.emit({ stage: "orchestration", kind: "sign_in_unchecked", level: "warn", message: `${which} was not checked before the run: tests run only on runners here, and the platform opens no browser of its own. It goes to the runner with the tests.` });
            usable.set(account, s);
        } else toCheck.push([account, s]);
    }
    // A passed cookie date is not a verdict (third-party or short-lived cookies can carry it): the check below, or the runner's test, decides.
    if (toCheck.length) {
        const browser = await (o.launch ?? ((headless) => chromium.launch({ headless })))(true);
        try {
            for (const [account, s] of toCheck) {
                const v = await checkStillSignedIn(browser, s.state, s.checkUrl ?? s.appUrl);
                if (v.unreachable) {
                    // The application could not be opened: the run goes ahead and its tests say what is wrong; the session is not blamed.
                    ctx.emit({ stage: "orchestration", kind: "sign_in_unchecked", level: "warn", message: `${account === MAIN_ACCOUNT ? "The saved sign-in" : `The saved sign-in of the test account “${account}”`} could not be checked: ${v.reason}` });
                } else {
                    store.recordCheck(projectId, account, v.signedIn, v.reason);
                    if (!v.signedIn) return { stop: signInAgainMessage(account, v.reason) };
                    ctx.emit({
                        stage: "orchestration",
                        kind: "sign_in_saved_session",
                        message: account === MAIN_ACCOUNT ? "Tests start signed in with the saved sign-in (tests that sign in by themselves start signed out)." : `The checks that sign in as the test account “${account}” start from its saved sign-in.`,
                    });
                }
                usable.set(account, s);
            }
        } finally {
            await browser.close().catch(() => undefined);
        }
    }
    const session = usable.get(MAIN_ACCOUNT);
    usable.delete(MAIN_ACCOUNT);
    const others = Object.fromEntries(usable);
    const inner = ctx.executor ?? localExecutor;
    if (session || mail || usable.size) ctx.executor = new HardSignInExecutor(inner, session, mail, others);
    // The AI test writer may read the mailbox too (owner 2026-12-18, workflows-8), when it knows an address the mailbox receives.
    const address = mail && !inner.remote ? mailboxAddressFor(store, projectId) : undefined;
    if (mail && address) ctx.testMailbox = { source: mail, address };
    if ((session || usable.size) && inner.remote) ctx.emit({ stage: "orchestration", kind: "sign_in_runner", message: "The saved sign-in goes to the runner with the tests (encrypted like the other sign-in details)." });
    if (mail && inner.remote) ctx.emit({ stage: "orchestration", kind: "mailbox_runner", level: "warn", message: "Email steps cannot run on a runner: the test mailbox is read by the platform. Tests with an email step will fail with that message." });
    return {
        ...(session ? { savedSession: { storageState: session.state, landingUrl: session.checkUrl ?? session.appUrl } } : {}),
        ...(usable.size ? { accountSessions: Object.fromEntries([...usable].map(([a, s]) => [a, runStateOf(s)])) } : {}),
    };
}
