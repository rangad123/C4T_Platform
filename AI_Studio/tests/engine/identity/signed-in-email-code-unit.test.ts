/**
 * Owner decision 40 (r4-dec7): a signed-in speed, visual or accessibility check types the password, and a sign-in that then asks for a
 * code sent by email stops it at the code step ("Could not sign in", never a finding). So an account whose sign-in exploration or the
 * access survey saw ask for an emailed code (mechanism "email-code") gets none, and the run says why in one line; a password account is
 * planned as before. A scripted visitor browser (no Chromium): every candidate page sends a visitor to /login.
 */
import type { Browser } from "playwright";
import { describe, expect, it } from "vitest";
import type { EngineContext } from "../../../src/engine/context.js";
import type { Reach } from "../../../src/engine/identity/access.js";
import { planSignedIn, projectAccount, signedInPageSteps } from "../../../src/engine/identity/signed-in.js";
import type { AppModel, PageModel, PageType } from "../../../src/engine/understanding/app-model.js";

const ORIGIN = "http://shop.test";
const pm = (p: string, title: string, type: PageType): PageModel => ({ url: ORIGIN + p, path: p, title, type, depth: 1, status: 200, headings: [title], forms: [], components: [], links: [], aria: "", text: "", apiCalls: [], revealed: [], consoleErrors: [] }) as PageModel;
const model = {
    url: ORIGIN + "/",
    origin: ORIGIN,
    siteType: "unknown",
    purpose: "",
    features: [],
    pages: [pm("/dashboard", "Dashboard", "dashboard"), pm("/account", "Your account", "account")],
    navigation: [],
    apis: [],
    authentication: { required: true, loginPath: "/login", mechanisms: ["form"], loggedIn: true },
    journeys: [],
    externalDependencies: [],
    documentedTestCases: [],
    stats: { pagesVisited: 2, pagesSkipped: 0, apisFound: 0, durationMs: 0 },
} as unknown as AppModel;

/** A visitor's browser: /login shows the sign-in form; every other page sends the visitor there. */
const browser = {
    newContext: async () => ({
        newPage: async () => {
            let at = `${ORIGIN}/`;
            return {
                goto: async (u: string) => ((at = new URL(u).pathname === "/login" ? u : `${ORIGIN}/login`), { status: () => 200 }),
                waitForLoadState: async () => undefined,
                url: () => at,
                evaluate: async () => ({ pw: { id: "", name: "password" }, user: { id: "", name: "email" }, inForm: true, submitName: "Sign in" }),
                locator: () => ({ count: async () => 1, innerText: async () => "Sign in" }),
            };
        },
        close: async () => undefined,
    }),
} as unknown as Browser;

const pages = [
    { path: "/dashboard", heading: "Dashboard" },
    { path: "/account", heading: "Your account" },
];
const roles = [
    { name: "admin", username: "admin@shop.test", password: "pw-admin" },
    { name: "member", username: "member@shop.test", password: "pw-member" },
];
const plan = async (defaultMechanisms: string[], reach: Reach[]) => {
    const events: Array<{ kind: string; level?: string; message: string }> = [];
    const ctx = { emit: (e: { kind: string; level?: string; message: string }) => void events.push(e) } as unknown as EngineContext;
    const p = await planSignedIn(ctx, browser, { model, defaultAccount: projectAccount(defaultMechanisms), roles, reach });
    return { p: p!, skipped: events.filter((e) => e.kind === "signed_in_skipped") };
};

describe("signed-in checks for an account that signs in with an emailed code (owner decision 40)", () => {
    it("are skipped for such accounts, with one notice that says why and what to do; the other accounts keep theirs", async () => {
        const { p, skipped } = await plan(["form", "email-code", "session-cookie"], [
            { who: "admin", emailCode: true, pages },
            { who: "member", pages },
        ]);
        expect(p.accounts.map((a) => a.account.who)).toEqual(["member"]);
        // The pages a visitor cannot open are still known, so the visitor checks still leave them out.
        expect([...p.gated].sort()).toEqual(["/account", "/dashboard"]);
        expect(skipped).toHaveLength(1);
        expect(skipped[0]).toMatchObject({ level: "warn" });
        expect(skipped[0]!.message).toBe(
            "Signed-in speed, visual and accessibility checks were skipped for the default account and the test account “admin”: the sign-in asks for a code sent by email, which these checks cannot type. To include them, sign in by hand in Settings → Sign-in (“Signed in by hand” under the account).",
        );
    });

    it("a password account (and one with an authenticator) is planned as before, with no notice", async () => {
        const { p, skipped } = await plan(["form", "session-cookie"], [{ who: "admin", needsCode: true, pages }]);
        expect(p.accounts.map((a) => [a.account.who, a.account.needsCode])).toEqual([
            ["the default account", false],
            ["admin", true],
        ]);
        expect(p.accounts[0]!.pages.map((x) => x.path).sort()).toEqual(["/account", "/dashboard"]);
        expect(skipped).toEqual([]);
    });

    it("the project's account explored with its saved sign-in starts its checks from it: no password or code is typed", () => {
        const account = projectAccount(["saved-session"]);
        expect(account).toMatchObject({ who: "the default account", needsCode: false, savedSignIn: true });
        expect(account.emailCode).toBeUndefined();
        const form = { path: "/login", userCss: 'input[name="email"]:visible', passwordCss: 'input[name="password"]:visible' };
        expect(JSON.stringify(signedInPageSteps(account, form, "/dashboard", []))).not.toMatch(/credentials/);
        expect(projectAccount(["form", "totp", "session-cookie"])).toEqual({ role: null, who: "the default account", needsCode: true });
    });
});
