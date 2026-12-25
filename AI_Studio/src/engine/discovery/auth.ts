/**
 * Signing in before discovery, unattended: find the sign-in form (on the page, behind a "Log in" link, or at a usual
 * address), fill in the project's credentials, pass a one-time-code step when there is one, and decide whether it worked.
 * No model is involved: the form is found from its password field.
 */
import type { Locator, Page, Request } from "playwright";
import { activityLine } from "../frames/activity.js";
import type { FrameSink } from "../frames/sink.js";
import { secondsLeft, totp } from "../identity/totp.js";
import { settle, type BrowserSession } from "./browser.js";
import { routePath } from "./network.js";
import { captchaMessage, detectCaptcha } from "../auth/captcha.js";
import { SIGN_IN_PATH } from "../auth/storage-state.js";
import { readEmail } from "../auth/mail-rpc.js";
import type { MailMessage, MailSource } from "../auth/mail.js";

export interface Credentials {
    username: string;
    password: string;
    /** Authenticator-app secret (base32). Lets the login pass a one-time-code step. */
    totpSecret?: string;
    /**
     * The project's IMAP test mailbox (EngineContext.testMailbox): without an authenticator secret, a code step reads the code from the
     * newest email to `username` that arrived after this sign-in started, as the email step does.
     */
    mailbox?: MailSource;
}

export interface LoginResult {
    ok: boolean;
    error?: string;
    loginPath?: string;
    /** Where a successful login landed (e.g. /inventory.html). Often the real entry point of the app. */
    landingUrl?: string;
    mechanisms: string[];
    /** With LoginOptions.loginPath: signed in there ("used"), no sign-in form there ("not-found"), or the sign-in failed there ("failed"). */
    remembered?: "used" | "not-found" | "failed";
}

/** Links or buttons that lead to the sign-in form, in the order tried: "Log in" / "Sign in", then "My account" ("Create account" opens the sign-up form). */
const TO_SIGN_IN = [/(log|sign)\s?in/i, /^(?!.*\b(create|register|sign\s?up|new|open)\b).*\baccount\b/i];
/** The first step of a two-step sign-in (the name first, the password on the next page or after "Next"): its field and its button. */
const NAME_FIRST_FIELD = 'input[autocomplete~="username" i]:visible';
const NAME_FIRST_ON_SIGN_IN_PAGE = 'input[type=email]:visible, input[name="identifier" i]:visible, input[name="username" i]:visible, input[name="login" i]:visible, input[name="email" i]:visible';
const NEXT_STEP = /^\s*(next|continue|(log|sign)\s?in)\b/i;
/** The button that sends the form, when it is not a submit button. */
const SEND_FORM = /(log|sign)\s?in|submit|continue|enter/i;
/** Text only a signed-in person sees. */
const SIGNED_IN_TEXT = /(log|sign)\s?out|my account|dashboard|profile|welcome/i;
/** Usual addresses of a sign-in page, tried when the start page has neither the form nor a link to it. */
const SIGN_IN_PATHS = ["/login", "/signin", "/sign-in", "/auth/login", "/account/login", "/users/sign_in"];

/** An input that asks for a one-time code (autocomplete hint, or a name / id / placeholder that says so). */
const OTP_FIELD =
    'input[autocomplete="one-time-code"]:visible, input[name*="otp" i]:visible, input[name*="totp" i]:visible, input[name*="2fa" i]:visible, input[name*="mfa" i]:visible, input[name*="verif" i]:visible, input[name="code" i]:visible, input[id*="otp" i]:visible, input[id*="code" i]:visible, input[placeholder*="code" i]:visible';

export const NO_CODE =
    "The login asks for a one-time code, but this project has no authenticator secret (TOTP), and no IMAP test mailbox to read an emailed code from. Add the authenticator secret, or sign in once yourself in Settings → Sign-in (“Signed in by hand”).";
const IS_ADDRESS = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * The code a one-time-code step asks for: the authenticator's (never one about to expire: the next window instead), else the newest email
 * to the account's address since `since` in the project's IMAP test mailbox, read with the email step's rules (../auth/mail-rpc.ts).
 */
export async function oneTimeCode(creds: Credentials, since: number, origin: string): Promise<{ code: string; how: "totp" | "email-code" } | { error: string }> {
    if (creds.totpSecret) {
        if (secondsLeft() < 3) await new Promise((r) => setTimeout(r, secondsLeft() * 1000 + 150));
        try {
            return { code: totp(creds.totpSecret), how: "totp" };
        } catch (e) {
            return { error: e instanceof Error ? e.message : String(e) };
        }
    }
    const mailbox = creds.mailbox;
    if (!mailbox || !IS_ADDRESS.test(creds.username.trim())) return { error: NO_CODE };
    // The mailbox allows for its server's clock, so a code an earlier sign-in of this account just used can still be the newest email.
    let read: MailMessage | undefined;
    const unused: MailSource = async (q) => {
        const m = await mailbox(q);
        read = m && !usedCodeMail.has(mailKey(m)) ? m : undefined;
        return read;
    };
    const r = await readEmail(unused, { to: creds.username.trim(), use: "code", since, origin });
    if (!r.ok) return { error: `The login asks for a one-time code, and the emailed code could not be read: ${r.error}` };
    if (usedCodeMail.size > 200) usedCodeMail.clear();
    if (read) usedCodeMail.add(mailKey(read));
    return { code: r.value, how: "email-code" };
}

const usedCodeMail = new Set<string>();
const mailKey = (m: MailMessage) => `${m.to.join(",")}|${m.receivedAt}|${m.subject}`;

/** If the app now asks for a one-time code, enter it (oneTimeCode). `how` is undefined when no code was asked for. */
async function passOneTimeCode(page: Page, creds: Credentials, since: number): Promise<{ how?: "totp" | "email-code"; error?: string }> {
    // A password field still on screen means this is (still) the login form, not a second step.
    if ((await hasPasswordField(page)) || !(await page.locator(OTP_FIELD).first().count())) return {};
    const got = await oneTimeCode(creds, since, new URL(page.url()).origin);
    if ("error" in got) return { how: creds.totpSecret ? "totp" : "email-code", error: got.error };
    const field = page.locator(OTP_FIELD).first();
    await field.fill(got.code);
    const form = field.locator("xpath=ancestor::form[1]");
    const root = (await form.count()) > 0 ? form : page;
    const submit = root.locator("button[type=submit]:visible, input[type=submit]:visible").or(root.getByRole("button", { name: /verify|confirm|continue|submit|log\s?in|sign\s?in/i })).first();
    const beforeCode = page.url();
    const sent = watchSubmit(page);
    if (await submit.count()) await submit.click({ timeout: 5_000 }).catch(() => undefined);
    else await field.press("Enter");
    await sent.outcome(beforeCode, async () => (await page.locator(OTP_FIELD).first().count()) > 0);
    // Still being asked: the code was not accepted.
    if (await page.locator(OTP_FIELD).first().count())
        return { how: got.how, error: got.how === "totp" ? "The one-time code was not accepted. Check that the authenticator secret belongs to this account and that this computer's clock is correct." : "The one-time code from the newest email to this account was not accepted." };
    return { how: got.how };
}

/**
 * Wait for what sending a sign-in form (or a code step) led to, instead of judging the page right after the click: a form sent by a
 * script (fetch, then `location.href`) has not navigated yet when the click returns, and the already-loaded page gives `settle()` nothing
 * to wait for. `watchSubmit` starts listening before the click (the request may be answered during it); `outcome` then waits until the
 * form is gone, the address changed, or the page has been quiet for a second after its last request (a wrong password shown in place, so
 * a failure is not held for the whole deadline). A main-frame navigation that has started is always waited for. Bounded by `deadlineMs`.
 * Only waits: it clicks, types and sends nothing.
 */
function watchSubmit(page: Page) {
    let pending = 0;
    let lastActivity = Date.now();
    /** Main-frame navigation requests not answered yet (a redirect's hops each count until answered). */
    const navigations = new Set<unknown>();
    const isMainNavigation = (r: { isNavigationRequest(): boolean; frame(): unknown }): boolean => {
        try {
            return r.isNavigationRequest() && r.frame() === page.mainFrame();
        } catch {
            return false; // a request without a frame (a service worker's)
        }
    };
    const onRequest = (r: { isNavigationRequest(): boolean; frame(): unknown }) => {
        pending++;
        lastActivity = Date.now();
        if (isMainNavigation(r)) navigations.add(r);
    };
    const onDone = (r: unknown) => {
        pending = Math.max(0, pending - 1);
        lastActivity = Date.now();
        navigations.delete(r);
    };
    const onResponse = (resp: { request(): unknown }) => navigations.delete(resp.request());
    page.on("request", onRequest);
    page.on("response", onResponse);
    page.on("requestfinished", onDone);
    page.on("requestfailed", onDone);
    const stop = () => {
        page.off("request", onRequest);
        page.off("response", onResponse);
        page.off("requestfinished", onDone);
        page.off("requestfailed", onDone);
    };
    return {
        async outcome(preUrl: string, stillForm: () => Promise<boolean>, deadlineMs = 15_000): Promise<void> {
            const end = Date.now() + deadlineMs;
            try {
                while (Date.now() < end) {
                    if (navigations.size === 0) {
                        if (page.url() !== preUrl) break;
                        if (!(await stillForm().catch(() => true))) break;
                        if (pending === 0 && Date.now() - lastActivity >= 1_000) break;
                    }
                    await new Promise((r) => setTimeout(r, 100));
                }
            } finally {
                stop();
            }
            await settle(page, 8_000);
        },
    };
}

/** Does the current page contain a visible password field (i.e. is it a login/sign-up form)? */
export async function hasPasswordField(page: Page): Promise<boolean> {
    return (await page.locator("input[type=password]:visible").count().catch(() => 0)) > 0;
}

/** Does the page offer to sign out (a "Log out" link or button, also one in a closed menu)? Only signed in: a public page opens signed out too. */
export async function offersSignOut(page: Page): Promise<boolean> {
    const named = { name: /(log|sign)[\s-]?out\b/i, includeHidden: true };
    return (await page.getByRole("link", named).or(page.getByRole("button", named)).or(page.getByRole("menuitem", named)).count().catch(() => 0)) > 0;
}

/**
 * The first step of a two-step sign-in on the page now open: a field for the user name (by its autocomplete hint, or an email or name
 * field on a sign-in address) with a "Next", "Continue" or "Sign in" button beside it, and no password field yet. A profile form ("Save")
 * or a newsletter box on another page is not one.
 */
async function nameFirstStep(page: Page): Promise<{ field: Locator; next: Locator } | undefined> {
    if (await hasPasswordField(page)) return undefined;
    const onSignInPage = SIGN_IN_PATH.test(routePath(page.url()));
    const field = page.locator(onSignInPage ? `${NAME_FIRST_FIELD}, ${NAME_FIRST_ON_SIGN_IN_PAGE}` : NAME_FIRST_FIELD).first();
    if (!(await field.count().catch(() => 0))) return undefined;
    const form = field.locator("xpath=ancestor::form[1]");
    const root = (await form.count()) > 0 ? form : page;
    const next = root.getByRole("button", { name: NEXT_STEP }).filter({ visible: true }).first();
    return (await next.count().catch(() => 0)) ? { field, next } : undefined;
}

/** Is a sign-in form (or its first, name-only step) on the page now open? */
const signInShowing = async (page: Page): Promise<boolean> => (await hasPasswordField(page)) || !!(await nameFirstStep(page));

async function navigateToLogin(page: Page, startUrl: string): Promise<boolean> {
    if (await signInShowing(page)) return true;
    for (const name of TO_SIGN_IN) {
        const way = page.getByRole("link", { name }).or(page.getByRole("button", { name })).first();
        if (!(await way.isVisible().catch(() => false))) continue;
        await way.click({ timeout: 5_000 }).catch(() => undefined);
        // A sign-in form a script shows after the click (a client-side route, a dialog) needs a moment to appear.
        await page.locator("input[type=password]:visible").first().waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
        await settle(page);
        if (await signInShowing(page)) return true;
        break;
    }
    for (const path of SIGN_IN_PATHS) {
        // On the application's own site: a click that went elsewhere (refused by the session) leaves the page on an error page.
        const res = await page.goto(new URL(path, startUrl).toString(), { waitUntil: "domcontentloaded" }).catch(() => null);
        if (res && res.status() < 400) {
            await settle(page);
            if (await signInShowing(page)) return true;
        }
    }
    return false;
}

export interface LoginOptions {
    /**
     * Reuse earlier runs: the sign-in page the last exploration found. It is opened first; the form is still filled and the result still
     * checked. No sign-in form there, or the sign-in failed there while the usual search finds another page: the usual search is used.
     */
    loginPath?: string;
}

/**
 * The sign-in, and the site it went to when that was another one (single sign-on): the session refuses to open other sites (browser.ts), so
 * such a sign-in cannot be typed into, and the reason says so and where to go instead, rather than "No login form found" or an error
 * thrown at the start page.
 */
export async function login(session: BrowserSession, startUrl: string, creds: Credentials, frames?: FrameSink, opts: LoginOptions = {}): Promise<LoginResult> {
    const { page } = session;
    let elsewhere: string | undefined;
    const refused = (r: Request) => {
        try {
            if (!elsewhere && r.isNavigationRequest() && r.frame() === page.mainFrame() && /BLOCKED_BY_CLIENT/.test(r.failure()?.errorText ?? "")) elsewhere = new URL(r.url()).host;
        } catch {
            /* a request without a frame: not the page's own navigation */
        }
    };
    page.on("requestfailed", refused);
    try {
        const r = await signInFrom(page, startUrl, creds, frames, opts);
        // A form on the app's own site was reached and refused the sign-in: that is the answer, not the other site a link led to first.
        return r.ok || !elsewhere || r.loginPath || r.mechanisms.includes("other-site") ? r : { ...r, error: otherSite(elsewhere), mechanisms: [...r.mechanisms, "other-site"] };
    } finally {
        page.off("requestfailed", refused);
    }
}

async function signInFrom(page: Page, startUrl: string, creds: Credentials, frames: FrameSink | undefined, opts: LoginOptions): Promise<LoginResult> {
    let remembered: LoginResult["remembered"];
    if (opts.loginPath) {
        const res = await page.goto(new URL(opts.loginPath, startUrl).toString(), { waitUntil: "domcontentloaded" }).catch(() => null);
        await settle(page);
        if (res && res.status() < 400 && (await signInShowing(page))) {
            const r = await signInHere(page, creds, frames, startUrl);
            if (r.ok) return { ...r, remembered: "used" };
            remembered = "failed";
            // The usual search, and a second try only on another page (the same form twice would only fail twice).
            const other = await findSignIn(page, startUrl);
            if (!other.ok || routePath(page.url()) === r.loginPath) return { ...r, remembered };
            return { ...(await signInHere(page, creds, frames, startUrl)), remembered };
        }
        remembered = "not-found";
    }
    const found = await findSignIn(page, startUrl);
    if (!found.ok) return { ...found.result, ...(remembered ? { remembered } : {}) };
    return { ...(await signInHere(page, creds, frames, startUrl)), ...(remembered ? { remembered } : {}) };
}

/** Open the start page and find the sign-in form from there (links, buttons, the usual addresses). */
async function findSignIn(page: Page, startUrl: string): Promise<{ ok: true } | { ok: false; result: LoginResult }> {
    // A start page that sends visitors to another site is refused by the session: the usual addresses are still tried.
    await page.goto(startUrl, { waitUntil: "domcontentloaded" }).catch(() => undefined);
    await settle(page);
    if (await navigateToLogin(page, startUrl)) return { ok: true };
    const captcha = await detectCaptcha(page);
    return { ok: false, result: { ok: false, error: captcha ? captchaMessage(captcha, new URL(page.url()).pathname) : "No login form found", mechanisms: captcha ? ["captcha"] : [] } };
}

/** Fill and send the sign-in form on the page now open, and check that it worked. */
const otherSite = (host: string) => `The sign-in is on another site (${host}), which exploration does not sign in to. Sign in once yourself in Settings → Sign-in (“Signed in by hand”), then explore again.`;

/**
 * Passwords go only to the application's own address: a sign-in form another site shows (a redirect the session followed, a single
 * sign-on provider) gets nothing typed into it.
 */
function offSite(page: Page, startUrl: string): LoginResult | undefined {
    const here = new URL(page.url());
    return here.origin === new URL(startUrl).origin ? undefined : { ok: false, error: otherSite(here.host), loginPath: here.pathname, mechanisms: ["form", "other-site"] };
}

async function signInHere(page: Page, creds: Credentials, frames: FrameSink | undefined, startUrl: string): Promise<LoginResult> {
    const away = offSite(page, startUrl);
    if (away) return away;
    // With its hash route or routing value: "/" alone is the home page of an app whose sign-in is at /#/login or ?route=account/login.
    const loginPath = routePath(page.url());
    // An emailed code counts only when it arrived after this sign-in started.
    const since = Date.now();
    // A captcha is never solved: the sign-in stops with a plain finding (hard sign-ins, ../auth/captcha.ts).
    const captcha = await detectCaptcha(page);
    if (captcha) return { ok: false, error: captchaMessage(captcha, loginPath), loginPath, mechanisms: ["form", "captcha"] };
    // Two steps: the user name first, then the password on the next page or shown after "Next" (the name is not typed again).
    const first = await nameFirstStep(page);
    if (first) {
        await first.field.fill(creds.username);
        const sent = watchSubmit(page);
        await first.next.click({ timeout: 5_000 }).catch(() => first.field.press("Enter").catch(() => undefined));
        await sent.outcome(page.url(), async () => !(await hasPasswordField(page)) && !!(await nameFirstStep(page)));
        await page.locator("input[type=password]:visible").first().waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
        const awayNow = offSite(page, startUrl);
        if (awayNow) return awayNow;
        if (!(await hasPasswordField(page))) return { ok: false, error: "The sign-in took the user name but did not ask for a password next", loginPath, mechanisms: ["form"] };
    }
    const preUrl = page.url();

    const pw = page.locator("input[type=password]:visible").first();
    const scope = pw.locator("xpath=ancestor::form[1]");
    const root = (await scope.count()) > 0 ? scope : page;
    const user = root
        .locator('input[type=email]:visible, input[type=text]:visible, input[type=tel]:visible, input:not([type]):visible')
        .first();

    if (!first) {
        if (!(await user.count())) return { ok: false, error: "Login form has no username/email field", loginPath, mechanisms: ["form"] };
        await user.fill(creds.username);
    }
    await pw.fill(creds.password);
    // The Explorer view (when someone watches): the form filled in; the password field is covered in the picture.
    await frames?.capture(page, { note: activityLine({ kind: "typedSignIn" }), phase: "signing-in", pagesSeen: 0 });

    const submit = root
        .locator('button[type=submit]:visible, input[type=submit]:visible')
        .or(root.getByRole("button", { name: SEND_FORM }))
        .first();
    // The outcome, not the page as it is right after the click (a script-sent form navigates later).
    const sent = watchSubmit(page);
    if (await submit.count()) await submit.click({ timeout: 5_000 }).catch(() => undefined);
    else await pw.press("Enter");
    await sent.outcome(preUrl, () => hasPasswordField(page));

    const otp = await passOneTimeCode(page, creds, since);
    if (otp.error) return { ok: false, error: otp.error, loginPath, mechanisms: ["form", otp.how!] };

    const ok = await signedIn(page, preUrl);
    await frames?.capture(page, { note: activityLine({ kind: ok ? "signedIn" : "signInFailed" }), phase: "signing-in", pagesSeen: 0 });
    return ok
        ? { ok: true, loginPath, landingUrl: page.url(), mechanisms: otp.how ? ["form", otp.how, "session-cookie"] : ["form", "session-cookie"] }
        : { ok: false, error: "Login did not succeed with the supplied credentials", loginPath, mechanisms: ["form"] };
}

/** A sign-in form on the page: a visible password field with a visible name or email field in its own form (a change-password form has none). */
async function signInFormShowing(page: Page): Promise<boolean> {
    return page
        .locator("input[type=password]:visible")
        .evaluateAll((pws) => pws.some((pw) => Array.from((pw.closest("form") ?? document.body).querySelectorAll("input")).some((i) => ["text", "email", "tel"].includes((i.getAttribute("type") ?? "text").toLowerCase()) && i.getClientRects().length > 0)))
        .catch(() => false);
}

/**
 * Did the sign-in work? Not while the form is still showing (it came back, usually with an error): on the same address any password
 * field, on another one a sign-in form (the account page the practice store opens has a change-password form, N2).
 * Otherwise yes when the app moved to another address, or shows something only a signed-in person sees.
 */
async function signedIn(page: Page, before: string): Promise<boolean> {
    if (page.url() === before ? await hasPasswordField(page) : await signInFormShowing(page)) return false;
    if (page.url() !== before) return true;
    const text = await page.locator("body").innerText().catch(() => "");
    return SIGNED_IN_TEXT.test(text);
}
