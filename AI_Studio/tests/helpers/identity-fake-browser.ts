/**
 * A scripted browser for the access-check helper in the generated script (ACCESS_HELPER_SOURCE): every new context is its own signed-in
 * state, the sign-in form accepts any account whose TEST_<NAME>_USERNAME is set, visiting a page makes the app's own API call for the
 * signed-in account (with its own token, when the account has one), and API answers come from `answer`.
 */
import { createHmac } from "node:crypto";
import * as riskyFs from "node:fs";
import { ACCESS_HELPER_SOURCE } from "../../src/engine/identity/access.js";
import { RUN_ADDRESS_HELPER_SOURCE } from "../../src/engine/spec/run-address.js";

/** The scripts' own guardedContext (spec/run-address.ts), with the proxy the run's config gives the test's page (none by default). */
export const scriptGuardedContext = (proxy?: { server: string; bypass?: string }) =>
    new Function("test", `${RUN_ADDRESS_HELPER_SOURCE}\nreturn guardedContext;`)({ info: () => ({ project: { use: proxy ? { proxy } : {} } }) }) as (browser: unknown, options?: object) => Promise<unknown>;

// A normal project's script: HTTPS errors are not ignored (IGNORE_HTTPS_ERRORS, as the generators declare it).
export const accessHelper = new Function("totpCode", "createHmac", "IGNORE_HTTPS_ERRORS", "riskyFs", "guardedContext", `${ACCESS_HELPER_SOURCE}\nreturn { accessAssert };`)(() => "000000", createHmac, false, riskyFs, scriptGuardedContext()) as {
    accessAssert: (page: unknown, base: string, spec: string) => Promise<void>;
};

export interface FakeCall {
    who: string;
    url: string;
    headers: Record<string, string>;
    method?: string;
    data?: unknown;
}
export type FakeAnswer = { status: number; body: string } | null;

export function fakeBrowser(opts: {
    answer: (call: FakeCall) => FakeAnswer;
    ownCall?: (who: string) => { url: string; headers?: Record<string, string> } | undefined;
    noBrowser?: boolean;
    /** The context's cookies for who is signed in in it. */
    cookies?: (who: string) => Array<{ name: string; value: string; domain: string; path: string; httpOnly?: boolean; secure?: boolean; sameSite?: string }>;
    /** Who a context opened with a saved sign-in (its storageState file) is signed in as. */
    savedAs?: (storageState: string) => string;
    /**
     * Who a fresh context given another context's cookies (addCookies) is, before and after a sign-out (POST). Default: the cookies'
     * account until the sign-out, then nobody (the server ended the session).
     */
    replay?: (owner: string, signedOut: boolean) => string;
}) {
    const calls: FakeCall[] = [];
    const owners = new WeakMap<object, string>();
    let signedOut = false;
    let contexts = 0;
    const options: Array<Record<string, unknown>> = [];
    const newContext = async (o: Record<string, unknown>) => {
        contexts++;
        options.push(o);
        const state = { typed: "", who: (typeof o.storageState === "string" && opts.savedAs?.(o.storageState)) || "anonymous" };
        let listener: ((r: unknown) => void) | undefined;
        // Signing in loads the app, which makes its own API call for the account.
        const signIn = () => {
            state.who = state.typed.split("@")[0] || "anonymous";
            const own = state.who === "anonymous" ? undefined : opts.ownCall?.(state.who);
            if (own) listener?.({ url: () => own.url, headers: () => own.headers ?? {} });
        };
        const loc = (sel: string): Record<string, unknown> => {
            const self: Record<string, unknown> = {
                count: async () => (/one-time-code/.test(sel) ? 0 : /password/.test(sel) ? (state.who === "anonymous" ? 1 : 0) : 1),
                first: () => self,
                or: () => self,
                locator: (s: string) => loc(`${sel} ${s}`),
                getByRole: (role: string) => loc(`${sel} role=${role}`),
                isVisible: async () => false,
                innerText: async () => "",
                allInnerTexts: async () => [],
                fill: async (v: string) => {
                    if (/type=email/.test(sel)) state.typed = v;
                },
                click: async () => signIn(),
                press: async () => signIn(),
            };
            return self;
        };
        // The page is where it was last sent (the sign-in helper types a password only on the application's own address).
        let at = "http://app.test/";
        const page = {
            goto: async (url: string) => {
                at = url;
                const own = state.who === "anonymous" ? undefined : opts.ownCall?.(state.who);
                if (own) listener?.({ url: () => own.url, headers: () => own.headers ?? {} });
                return null;
            },
            waitForLoadState: async () => undefined,
            waitForTimeout: async () => undefined,
            locator: (s: string) => loc(s),
            getByRole: () => loc("role"),
            url: () => at,
            title: async () => "",
            on: (_: string, f: (r: unknown) => void) => void (listener = f),
            off: () => undefined,
            close: async () => undefined,
        };
        return {
            newPage: async () => page,
            close: async () => undefined,
            cookies: async () => {
                const list = opts.cookies?.(state.who) ?? [];
                owners.set(list, state.who);
                return list;
            },
            addCookies: async (list: object) => {
                const owner = owners.get(list) ?? "anonymous";
                state.who = opts.replay ? opts.replay(owner, signedOut) : signedOut ? "anonymous" : owner;
            },
            request: {
                post: async () => {
                    signedOut = true;
                    return { status: () => 200 };
                },
                get: async (url: string, o: { headers: Record<string, string> }) => {
                    const call = { who: state.who, url, headers: o.headers };
                    calls.push(call);
                    const a = opts.answer(call);
                    if (!a) throw new Error("unreachable");
                    return { status: () => a.status, text: async () => a.body };
                },
                fetch: async (url: string, o: { method: string; data?: unknown }) => {
                    const call = { who: state.who, url, headers: {}, method: o.method, data: o.data };
                    calls.push(call);
                    const a = opts.answer(call);
                    if (!a) throw new Error("unreachable");
                    return { status: () => a.status, text: async () => a.body };
                },
            },
        };
    };
    const page = {
        context: () => ({
            browser: () => (opts.noBrowser ? null : { newContext }),
        }),
    };
    return { page, calls, contexts: () => contexts, options };
}

/** Sign-in details for the named test accounts (the script reads TEST_<NAME>_USERNAME / _PASSWORD). */
export function setAccounts(names: string[]): void {
    for (const n of names) {
        process.env[`TEST_${n.toUpperCase()}_USERNAME`] = `${n}@example.test`;
        process.env[`TEST_${n.toUpperCase()}_PASSWORD`] = `pw-${n}`;
    }
}
