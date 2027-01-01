/**
 * Breadth-first, same-origin crawler producing PageModels.
 *
 * Each page is read as an accessibility snapshot (autospec's page representation, ./browser.ts) plus
 * its forms, links and controls (./snapshot.ts), while ./network.ts records the API calls it makes.
 * Only same-origin links are followed.
 *
 * Single-page apps: hash routes (#/inbox, #!/item/3) count as distinct pages; URL changes made by the
 * app itself (redirects, history.pushState after a click) are captured from `framenavigated`; a few
 * href-less navigation controls are probed by clicking; and a client-side route that 404s when loaded
 * directly is reached again by replaying the click from the page it was found on.
 *
 * Safety: never follows or clicks destructive-looking links/controls (logout, delete, pay...).
 */
import { createHash } from "node:crypto";
import type { ElementHandle, Frame, Page, Route, WebSocket } from "playwright";
import type { EngineContext } from "../context.js";
import { throwIfAborted } from "../context.js";
import { activityLine } from "../frames/activity.js";
import type { ComponentModel, FormFieldModel, FormModel, PageModel, PageType, NavigationEdge } from "../understanding/app-model.js";
import { ariaSnapshot, BrowserSession, settle } from "./browser.js";
import { hasPasswordField, offersSignOut } from "./auth.js";
import { pageKey, ROUTE_PARAM, routeHash, routePath, routeValue, type NetworkInterceptor } from "./network.js";
import { captureSnapshot, FORMLESS_ATTR, FORMLESS_ID, mergeStructures, readStructures, tagFormless, type FormSnapshot, type PageStructures } from "./snapshot.js";
import { FRAME_READ_LIMITS, readFrameElements } from "../web/frame-elements.js";
import { watchUncaughtErrors } from "../health/checks.js";
import { captchaMessage, detectCaptcha, type CaptchaKind } from "../auth/captcha.js";
import { SIGN_IN_PATH } from "../auth/storage-state.js";
import type { CrawlTransition } from "../screenmap/map.js";
import { redactText } from "../../shared/redact-text.js";
import { clearProbes, probesOf, type PageProbes, type ProbeReuse } from "../memory/probe-reuse.js";
import type { Thumbnailer } from "./thumbnails.js";

export interface CrawlOptions {
    startUrl: string;
    maxPages: number;
    maxDepth: number;
    /** Max pages sharing the same URL pattern (e.g. /product/{id}) so catalogues don't eat the budget. */
    maxPerPattern: number;
    /** Keeps a covered thumbnail of each page it opens (thumbnails.ts); absent: none is taken. */
    thumbnails?: Thumbnailer;
    /** Path prefixes to restrict the crawl to (testing scope). */
    includePaths?: string[];
    /**
     * Extra starting points, e.g. where login landed. Apps that keep showing the login form at "/"
     * even when signed in (and never link to the app from it) are otherwise unreachable.
     */
    seedUrls?: string[];
    /**
     * Sign in again (the crawl was signed in). Called when a page lands on the sign-in form or answers 401 and `signedInUrl` no longer
     * opens signed in (the session really ended), at most MAX_RENEWALS times; resolves true when signed in again.
     */
    relogin?: () => Promise<boolean>;
    /**
     * A page the sign-in opened (where it landed). A page the account may not open can show the sign-in form while the session still
     * works (Django's staff pages): when this page still opens without the sign-in form and offers to sign out, the session is not
     * renewed for it.
     */
    signedInUrl?: string;
    /** A "never ..." note for the project refuses this control or link (memory/notes.ts refusedBy). */
    refuse?: Refuse;
    /**
     * Read each page's field constraints, dialogs, menus and tables, and mark the page `discovery: 2` (default on). Off, the crawl
     * returns what older runners send.
     */
    pageUnderstanding?: boolean;
    /**
     * Reuse earlier runs (memory/probe-reuse.ts): start from the pages the last exploration knew, and take the probe results of a page
     * that has not changed since instead of probing it again (with spot checks). Only with page understanding on.
     */
    known?: ProbeReuse;
}

type Refuse = (c: { name?: string; url: string }) => unknown;

export interface CrawlResult {
    pages: PageModel[];
    navigation: NavigationEdge[];
    /** Every same-origin link and navigation control seen on a visited page (the screen map, ../screenmap/map.ts). */
    transitions: CrawlTransition[];
    skipped: number;
    /** The session ended and could not be renewed: what was found after that was found signed out (the reason, in words). */
    signedOut?: string;
}

/** Times a crawl signs in again after its session ended (a session that keeps ending is not chased for the whole crawl). */
const MAX_RENEWALS = 3;

const ASSET_EXT = /\.(png|jpe?g|gif|svg|webp|ico|css|js|mjs|map|woff2?|ttf|eot|pdf|zip|gz|tar|mp4|webm|mp3|xml|json|txt|csv|xlsx?|docx?)(\?|$)/i;
// Links the crawler never opens. Looser than UNSAFE_GET (security probes) on purpose: delete, remove and destroy as the
// action only (/admin/removed-users and /deleted-items are lists, /items/3/delete, /deleteUser and /deleteDraft are not: "d", "s" or "ed" lets
// the word through only when no letter follows, as the `i` flag also reads the D of deleteDraft as a d), and a purchase list (/purchases)
// is only read; checkout/confirm is what buys. Sign-out words count only at the start of a part of the address (/catalog-outdoor is a
// page) or after a lower-case letter as a capital (/doLogout), /users/deactivated is a list like /deleted-items, and /pay/history and
// /pay-slips are payroll lists while /pay-now and /pay-invoice/3 pay. Every sign-out address UNSAFE_GET knows stays refused.
const DANGEROUS_WORD =
    /(?:^|[/_.?=&-])(?:log[-_]?out|sign[-_]?out|signoff)|(delete|remove|destroy)(?!(?:d|s|ed)(?![a-z]))|unsubscribe|deactivate(?!(?:d|s)(?![a-z]))|cancel-account|\/pay(?!\w)(?![-_/]?(?:history|slips?)(?![\w-]))|checkout\/confirm|(?:^|[/_.-])(?:log[-_]?off|sign[-_]off|end[-_]?session|clear)(?:[/_.?;-]|$)/i;
const CAMEL_SIGN_OUT = /[a-z](?:Log|Sign)[-_]?[Oo](?:ut|ff)(?![a-z])/;
export const DANGEROUS = { test: (s: string) => DANGEROUS_WORD.test(s) || CAMEL_SIGN_OUT.test(s) };

/**
 * Is a path under one of the "test only these paths" prefixes? The crawl drops the trailing slash from every address, so the section
 * "/docs/" must take its own page /docs too.
 */
export function inIncludedPaths(pathname: string, prefixes: readonly string[]): boolean {
    return prefixes.some((p) => pathname.startsWith(p) || (p.length > 1 && p.endsWith("/") && pathname === p.slice(0, -1)));
}

/** Back to the page a click left: the previous history entry, else the page's address opened again. */
async function backTo(page: Page, pageUrl: string): Promise<void> {
    await page.goBack({ waitUntil: "domcontentloaded" }).catch(() => undefined);
    if (page.url() !== pageUrl) await page.goto(pageUrl, { waitUntil: "domcontentloaded" }).catch(() => undefined);
    await settle(page, 2_000);
}

const TRACKING_PARAM = /^(utm_\w+|gclid|gbraid|wbraid|fbclid|msclkid|dclid|yclid|mc_cid|mc_eid|_ga|_gl|_hsenc|_hsmi)$/i;

export function normalizeUrl(raw: string, base: string): string | null {
    try {
        const u = new URL(raw, base);
        if (!/^https?:$/.test(u.protocol)) return null;
        // Hash routes are separate views in hash-routed SPAs; in-page anchors are the same page.
        u.hash = routeHash(u.hash);
        if (u.pathname.length > 1 && u.pathname.endsWith("/")) u.pathname = u.pathname.slice(0, -1);
        // Campaign and click tags name where a visitor came from, not a page: /pricing?utm_source=nav is /pricing (else each copy is read again).
        // The query text is kept as written (searchParams would rewrite ?route=account/order as account%2Forder).
        const pairs = u.search.slice(1).split("&").filter(Boolean);
        const kept = pairs.filter((pair) => !TRACKING_PARAM.test(pair.split("=")[0]!));
        if (kept.length < pairs.length) u.search = kept.length ? `?${kept.join("&")}` : "";
        return u.toString();
    } catch {
        return null;
    }
}

const idSegment = (s: string) => (/^\d+$/.test(s) || /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(s) || /^[0-9a-f]{24}$/i.test(s) ? "{id}" : s);

/**
 * Pattern key: numeric/uuid path (and hash-route) segments → {id}; query reduced to param names, except a routing parameter keeps its
 * value (?page=orders and ?page=users are two pages; ?page=2 and ?page=3 are one list).
 */
export function urlPattern(url: string): string {
    const u = new URL(url);
    const path = u.pathname.split("/").map(idSegment).join("/");
    const params = [...u.searchParams.keys()]
        .sort()
        .map((k) => {
            const v = u.searchParams.get(k) ?? "";
            return ROUTE_PARAM.test(k) && v && routeValue(v) ? `${k}=${v.split("/").map(idSegment).join("/")}` : k;
        })
        .join("&");
    const route = routeHash(u.hash).split("?")[0]!.split("/").map(idSegment).join("/");
    return `${path}${params ? "?" + params : ""}${route}`;
}

/** urlPattern of a path ("/orders/42"); the path itself when it is not an address. */
export const urlPatternOf = (path: string): string => {
    try {
        return urlPattern(new URL(path, "http://app.invalid").toString());
    } catch {
        return path;
    }
};

/**
 * A second pattern key for slug addresses (/blog/how-to-test, /product/blue-cotton-shirt): the parent with `{slug}` when the last path
 * segment has a hyphen and the parent is not the root, so a catalogue or blog of slugs shares one cap. Undefined for any other address.
 */
export function slugPattern(url: string): string | undefined {
    const segments = new URL(url).pathname.split("/").filter(Boolean);
    const last = segments.pop();
    return last?.includes("-") && segments.length ? `/${segments.map(idSegment).join("/")}/{slug}` : undefined;
}

/**
 * Whether a response is really an error page. The HTTP status alone is not enough: single-page apps on
 * static hosts are often served through the host's 404 fallback (saucedemo.com serves its working
 * product page with status 404), so a 4xx/5xx counts only if the content also looks like an error.
 */
export function looksLikeErrorPage(status: number, text: string, controlCount: number, saysNotFound = false): boolean {
    if (status < 400) return false;
    // A 404 page inside the site's full layout: its menus give it controls, and their text comes before the message.
    return saysNotFound || controlCount < 4 || /\b404\b|not found|forbidden|unauthori[sz]ed|internal server error|bad request|service unavailable/i.test(text.slice(0, 800));
}

/** The page's title or first main heading says it is missing ("404", "Page not found"): the words the health check reads (health/checks.ts healthSoftNotFound). */
async function saysNotFound(page: Page): Promise<boolean> {
    const h1 = await page.evaluate(() => document.querySelector("h1")?.textContent ?? "").catch(() => "");
    return /\b404\b|not found/i.test(`${await page.title().catch(() => "")} ${h1}`);
}

/**
 * Does the site show its "not found" page, answered below 400, at an address it cannot have? Opened in a tab of its own, closed after: an
 * address like `like` (a made-up hash route for a hash-routed page, else a made-up path). Only then is a page that says "not found" one.
 */
async function missingSaysNotFound(session: BrowserSession, like: string): Promise<boolean> {
    const u = new URL(like);
    const name = `aitp-missing-${Math.random().toString(36).slice(2, 10)}`;
    const missing = routeHash(u.hash) ? `${u.origin}${u.pathname}#/${name}` : `${u.origin}/${name}`;
    const tab = await session.context.newPage().catch(() => undefined);
    if (!tab) return false;
    try {
        const res = await tab.goto(missing, { waitUntil: "domcontentloaded", timeout: 15_000 });
        if (!res || res.status() >= 400) return false;
        await settle(tab, 3_000);
        return await saysNotFound(tab);
    } catch {
        return false;
    } finally {
        await tab.close().catch(() => undefined);
    }
}

/** Addresses showing one document after which the crawl takes it for the site's fallback page, not a page of the app. */
const SAME_DOCUMENT_ADDRESSES = 3;

/**
 * The document a page shows, as a short key: its title and all its visible text (not the snapshot's first 3,000 characters, which a long
 * menu fills alike on every page). "" when it shows no text.
 */
async function documentKey(page: Page): Promise<string> {
    const text = await page.evaluate(() => (document.body?.innerText ?? "").replace(/\s+/g, " ").trim()).catch(() => "");
    if (!text) return "";
    return createHash("sha256").update(`${await page.title().catch(() => "")}\n${text}`).digest("hex");
}

function classifyPage(url: string, title: string, aria: string, forms: FormModel[], isError: boolean): PageType {
    if (isError) return "error";
    const u = new URL(url);
    const p = (u.pathname + routeHash(u.hash)).toLowerCase();
    const hay = `${p} ${title}`.toLowerCase();
    if (forms.some((f) => f.purpose === "login")) return "login";
    if (forms.some((f) => f.purpose === "signup")) return "register";
    if (forms.some((f) => f.purpose === "checkout") || /checkout|payment/.test(hay)) return "checkout";
    if (/cart|basket|bag/.test(hay)) return "cart";
    if (/dashboard|overview/.test(hay)) return "dashboard";
    if (/account|profile|settings/.test(hay)) return "account";
    // A search box in a header/footer is on nearly every page, so only the path/title says "search page".
    if (/search/.test(hay)) return "search";
    if (p === "/" || p === "") return "home";
    if (/\/(product|item|post|article|detail)s?\/[^/]+$/.test(p)) return "detail";
    if (/products?|items?|catalog|shop|list|blog|posts/.test(hay)) return "listing";
    if (forms.some((f) => f.purpose !== "search")) return "form";
    return "content";
}

/** The path of a form's address ("" when it has none). */
const addressPath = (action: string | undefined) => {
    try {
        return new URL(action ?? "", "http://x.invalid").pathname;
    } catch {
        return "";
    }
};

export function classifyForm(f: FormSnapshot): FormModel["purpose"] {
    const types = f.fields.map((x) => x.type);
    const text = f.fields.map((x) => `${x.name ?? ""} ${x.label ?? ""} ${x.placeholder ?? ""}`).join(" ").toLowerCase();
    const hasPw = types.includes("password");
    const pwCount = types.filter((t) => t === "password").length;
    // A form that asks for a password but no name or email (change password, reset password, "enter your password to confirm"), or for
    // the current one, is on a signed-in page and signs nobody in or up. Left as login or sign-up, its page was read as the sign-in or
    // sign-up page: dropped from the access survey, and used as the page to register a fresh account on. A sign-in's second step (the
    // password alone) is told by its address.
    if (hasPw) {
        const named = types.some((t) => ["text", "email", "tel", ""].includes(t));
        const pwText = f.fields.filter((x) => x.type === "password").map((x) => `${x.name ?? ""} ${x.label ?? ""} ${x.placeholder ?? ""}`).join(" ").toLowerCase();
        const signInAddress = SIGN_IN_PATH.test(addressPath(f.action));
        if (/\b(current|old|existing)\b/.test(pwText) || (!named && !signInAddress)) return "other";
    }
    // A sign-up that asks for the password once: on a sign-up address, or asking for an email and who you are (a sign-in asks for one of them).
    // "Name" alone is not who you are: a multi-tenant sign-in asks for a "Company name" or "Account name" beside the email.
    const signUpAddress = hasPw && /(^|\/)(register|registration|sign[-_]?up|create[-_]?account|join)(\/|$)/i.test(addressPath(f.action));
    const fieldText = (x: FormSnapshot["fields"][number]) => `${x.name ?? ""} ${x.label ?? ""} ${x.placeholder ?? ""}`.toLowerCase();
    const email = f.fields.find((x) => x.type === "email" || /e-?mail/.test(fieldText(x)));
    const who = f.fields.some((x) => x !== email && ["text", "tel", ""].includes(x.type) && /\b(user.?name|login|phone|mobile)\b|(?<!(company|organi[sz]ation|org|account|workspace|team|tenant|business|shop|store)[ _-]?)\bname\b/.test(fieldText(x)));
    if (hasPw && (pwCount > 1 || /confirm|repeat|signup|register|first.?name|last.?name/.test(text) || signUpAddress || (email && who))) return "signup";
    if (hasPw) return "login";
    // A search asks for no email and no long text: "Name, Email, Phone, Your query" is an enquiry form, not a search box.
    if ((types.includes("search") || /search|query|\bq\b/.test(text)) && !types.includes("email") && !types.includes("textarea")) return "search";
    // A postal address, not an email, web or IP address: "Email address" alone is a contact form or a newsletter box.
    if (/card|cvv|cvc|expir|billing|shipping|(?<!(?:e-?mail|web|ip)[\s_-]?)address|zip|postal/.test(text)) return "checkout";
    if (/message|subject|comment|quer(?:y|ies)|enquir|inquir/.test(text)) return "contact";
    return "other";
}

function locatorHint(role: string, name: string): string {
    const n = JSON.stringify(name);
    if (["button", "link", "checkbox", "radio", "tab", "menuitem", "heading"].includes(role)) {
        return `getByRole(${JSON.stringify(role)}, { name: ${n} })`;
    }
    return `getByText(${n})`;
}

function toForm(f: FormSnapshot, understand: boolean): FormModel {
    return {
        id: f.id,
        action: f.action,
        method: f.method,
        fields: f.fields.map((x) => ({
            type: x.type,
            name: x.name,
            label: x.label,
            placeholder: x.placeholder,
            required: x.required,
            ...(understand ? { min: x.min, max: x.max, minLength: x.minLength, maxLength: x.maxLength, pattern: x.pattern, options: x.options } : {}),
        })),
        purpose: classifyForm(f),
    };
}

async function extractPage(page: Page, url: string, depth: number, status: number, loadMs: number, understand: boolean): Promise<PageModel> {
    const snap = await captureSnapshot(page);
    const aria = await ariaSnapshot(page, 6_000);
    const headings = await page
        .evaluate(() =>
            Array.from(document.querySelectorAll("h1,h2,h3"))
                .slice(0, 12)
                .map((h) => (h as HTMLElement).innerText.trim())
                .filter(Boolean),
        )
        .catch(() => [] as string[]);

    const forms = snap.forms.map((f) => toForm(f, understand));
    const isError = looksLikeErrorPage(status, snap.text, snap.interactiveElements.length, status >= 400 && (await saysNotFound(page)));

    const components: ComponentModel[] = snap.interactiveElements.map((e) => {
        const role = e.role === "a" ? "link" : e.role === "input" ? "textbox" : e.role === "select" ? "combobox" : e.role;
        return { role, name: e.name, locatorHint: locatorHint(role, e.name) };
    });
    // Elements inside frames (a payment form, an embedded widget), with the frames a step needs to reach them; bounded (see web/frame-elements.ts).
    components.push(...(await readFrameElements(page).catch(() => [])));

    const origin = new URL(url).origin;
    const links = snap.links.filter((l) => {
        try {
            return new URL(l.href).origin === origin;
        } catch {
            return false;
        }
    });

    return {
        url: page.url(),
        path: pageKey(page.url()),
        title: snap.title,
        type: classifyPage(page.url(), snap.title, aria, forms, isError),
        depth,
        status,
        headings,
        forms,
        components,
        links,
        aria,
        text: snap.text,
        apiCalls: [],
        revealed: [],
        consoleErrors: [],
        loadMs,
        ...(understand ? { discovery: 2 as const, ...(await readStructures(page)) } : {}),
    };
}

/** Links and controls kept for the screen map per crawl. */
const MAX_TRANSITIONS = 5_000;
const CONDITIONAL_FORMS = 3;
const CONDITIONAL_CONTROLS = 4;
const CONDITIONAL_CHOICES = 4;

/** The labels of the fields a person can see in the page's n-th form now, or (`group` 0 or more) in that group of fields outside any form. */
async function visibleFields(page: Page, n: number, group: number): Promise<string[]> {
    return page
        .evaluate(({ i, k, attr }) => {
            const docs: Array<Document | ShadowRoot> = [document];
            for (let n = 0; n < docs.length; n++) for (const el of Array.from(docs[n]!.querySelectorAll("*"))) if (el.shadowRoot) docs.push(el.shadowRoot);
            const els = k >= 0 ? docs.flatMap((d) => Array.from(d.querySelectorAll(`[${attr}="${k}"]`))) : Array.from(document.forms[i]?.elements ?? []);
            return els
                .filter((el) => (el instanceof HTMLInputElement && el.type !== "hidden" && el.type !== "submit" && el.type !== "button") || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement)
                .filter((el) => (el as HTMLElement).getClientRects().length > 0)
                .map((el) => {
                    const e = el as HTMLInputElement;
                    const label = Array.from(e.labels ?? []).map((l) => l.textContent ?? "").join(" ") || e.getAttribute("aria-label") || e.getAttribute("placeholder") || e.name || e.type;
                    return label.replace(/\s+/g, " ").trim().slice(0, 60);
                });
        }, { i: n, k: group, attr: FORMLESS_ATTR })
        .catch(() => []);
}

/**
 * Forms whose later fields depend on an earlier answer: pick a few options of each drop-down, radio group and checkbox (nothing is
 * submitted, and each is put back), and record the fields that appear. Written into each form's `conditional`. Search forms,
 * sign-in forms and controls with destructive-sounding names are left alone; a choice that leaves the page stops the probe.
 */
async function probeConditionalFields(page: Page, forms: FormModel[], refuse?: Refuse): Promise<void> {
    const start = page.url();
    // Groups of fields outside any form come after the page's forms (snapshot.ts); tagged again, as a probe before may have reloaded the page.
    const firstLoose = forms.findIndex((f) => f.id === FORMLESS_ID);
    if (firstLoose >= 0) await tagFormless(page);
    for (let i = 0, probed = 0; i < forms.length && probed < CONDITIONAL_FORMS; i++) {
        const f = forms[i]!;
        // A form a tab or dialog opened is not on the page as it loads: its place cannot be found again yet.
        if (f.openedBy || f.purpose === "search" || f.purpose === "login" || !f.fields.some((x) => ["select", "radio", "checkbox"].includes(x.type))) continue;
        probed++;
        const group = firstLoose >= 0 && i >= firstLoose ? i - firstLoose : -1;
        const within = (sel: string) => (group >= 0 ? page.locator(sel).and(page.locator(`[${FORMLESS_ATTR}="${group}"]`)) : page.locator("form").nth(i).locator(sel));
        const found: Array<{ when: string; shows: string[] }> = [];
        const try1 = async (when: string, act: () => Promise<unknown>, undo: () => Promise<unknown>, before: string[]) => {
            if (UNSAFE_NAME.test(when) || refuse?.({ name: when, url: page.url() })) return true;
            await act();
            await page.waitForTimeout(150);
            if (page.url() !== start) return false;
            // A field the app rendered just now has no group tag yet: tag again, or a form-less group never shows a new field.
            if (group >= 0) await tagFormless(page);
            const now = await visibleFields(page, i, group);
            const shows = now.filter((x) => !before.includes(x));
            if (shows.length && found.length < 8) found.push({ when, shows });
            await undo();
            await page.waitForTimeout(50);
            return page.url() === start;
        };
        try {
            const before = await visibleFields(page, i, group);
            const label = async (el: import("playwright").Locator) =>
                (await el.evaluate((e) => {
                    const x = e as HTMLInputElement;
                    return (Array.from(x.labels ?? []).map((l) => l.textContent ?? "").join(" ") || x.getAttribute("aria-label") || x.name || "").replace(/\s+/g, " ").trim().slice(0, 60);
                })) || "choice";
            const selects = within("select:visible");
            for (let s = 0; s < Math.min(await selects.count(), CONDITIONAL_CONTROLS); s++) {
                const sel = selects.nth(s);
                const original = await sel.inputValue();
                const options = (await sel.locator("option").evaluateAll((os) => os.map((o) => ({ value: (o as HTMLOptionElement).value, text: (o.textContent ?? "").trim() })))).filter((o) => o.value !== original && o.value !== "").slice(0, CONDITIONAL_CHOICES);
                const name = await label(sel);
                for (const o of options) if (!(await try1(`${name} = ${o.text || o.value}`, () => sel.selectOption(o.value, { timeout: 1_000 }), () => sel.selectOption(original, { timeout: 1_000 }), before))) return;
            }
            // Handles taken once: ticking one radio unticks another, which would shift a live `:not(:checked)` list.
            const boxes = (await within("input[type=radio]:visible:not(:checked), input[type=checkbox]:visible:not(:checked)").elementHandles()).slice(0, CONDITIONAL_CONTROLS * 2);
            for (const box of boxes) {
                const info = await box.evaluate((e) => {
                    const x = e as HTMLInputElement;
                    const label = (Array.from(x.labels ?? []).map((l) => l.textContent ?? "").join(" ") || x.getAttribute("aria-label") || x.value || "").replace(/\s+/g, " ").trim().slice(0, 60);
                    const prev = x.type === "radio" && x.name ? Array.from(document.getElementsByName(x.name)).findIndex((r) => (r as HTMLInputElement).checked) : -1;
                    return { radio: x.type === "radio", group: x.name, label, prev };
                });
                const ok = await try1(
                    info.radio ? `${info.group || "option"} = ${info.label}` : `${info.label || "box"} ticked`,
                    () => box.check({ timeout: 1_000 }),
                    () =>
                        info.radio
                            ? box.evaluate((e, prev) => {
                                  const r = document.getElementsByName((e as HTMLInputElement).name)[prev] as HTMLInputElement | undefined;
                                  if (r) r.click();
                                  else (e as HTMLInputElement).checked = false;
                              }, info.prev)
                            : box.uncheck({ timeout: 1_000 }),
                    before,
                );
                if (!ok) return;
            }
        } catch {
            /* the form changed under us; keep what was found */
        } finally {
            if (found.length) f.conditional = found;
        }
    }
}

/** What the validation probe types into a field of these types: clearly invalid, and never stored. */
export const VALIDATION_PROBES = { email: "not-an-email", url: "not a web address", tel: "phone-abc", pattern: "~invalid~" } as const;
const VALIDATION_FIELDS_PER_PAGE = 8;
const FILLABLE = new Set(["text", "search", "email", "url", "tel", "number", "textarea", "date", "time", "datetime-local", "month", "week"]);
type Check = NonNullable<FormFieldModel["validation"]>["check"];

/** The invalid value to try on a field, and the rule it breaks; none when the field has nothing a typed value can break. */
function probeFor(f: FormFieldModel): { check: Check; value: string } | undefined {
    if (!FILLABLE.has(f.type)) return undefined;
    if (f.type === "email" || f.type === "url" || f.type === "tel") return { check: "type", value: VALIDATION_PROBES[f.type] };
    if (f.type === "number" && f.min && Number.isFinite(Number(f.min))) return { check: "min", value: String(Number(f.min) - 1) };
    if (f.type === "number" && f.max && Number.isFinite(Number(f.max))) return { check: "max", value: String(Number(f.max) + 1) };
    if (f.type !== "number" && f.minLength && f.minLength > 1) return { check: "minLength", value: "x".repeat(Math.min(f.minLength, 200) - 1) };
    if (f.type !== "number" && f.pattern) return { check: "pattern", value: VALIDATION_PROBES.pattern };
    if (f.required) return { check: "required", value: "" };
    return undefined;
}

/**
 * The route handler that shuts the network while validation is probed (see probeValidation). It never throws or rejects (a rejection here
 * would be unhandled and end the process): when the request cannot be read (a navigation whose frame is gone) it is refused, and a route
 * already handled or closed is left as it is. Nothing is ever let through.
 */
export function refuseAllFor(probePage: Page): (route: Route) => Promise<void> {
    return async (route: Route) => {
        let own = false;
        try {
            const req = route.request();
            own = req.isNavigationRequest() && req.frame() === probePage.mainFrame();
        } catch {
            /* the request's frame is gone: refuse it */
        }
        try {
            await (own ? route.fulfill({ status: 204 }) : route.abort("blockedbyclient"));
        } catch {
            /* already handled, or its page closed */
        }
    };
}

/** Browser features that send without a request the route can refuse (workers, sockets, server events, peer connections); off on the probe page. */
const PROBE_PAGE_OFF = ["Worker", "SharedWorker", "WebSocket", "EventSource", "RTCPeerConnection", "webkitRTCPeerConnection", "BroadcastChannel"];

/**
 * Client-side validation without anything typed ever leaving the browser: for a few fields per page, type a value that breaks the
 * field's declared rule, leave the field, and read the message the page shows (the app's own message near the field, else the
 * browser's). It runs in a browser context of its own, made for it from the crawl's sign-in state and thrown away after, so nothing
 * the probe page stores (cookies, local storage, IndexedDB) or keeps running (workers, sockets, other tabs) reaches the crawl. In that
 * context workers, shared workers, WebSockets, server events, peer connections and broadcast channels are switched off before the page's
 * own scripts run, a WebSocket that is opened anyway is never connected once typing starts, and service workers are blocked. From before
 * the first keystroke every request of the context is refused (a document load of the probe page is answered "204 No Content" so the
 * page stays), and pages that open are closed. The whole context is then closed with the network still shut.
 * A field is typed into only when the element found again on the fresh page has the snapshot's name and type and passes the same
 * checks: fillable type, no destructive-sounding name or label, not refused, visible and editable. Search forms are left alone.
 * Only the message is kept, never a value.
 */
async function probeValidation(session: BrowserSession, url: string, forms: FormModel[], refuse?: Refuse): Promise<void> {
    const wanted: Array<{ i: number; j: number; f: FormFieldModel; probe: { check: Check; value: string } }> = [];
    for (let i = 0; i < forms.length; i++) {
        // shortcut: a form a tab or dialog opened (openedBy) is not typed into; clicking that control first on the probe page would allow it.
        if (forms[i]!.purpose === "search" || forms[i]!.openedBy) continue;
        forms[i]!.fields.forEach((f, j) => {
            const probe = probeFor(f);
            const name = f.label ?? f.name ?? "";
            if (probe && wanted.length < VALIDATION_FIELDS_PER_PAGE && !UNSAFE_NAME.test(name) && !UNSAFE_NAME.test(f.name ?? "") && !refuse?.({ name, url })) wanted.push({ i, j, f, probe });
        });
    }
    if (!wanted.length) return;

    const storageState = await session.context.storageState().catch(() => undefined);
    const probeSession = await BrowserSession.launch(session.browser, { startUrl: url, storageState }).catch(() => undefined);
    if (!probeSession) return;
    const context = probeSession.context;
    const probePage = probeSession.page;
    let shut = false;
    const refuseAll = refuseAllFor(probePage);
    const closeOthers = (p: Page) => {
        // A popup takes the foreground, where a background page would wait on its animation frames: back to the probe page.
        if (p !== probePage) void p.close().then(() => probePage.bringToFront()).catch(() => undefined);
    };
    try {
        await context.addInitScript((names: string[]) => {
            for (const n of names) {
                try {
                    Object.defineProperty(window, n, { value: undefined, configurable: false, writable: false });
                } catch {
                    /* already fixed by the page */
                }
            }
        }, PROBE_PAGE_OFF);
        // A socket opened anyway (from a frame the script did not reach) is relayed until typing starts and never connected after.
        await context.routeWebSocket(/.*/, (ws) => {
            if (shut) return;
            try {
                const server = ws.connectToServer();
                ws.onMessage((m) => {
                    try {
                        if (!shut) server.send(m);
                    } catch {
                        /* the socket closed */
                    }
                });
                server.onMessage((m) => {
                    try {
                        ws.send(m);
                    } catch {
                        /* the socket closed */
                    }
                });
            } catch {
                /* the page closed: no socket to relay */
            }
        });
        await gotoOnceMore(probePage, url);
        await settle(probePage, 3_000);
        if (normalizeUrl(probePage.url(), url) !== normalizeUrl(url, url)) return;
        const loose = await tagFormless(probePage);
        await context.route("**/*", refuseAll);
        context.on("page", closeOthers);
        shut = true;
        for (const w of wanted) {
            // The same place as in the snapshot when the field there has the same name and type; else the first field of that name and type.
            const el = (
                await probePage.evaluateHandle(
                    ([fi, fj, name, type, attr, groups]) => {
                        const docs: Array<Document | ShadowRoot> = [document];
                        for (let n = 0; n < docs.length; n++) for (const el of Array.from(docs[n]!.querySelectorAll("*"))) if (el.shadowRoot) docs.push(el.shadowRoot);
                        // The page's forms, then the groups of fields outside any form (snapshot.ts), counted the same way.
                        return (
                            [...Array.from(document.forms).map((form) => Array.from(form.elements)), ...Array.from({ length: groups }, (_, k) => docs.flatMap((d) => Array.from(d.querySelectorAll(`[${attr}="${k}"]`))))]
                                .flatMap((els, n) =>
                                    els
                                        .filter((e) => (e instanceof HTMLInputElement && e.type !== "hidden") || e instanceof HTMLSelectElement || e instanceof HTMLTextAreaElement)
                                        .map((e, m) => ({ e, here: n === fi && m === fj })),
                                )
                                .filter(({ e }) => (e.getAttribute("name") ?? "") === name && (e instanceof HTMLInputElement ? e.type : e.tagName.toLowerCase()) === type)
                                .sort((a, b) => Number(b.here) - Number(a.here))
                                .find(({ here }) => here || name !== "")?.e ?? null
                        );
                    },
                    [w.i, w.j, w.f.name ?? "", w.f.type, FORMLESS_ATTR, loose] as const,
                )
            ).asElement();
            if (!el) continue;
            const read = () =>
                el.evaluate((e) => {
                    const x = e as HTMLInputElement;
                    const ids = `${x.getAttribute("aria-errormessage") ?? ""} ${x.getAttribute("aria-describedby") ?? ""}`.split(/\s+/).filter(Boolean);
                    const near = ids.map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
                    const scope = x.closest("label")?.parentElement ?? x.parentElement;
                    const alert = scope?.querySelector("[role=alert], [aria-live]")?.textContent ?? "";
                    const label = Array.from(x.labels ?? []).map((l) => l.textContent ?? "").join(" ");
                    return {
                        type: e instanceof HTMLInputElement ? e.type : e.tagName.toLowerCase(),
                        name: x.getAttribute("name") ?? "",
                        names: [label, x.getAttribute("aria-label") ?? "", x.getAttribute("placeholder") ?? "", x.getAttribute("name") ?? "", x.id].join(" ").replace(/\s+/g, " ").trim(),
                        usable: x.getClientRects().length > 0 && !x.disabled && !x.readOnly,
                        near: near.replace(/\s+/g, " ").trim(),
                        alert: alert.replace(/\s+/g, " ").trim(),
                        native: x.validationMessage,
                    };
                });
            try {
                const before = await read();
                // The element found again must be the field that was checked: same name and type, and safe by its own attributes.
                if (before.type !== w.f.type || before.name !== (w.f.name ?? "") || !FILLABLE.has(before.type) || UNSAFE_NAME.test(before.names) || refuse?.({ name: before.names, url }) || !before.usable) continue;
                await el.fill(w.probe.value, { timeout: 1_000 });
                await el.evaluate((e) => (e as HTMLElement).blur());
                await probePage.waitForTimeout(150);
                const after = await read();
                let message = after.near && after.near !== before.near ? after.near : after.alert && after.alert !== before.alert ? after.alert : after.native;
                if (w.probe.value.length > 1) message = message.split(w.probe.value).join("...");
                message = redactText(message, 160).trim();
                if (message) w.f.validation = { check: w.probe.check, message };
            } catch {
                /* the field changed under us; move on */
            }
        }
    } finally {
        // The whole context goes, network still shut: nothing it scheduled can run afterwards, and nothing it stored is kept.
        context.off("page", closeOthers);
        await probeSession.close();
    }
}

const SAFE_TOGGLE = '[aria-haspopup]:visible, [aria-expanded="false"]:visible, [role="tab"]:visible, summary:visible';
/** Controls never clicked: whole words, so "Pay now", "Place order" and "Save" are refused while "Orders", "Payments" and "Saved" are not. */
export const UNSAFE_NAME = /\b(delete|remove|pay|buy|order|submit|confirm|log\s?out|sign\s?out|log\s?off|sign\s?off|send|publish|save|reset|clear all|unsubscribe)\b/i;
/** Menu entries that open a submenu on hover (no click needed, nothing is changed). */
const HOVER_TARGETS = "nav li:visible, header li:visible, [role=menubar] > *:visible";
const LOAD_MORE = /^(load|show|see|view) more\b/i;
const TOGGLES_PER_PAGE = 8;
/** Toggles looked at per page, of which the page's own (in <main>) are opened first. */
const TOGGLE_CANDIDATES = 40;
/** Forms a toggle may add to a page, and script-moved entries tried per open menu. */
const OPENED_FORMS = 5;
const MENU_ITEMS = 4;
const INTERACTIONS_PER_PAGE = 30;
const HOVERS_PER_PAGE = 8;
const LOAD_MORE_CLICKS = 2;
const SCROLLS = 2;

/** Every link in the document now (a link in a closed menu still has its text: innerText falls back to textContent). */
async function readLinks(page: Page): Promise<Array<{ text: string; href: string }>> {
    return page
        .evaluate(() => {
            const docs: Array<Document | ShadowRoot> = [document];
            for (let n = 0; n < docs.length; n++) for (const el of Array.from(docs[n]!.querySelectorAll("*"))) if (el.shadowRoot) docs.push(el.shadowRoot);
            return docs
                .flatMap((d) => Array.from(d.querySelectorAll<HTMLAnchorElement>("a[href]")))
                .map((a) => ({ text: (a.innerText || a.getAttribute("aria-label") || a.getAttribute("title") || a.querySelector("img[alt]")?.getAttribute("alt") || "").replace(/\s+/g, " ").trim().slice(0, 80), href: a.href }))
                .filter((l) => l.text && !/^javascript:/i.test(l.href));
        })
        .catch(() => []);
}

/** The fields of a form as one key, so a form read again (a tab panel shown twice) is not listed twice. */
const fieldsKey = (f: { fields: Array<{ name?: string; label?: string; type: string }> }) => f.fields.map((x) => x.name || x.label || x.type).sort().join("\n");

/**
 * Reveal hidden navigation: click a few non-destructive toggles (menus, tabs, accordions, disclosure; the page's own in <main> first),
 * hover menu entries, press "Load more" a couple of times, and record what appears: the new lines of the page, the links that were not
 * in the document before (menus and tabs that render their links only when opened), the forms a tab or dialog renders only once opened
 * (added to `forms` with `openedBy`), and where a few entries of an open menu that move by script lead (as links; `probed` is the crawl's
 * set of controls already clicked, see probeClientRoutes).
 */
export async function exploreSafeInteractions(
    page: Page,
    pageUrl: string,
    known: Array<{ href: string }>,
    forms: FormModel[],
    probed: Set<string>,
    understand: boolean,
    refuse?: Refuse,
    understanding?: { structures: PageStructures; network: NetworkInterceptor; interactions: NonNullable<PageModel["interactions"]> },
): Promise<{ revealed: string[]; links: Array<{ text: string; href: string }> }> {
    const caused = (control: string) => {
        if (!understanding) return;
        for (const r of understanding.network.endInteraction()) if (understanding.interactions.length < INTERACTIONS_PER_PAGE) understanding.interactions.push({ ...r, control: control.slice(0, 80) });
    };
    const revealed = new Set<string>();
    const seenHref = new Set(known.map((l) => l.href));
    const links: Array<{ text: string; href: string }> = [];
    const collect = async () => {
        for (const l of await readLinks(page)) {
            if (!seenHref.has(l.href) && links.length < 60) {
                seenHref.add(l.href);
                links.push(l);
            }
        }
    };
    // Handles taken once: an opened accordion leaves the [aria-expanded="false"] match, which would shift a live list past the next one.
    // The page's own first: a header with eight menus would otherwise use up the budget on every page before the page's tabs.
    const handles = (await page.locator(SAFE_TOGGLE).elementHandles().catch(() => [])).slice(0, TOGGLE_CANDIDATES);
    const inMain = await Promise.all(handles.map((h) => h.evaluate((e) => !!(e as Element).closest("main, [role=main]")).catch(() => false)));
    const marked = handles.map((el, i) => ({ el, inContent: inMain[i]! }));
    const toggles = [...marked.filter((t) => t.inContent), ...marked.filter((t) => !t.inContent)].slice(0, TOGGLES_PER_PAGE);
    const formKeys = new Set(forms.map(fieldsKey));
    let openedForms = 0;
    const readOpenedForms = async (openedBy: string) => {
        for (const f of openedForms < OPENED_FORMS ? (await captureSnapshot(page)).forms : []) {
            const key = fieldsKey(f);
            if (!f.fields.length || formKeys.has(key) || openedForms >= OPENED_FORMS) continue;
            formKeys.add(key);
            openedForms++;
            forms.push({ ...toForm(f, understand), openedBy: openedBy.slice(0, 80) });
        }
    };
    for (const { el, inContent } of toggles) {
        try {
            const name = ((await el.getAttribute("aria-label")) ?? (await el.innerText())).trim();
            // A tab only shows another panel and sends nothing, so "Order history" is opened (plain navigation is allowed).
            if ((UNSAFE_NAME.test(name) && (await el.getAttribute("role")) !== "tab") || refuse?.({ name, url: pageUrl }) || (await el.evaluate((e) => !!(e as Element).closest("form")))) continue;
            const before = await ariaSnapshot(page, 6_000);
            understanding?.network.beginInteraction(name);
            await el.click({ timeout: 2_000 }).finally(() => page.waitForTimeout(250).then(() => caused(name || "toggle")));
            if (page.url() !== pageUrl) {
                await page.goBack().catch(() => undefined);
                continue;
            }
            const after = await ariaSnapshot(page, 6_000);
            const beforeLines = new Set(before.split("\n").map((l) => l.trim()));
            for (const line of after.split("\n").map((l) => l.trim())) {
                if (line && !beforeLines.has(line) && revealed.size < 15) revealed.add(`${name || "toggle"} → ${line}`.slice(0, 160));
            }
            await collect();
            // A dialog or menu that exists only once opened.
            if (understanding) mergeStructures(understanding.structures, await readStructures(page));
            await readOpenedForms(name || "toggle");
            // Only menus outside the page's content (the header's account menu): a row's menu in <main> holds actions such as Archive.
            if (!inContent && (await el.getAttribute("aria-haspopup"))) {
                const reloaded = await tryMenuItems(page, pageUrl, el, probed, refuse, (l) => {
                    if (seenHref.has(l.href)) return;
                    seenHref.add(l.href);
                    links.push(l);
                });
                // Going back loaded the page again: every handle taken above points at nothing now.
                if (reloaded) break;
            }
            await page.keyboard.press("Escape").catch(() => undefined);
        } catch {
            /* interaction not possible; move on */
        }
    }
    const hovers = page.locator(HOVER_TARGETS);
    const hoverCount = Math.min(await hovers.count().catch(() => 0), HOVERS_PER_PAGE);
    for (let i = 0; i < hoverCount; i++) {
        try {
            await hovers.nth(i).hover({ timeout: 1_000 });
            await page.waitForTimeout(150);
            await collect();
            // Close it again, so the next entry is where it was (an open submenu shifts the ones after it).
            await page.mouse.move(0, 0);
            await page.waitForTimeout(50);
        } catch {
            /* not hoverable; move on */
        }
    }
    await page.mouse.move(0, 0).catch(() => undefined);
    for (let i = 0; i < LOAD_MORE_CLICKS; i++) {
        try {
            const more = page.getByRole("button", { name: LOAD_MORE }).first();
            if (!(await more.isVisible().catch(() => false)) || (await more.evaluate((e) => !!e.closest("form")))) break;
            const label = ((await more.innerText({ timeout: 1_000 }).catch(() => "")) || "Load more").replace(/\s+/g, " ").trim();
            understanding?.network.beginInteraction(label);
            await more.click({ timeout: 2_000 }).finally(() => page.waitForTimeout(300).then(() => caused(label)));
            if (page.url() !== pageUrl) {
                await page.goBack().catch(() => undefined);
                break;
            }
            await collect();
        } catch {
            break;
        }
    }
    // Lazy and infinite-scroll content loads only when it comes into view: scroll to the bottom a couple of times, then back to the top.
    for (let i = 0; i < SCROLLS; i++) {
        try {
            understanding?.network.beginInteraction("Scroll to the bottom");
            await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).finally(() => page.waitForTimeout(300).then(() => caused("Scroll to the bottom")));
            if (page.url() !== pageUrl) break;
            await collect();
        } catch {
            break;
        }
    }
    // The page's own New / Add / Create buttons, to read the dialog they open, and the first row or
    // card of each table or list, to reach its detail page; once per address pattern (a second product page's lists lead nowhere new).
    // Writes and sign-out or payment addresses are refused meanwhile on every page of the context (a popup a click opens too). A page with
    // a WebSocket open is left alone: no route sees what goes through one (a LiveView or Blazor "Add item").
    const pattern = `open ${urlPattern(pageUrl)}`;
    const context = page.context();
    if (!probed.has(pattern) && !openSockets.get(page)?.size && (await context.route("**/*", refuseWrites).then(() => true, () => false))) {
        probed.add(pattern);
        const before = new Set(context.pages());
        let clicked = false;
        try {
            // Where a click led: recorded as a link, then back to the page. True when it left the page.
            const left = async (text: string) => {
                const now = page.url();
                if (normalizeUrl(now, pageUrl) === normalizeUrl(pageUrl, pageUrl)) return false;
                if (!seenHref.has(now)) {
                    seenHref.add(now);
                    links.push({ text: text.slice(0, 80), href: now });
                }
                await backTo(page, pageUrl);
                return true;
            };
            const creates = await page
                .getByRole("button", { name: CREATE_NAME })
                .evaluateAll((els) =>
                    els.map((e) => ({
                        name: (e.getAttribute("aria-label") ?? (e as HTMLElement).innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
                        // Toggles were opened above; a form's button submits it; the app's shared header and sidebar are not the page's own.
                        skip: !!e.closest("form") || e.hasAttribute("aria-haspopup") || e.hasAttribute("aria-expanded") || (!e.closest("main, [role=main]") && !!e.closest("header, nav, aside, [role=banner], [role=navigation]")),
                    })),
                )
                .catch(() => []);
            const createNames = [...new Set(creates.filter((c) => c.name && !c.skip && isCreateName(c.name) && !UNSAFE_NAME.test(c.name) && !refuse?.({ name: c.name, url: pageUrl })).map((c) => c.name))];
            const dialogs = page.locator("[role=dialog]:visible, dialog[open]:visible");
            for (const name of createNames.slice(0, CREATES_PER_PAGE)) {
                try {
                    const dialogsBefore = await dialogs.count().catch(() => 0);
                    clicked = true;
                    await page.getByRole("button", { name, exact: true }).first().click({ timeout: 2_000 });
                    await page.waitForTimeout(300);
                    if (await left(name)) continue;
                    await collect();
                    if (understanding) mergeStructures(understanding.structures, await readStructures(page));
                    await readOpenedForms(name);
                    await page.keyboard.press("Escape").catch(() => undefined);
                    // A dialog Escape does not close would cover the page: load it again.
                    if ((await dialogs.count().catch(() => 0)) > dialogsBefore) await page.goto(pageUrl, { waitUntil: "domcontentloaded" }).then(() => settle(page, 2_000)).catch(() => undefined);
                } catch {
                    /* not clickable; move on */
                }
            }
            const rows = await page.evaluate(markFirstRows).catch(() => [] as string[]);
            for (let k = 0; k < Math.min(rows.length, ROWS_PER_PAGE); k++) {
                const text = rows[k]!;
                // A row named after an order is a record ("Order #17"); every other action word keeps it closed.
                if (UNSAFE_NAME.test(text.replace(/\border\b/gi, "")) || refuse?.({ name: text, url: pageUrl })) continue;
                try {
                    // Going back loaded the page again: mark its rows again (same page, same order).
                    if (!(await page.locator(`[${OPEN_ATTR}]`).count())) await page.evaluate(markFirstRows);
                    clicked = true;
                    await page.locator(`[${OPEN_ATTR}="${k}"]`).click({ timeout: 2_000 });
                    await page.waitForTimeout(300);
                    if (await left(text)) continue;
                    await collect();
                    await page.keyboard.press("Escape").catch(() => undefined);
                } catch {
                    /* not clickable, or the page changed; move on */
                }
            }
        } finally {
            // Pages the clicks opened are closed, and the page is loaded again while writes are still refused: a write it put off (an
            // autosave timer) goes with the old document.
            for (const p of context.pages()) if (!before.has(p)) await p.close().catch(() => undefined);
            if (clicked) await page.goto(pageUrl, { waitUntil: "domcontentloaded" }).then(() => settle(page, 2_000)).catch(() => undefined);
            await context.unroute("**/*", refuseWrites).catch(() => undefined);
        }
    }
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => undefined);
    return { revealed: [...revealed], links };
}

/** The WebSockets open on each crawl page (watchSockets). */
const openSockets = new WeakMap<Page, Set<WebSocket>>();

/** Keep count of the WebSockets a page has open, from before its first load (crawl), so exploring can leave such a page's records alone. */
export function watchSockets(page: Page): void {
    if (openSockets.has(page)) return;
    const open = new Set<WebSocket>();
    openSockets.set(page, open);
    page.on("websocket", (ws) => {
        open.add(ws);
        ws.on("close", () => open.delete(ws));
    });
}

/** Buttons that open a create dialog or page: "New project", "+ Add member", "Create invoice"; not "Add to cart". */
const CREATE_NAME = /^\W*(new|add|create)\b(?!\s+to\b)/i;
export const isCreateName = (name: string) => CREATE_NAME.test(name);
const CREATES_PER_PAGE = 2;
const ROWS_PER_PAGE = 3;
const OPEN_ATTR = "data-aitp-open";

/**
 * In the page: mark a spot to click in the first row of each table and the first item of each list or set of cards in the page's content
 * and return their texts in mark order. The spot is the first part of the row with text and no control in or around it
 * (a name cell, a card's title), so a row's buttons, checkboxes and menus are never clicked. Links are not needed: the crawl follows them.
 */
export function markFirstRows(): string[] {
    const ATTR = "data-aitp-open";
    const CONTROL = "a, button, input, select, textarea, label, summary, [role=button], [role=link], [role=checkbox], [role=switch], [role=menuitem], [role=tab], [aria-haspopup], [contenteditable]";
    const firsts: Element[] = [];
    for (const t of Array.from(document.querySelectorAll("table, [role=grid], [role=table], [role=treegrid]"))) {
        // Not a row of the table's head: its td cells are column headers (a click there sorts), not a record.
        const row = Array.from(t.querySelectorAll("tr, [role=row]")).find((r) => r.querySelector("td, [role=gridcell], [role=cell]") && !r.closest("thead"));
        if (row) firsts.push(row);
    }
    const content = document.querySelector("main, [role=main]") ?? document.body;
    for (const l of Array.from(content.querySelectorAll("ul, ol, [role=list]"))) {
        const item = Array.from(l.children).find((c) => c.matches("li, [role=listitem]"));
        if (item) firsts.push(item);
    }
    // Cards: the first of several siblings whose class names a card.
    for (const c of Array.from(content.querySelectorAll('[class*="card" i]'))) {
        const p = c.parentElement;
        if (p && Array.from(p.children).filter((x) => x.className === c.className).length > 1 && p.firstElementChild === c) firsts.push(c);
    }
    const texts: string[] = [];
    for (const first of firsts) {
        if (first.closest("form, nav, aside, header, [role=navigation], [role=banner], [role=menu], [role=dialog]") || first.closest(`[${ATTR}]`)) continue;
        const spot = [first, ...Array.from(first.querySelectorAll("*"))].find(
            (e) => (e as HTMLElement).innerText?.trim() && e.getClientRects().length > 0 && !e.matches(CONTROL) && !e.querySelector(CONTROL) && !e.closest(CONTROL),
        );
        if (!spot || spot.querySelector(`[${ATTR}]`)) continue;
        spot.setAttribute(ATTR, String(texts.length));
        texts.push((spot as HTMLElement).innerText.replace(/\s+/g, " ").trim().slice(0, 80));
    }
    return texts;
}

/**
 * The route the crawl page has while it clicks a create button or a row: a request that would change data (any
 * method but GET and HEAD) or whose address DANGEROUS names (sign-out, payment) is refused; the rest go on to the session's own route.
 * It never throws or rejects: a request it cannot read is refused.
 */
export async function refuseWrites(route: Route): Promise<void> {
    let pass = false;
    try {
        const req = route.request();
        const u = new URL(req.url());
        pass = /^(GET|HEAD)$/i.test(req.method()) && !DANGEROUS.test(u.pathname + u.search + u.hash);
    } catch {
        /* unreadable: refuse it */
    }
    try {
        await (pass ? route.fallback() : route.abort("blockedbyclient"));
    } catch {
        /* already handled, or its page closed */
    }
}

/**
 * Controls that may navigate without an href a crawler can read (router.push in an onClick).
 * Kept to navigation-ish places so arbitrary action buttons in page content are never probed.
 */
const ROUTE_CANDIDATES = [
    "a:not([href])",
    'a[href="#"]',
    'a[href^="javascript:"]',
    '[role="link"]:not([href])',
    '[role="menuitem"]:not([href])',
    "[data-href]",
    "[data-route]",
    "[routerlink]",
    "nav button",
    '[role="navigation"] button',
    "header button",
].join(", ");
const PROBES_PER_PAGE = 6;
const PROBES_PER_CRAWL = 40;

/** Where a URL was found, so a client-only route can be reached again by clicking instead of loading. */
interface ClickPath {
    parent: string;
    /** For links: the anchor's resolved href. */
    href?: string;
    /** For probed controls: their accessible name. */
    name?: string;
}

/** Tag the current document so a later check can tell a client-side route change from a document load. */
async function markDocument(page: Page): Promise<void> {
    await page.evaluate(() => ((window as unknown as { __aitpDoc?: boolean }).__aitpDoc = true)).catch(() => undefined);
}

async function sameDocument(page: Page): Promise<boolean> {
    return page.evaluate(() => (window as unknown as { __aitpDoc?: boolean }).__aitpDoc === true).catch(() => false);
}

/**
 * page.goto, once more from a blank page when another navigation cut it off: the page still open sent the browser elsewhere while this
 * load was going (a late redirect after signing in). Playwright reports that as "interrupted by another navigation" or as
 * net::ERR_ABORTED. Once only; any other error, or a second failure, is passed on. The same rule as the security assessment's discovery.
 */
export async function gotoOnceMore(page: Page, url: string) {
    try {
        return await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    } catch (e) {
        if (!/interrupted by another navigation|net::ERR_ABORTED/i.test(e instanceof Error ? e.message : String(e))) throw e;
        await page.goto("about:blank", { waitUntil: "load", timeout: 5_000 }).catch(() => undefined);
        return await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    }
}

/** Load a URL and return its HTTP status. */
async function load(page: Page, url: string): Promise<number> {
    let resp = await gotoOnceMore(page, url);
    // A hash-only change is a same-document navigation with no response: reload so the view starts
    // clean (no state left from the previous route) and we get a real status.
    if (!resp) resp = await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
    await settle(page);
    return resp?.status() ?? 0;
}

/**
 * Entries of the menu `toggle` just opened that have no address (a div with role menuitem calling router.push): clicked one by one,
 * the menu opened again before each, at most MENU_ITEMS, by the same rules as probeClientRoutes. Where one leads is passed to `found`.
 * True when going back loaded the page again (the toggle is gone): the entries not tried are left for the next page with this menu.
 */
async function tryMenuItems(page: Page, pageUrl: string, toggle: ElementHandle, probed: Set<string>, refuse: Refuse | undefined, found: (l: { text: string; href: string }) => void): Promise<boolean> {
    const items = await page
        .locator('[role="menuitem"]:not([href]):visible')
        .evaluateAll((els) => els.map((e) => ({ name: (e.getAttribute("aria-label") ?? (e as HTMLElement).innerText ?? "").trim().slice(0, 80), inForm: !!e.closest("form") })))
        .catch(() => []);
    const names = items.filter((x) => x.name && !x.inForm && !UNSAFE_NAME.test(x.name) && !refuse?.({ name: x.name, url: pageUrl }) && !probed.has(x.name)).map((x) => x.name);
    for (const name of [...new Set(names)].slice(0, MENU_ITEMS)) {
        if (probed.size >= PROBES_PER_CRAWL) return false;
        try {
            const item = page.getByRole("menuitem", { name, exact: true }).first();
            if (!(await item.isVisible().catch(() => false))) {
                await toggle.click({ timeout: 2_000 });
                await page.waitForTimeout(150);
            }
            await item.click({ timeout: 2_000 });
            probed.add(name);
            await page.waitForTimeout(300);
            const now = page.url();
            if (normalizeUrl(now, pageUrl) === normalizeUrl(pageUrl, pageUrl)) continue;
            found({ text: name, href: now });
            await backTo(page, pageUrl);
            if (!(await toggle.evaluate((e) => e.isConnected).catch(() => false))) return true;
        } catch {
            /* not clickable, or the menu would not open again; move on */
        }
    }
    return false;
}

/**
 * Click (safe, href-less) navigation controls and report the same-origin URLs they lead to, and the links a click that kept the address
 * showed (a nav button that swaps the view of a state-routed app). `probed` is shared across the crawl so a nav bar repeated on every view
 * is only probed once.
 */
async function probeClientRoutes(page: Page, pageUrl: string, probed: Set<string>, refuse?: Refuse): Promise<{ routes: Array<{ url: string; name: string }>; links: Array<{ text: string; href: string }> }> {
    const out: Array<{ url: string; name: string }> = [];
    const before = new Set((await readLinks(page)).map((l) => l.href));
    const shown: Array<{ text: string; href: string }> = [];
    const cands = page.locator(ROUTE_CANDIDATES);
    const count = Math.min(await cands.count().catch(() => 0), 30);
    let tried = 0;
    for (let i = 0; i < count && tried < PROBES_PER_PAGE && probed.size < PROBES_PER_CRAWL; i++) {
        try {
            const el = cands.nth(i);
            const info = await el.evaluate(
                (e) => ({ name: (e.getAttribute("aria-label") ?? (e as HTMLElement).innerText ?? "").trim().slice(0, 80), inForm: !!e.closest("form") }),
                undefined,
                { timeout: 1_000 },
            );
            // Form buttons submit data; unnamed or destructive-sounding controls are never clicked.
            if (!info.name || info.inForm || UNSAFE_NAME.test(info.name) || refuse?.({ name: info.name, url: pageUrl }) || probed.has(info.name)) continue;
            if (!(await el.isVisible())) continue;
            probed.add(info.name);
            tried++;
            await el.click({ timeout: 2_000 });
            await page.waitForTimeout(300);
            const now = page.url();
            if (normalizeUrl(now, pageUrl) !== normalizeUrl(pageUrl, pageUrl)) out.push({ url: now, name: info.name });
            else
                for (const l of await readLinks(page))
                    if (!before.has(l.href) && shown.length < 60) {
                        before.add(l.href);
                        shown.push(l);
                    }
            if (now !== pageUrl) {
                await backTo(page, pageUrl);
            }
            await page.keyboard.press("Escape").catch(() => undefined);
        } catch {
            /* not clickable; move on */
        }
    }
    return { routes: out, links: shown };
}

/**
 * Reach `target` by loading its parent and clicking the link/control it was found through. Only
 * succeeds when the click produces the URL *without* a document load, i.e. it is a client-side
 * route; returns the parent's status, or null.
 */
async function replayClickPath(page: Page, via: ClickPath, target: string): Promise<number | null> {
    try {
        const resp = await page.goto(via.parent, { waitUntil: "domcontentloaded", timeout: 30_000 });
        await settle(page);
        const status = resp?.status() ?? 0;
        if (status >= 400) return null;
        await markDocument(page);
        const clicked = await page.evaluate(
            ({ href, name, sel }) => {
                const els = href
                    ? Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]")).filter((a) => a.href === href)
                    : Array.from(document.querySelectorAll<HTMLElement>(sel)).filter((e) => (e.getAttribute("aria-label") ?? e.innerText ?? "").trim().slice(0, 80) === name);
                els[0]?.click();
                return els.length > 0;
            },
            { href: via.href, name: via.name, sel: ROUTE_CANDIDATES },
        );
        if (!clicked) return null;
        for (let i = 0; i < 30 && normalizeUrl(page.url(), target) !== target; i++) await page.waitForTimeout(100);
        if (normalizeUrl(page.url(), target) !== target || !(await sameDocument(page))) return null;
        await settle(page, 2_000);
        return status;
    } catch {
        return null;
    }
}

/**
 * The probe actions a page's results record (N3, an estimate of the browser actions a reuse avoided): interactions + menus + dialogs +
 * revealed + the conditional and validation entries of its forms.
 */
export function probeActions(p: PageProbes): number {
    return p.interactions.length + p.menus.length + p.dialogs.length + p.revealed.length + p.conditional.reduce((n, c) => n + (c?.length ?? 0), 0) + p.validation.reduce((n, f) => n + f.filter(Boolean).length, 0);
}

/** A link's row without its numbers: two orders in different states differ ("shipped", "pending"), two in the same state do not. */
const rowKey = (row?: string) => (row ?? "").toLowerCase().replace(/\d+/g, "").replace(/\s+/g, " ").trim();

/**
 * Which queued address to open next: the first, unless an address of its pattern was already opened from a row like its own and a later
 * one of that pattern sits in a row not opened yet (bench-practice-6: the newest orders listed first filled the cap, so the shipped and
 * delivered ones were never seen). The per-pattern cap stays; only which records fill it changes.
 */
export function nextIndex(queue: ReadonlyArray<{ pat: string; row?: string }>, opened: ReadonlyArray<{ pat: string; row?: string }>): number {
    const first = queue[0];
    if (!first) return 0;
    const rows = new Set(opened.filter((o) => o.pat === first.pat).map((o) => rowKey(o.row)));
    if (!rows.has(rowKey(first.row))) return 0;
    const i = queue.findIndex((q) => q.pat === first.pat && !rows.has(rowKey(q.row)));
    return i < 0 ? 0 : i;
}

/** Captcha pages already reported in this run: each survey identity crawls with the run's context, and one warning a page is enough. */
const captchasSaid = new WeakMap<EngineContext, Set<string>>();

/** The captcha warning for a page, once a run. */
export function sayCaptcha(ctx: EngineContext, captcha: CaptchaKind, url: string): void {
    const path = new URL(url).pathname;
    const said = captchasSaid.get(ctx) ?? new Set<string>();
    captchasSaid.set(ctx, said);
    if (said.has(path)) return;
    said.add(path);
    ctx.emit({ stage: "discovery", kind: "captcha_found", level: "warn", message: captchaMessage(captcha, path), data: { url, captcha } });
}

export async function crawl(session: BrowserSession, ctx: EngineContext, opts: CrawlOptions): Promise<CrawlResult> {
    const { page } = session;
    watchSockets(page);
    const origin = new URL(opts.startUrl).origin;
    type Source = "sitemap" | "revealed" | "known";
    const queue: Array<{ url: string; pat: string; depth: number; from?: string; label?: string; via?: ClickPath; source?: Source; row?: string }> = [];
    /** The addresses opened, with the row each link sat in (nextIndex). */
    const opened: Array<{ pat: string; row?: string }> = [];
    const seen = new Set<string>();
    /** Normalised URLs actually rendered (after redirects), so a redirect target isn't recorded twice. */
    const visited = new Set<string>();
    const probed = new Set<string>();
    const patternCount = new Map<string, number>();
    const pages: PageModel[] = [];
    const navigation: NavigationEdge[] = [];
    const transitions: CrawlTransition[] = [];
    /** Address asked for -> where the app really landed (redirects), so a transition points at the page that was seen. */
    const landed = new Map<string, string>();
    let skipped = 0;
    /** Pages visited that only one source led to (one plain event each at the end). */
    const foundBy: Record<Source, number> = { sitemap: 0, revealed: 0, known: 0 };
    let renewals = 0;
    /** Signing in again did not work, or was done MAX_RENEWALS times: the rest is explored as it comes (said once). */
    let renewalOff = false;
    let signedOut: string | undefined;
    /** Whether the site shows a "not found" page for an address it cannot have, asked once for paths and once for hash routes. */
    const missingNotFound = new Map<string, Promise<boolean>>();
    /** The pages that showed each document (documentKey), and at how many addresses. */
    const shown = new Map<string, { title: string; pages: PageModel[]; at: Set<string> }>();
    /** The page sent the crawl to the sign-in form (or answered 401). */
    const sentToSignIn = async (status: number, wanted: string) => status === 401 || (normalizeUrl(page.url(), opts.startUrl) !== wanted && (await hasPasswordField(page)));
    const understand = opts.pageUnderstanding !== false;
    const known = understand ? opts.known : undefined;
    let offSaid = false;
    /** Known pages that answered with an error now (removed since the last exploration). */
    let knownGone = 0;
    /** Reuse was switched off for the rest of the run (spot check or too many changed pages): said once, as a warning. */
    const sayOff = () => {
        if (!known?.off || offSaid) return;
        offSaid = true;
        const n = known.reused.length;
        ctx.emit({
            stage: "discovery",
            kind: "reuse_off",
            level: "warn",
            message: `Reuse of the last exploration is off for the rest of this run: ${known.off}. Every page is tried again${n ? `, including the ${n} whose results were already taken` : ""}.`,
            data: { reason: known.off, changed: known.changedPaths.length, spotChecked: known.spotChecked, changedPaths: known.changedPaths.slice(0, 20) },
        });
    };

    const enqueue = (raw: string, depth: number, from?: string, label?: string, via?: ClickPath, source?: Source, row?: string): boolean => {
        const url = normalizeUrl(raw, opts.startUrl);
        if (!url || seen.has(url)) return false;
        const u = new URL(url);
        if (u.origin !== origin) return false;
        if (ASSET_EXT.test(u.pathname) || DANGEROUS.test(u.pathname + u.search + u.hash) || opts.refuse?.({ ...(label ? { name: label } : {}), url })) {
            skipped++;
            return false;
        }
        if (opts.includePaths?.length && !inIncludedPaths(u.pathname, opts.includePaths) && depth > 0) {
            skipped++;
            return false;
        }
        seen.add(url);
        queue.push({ url, pat: urlPattern(url), depth, from, label, via, source, ...(row ? { row } : {}) });
        return true;
    };

    enqueue(opts.startUrl, 0);
    for (const seed of opts.seedUrls ?? []) enqueue(seed, 0);
    // The pages the last exploration knew, at the depth it found them: deep pages without walking the menus again.
    for (const k of known?.seeds() ?? []) enqueue(k.url, k.depth, k.via?.from, k.via?.label, undefined, "known");
    // Half the budget at most, so a big sitemap (a blog, a catalogue) cannot crowd out what the app links to; queued after the start page's
    // own links (below), so the pages the app links to come first.
    let sitemap: string[] | undefined = await sitemapUrls(session, origin, Math.max(15, Math.floor(opts.maxPages / 2)));
    const queueSitemap = () => {
        for (const u of sitemap ?? []) enqueue(u, 1, undefined, undefined, undefined, "sitemap");
        sitemap = undefined;
    };
    if (!queue.length) queueSitemap();

    while (queue.length && pages.length < opts.maxPages) {
        throwIfAborted(ctx.signal);
        const next = queue.splice(nextIndex(queue, opened), 1)[0]!;
        // Already read: a link that redirected here was opened first (/account to /account/profile, /about to /en-US/about).
        if (visited.has(next.url)) continue;
        const pat = next.pat;
        const slug = slugPattern(next.url);
        if ((patternCount.get(pat) ?? 0) >= opts.maxPerPattern || (slug && (patternCount.get(slug) ?? 0) >= opts.maxPerPattern * 2)) {
            skipped++;
            continue;
        }

        const consoleErrors: string[] = [];
        const onConsole = (m: { type(): string; text(): string }) => {
            if (m.type() === "error" && consoleErrors.length < 5) consoleErrors.push(m.text().slice(0, 200));
        };
        // URLs the app moves to on its own while we are on this page (client-side redirects, pushState
        // after a toggle click) — these never appear as <a href>.
        const moved: string[] = [];
        const onNavigated = (f: Frame) => {
            if (f === page.mainFrame() && moved.length < 50) moved.push(f.url());
        };
        page.on("console", onConsole);
        const uncaughtErrors = watchUncaughtErrors(page, origin);
        page.on("framenavigated", onNavigated);
        session.network.setCurrentPage(next.url);

        try {
            const t0 = Date.now();
            let status = await load(page, next.url);
            // Signed in, and this page sent us to the sign-in form (or answered 401): the session ended, unless a page the sign-in opened
            // still opens (then only this page is closed to the account). Signed in again, up to MAX_RENEWALS times.
            if (opts.relogin && !renewalOff && (await sentToSignIn(status, next.url))) {
                const signedInUrl = opts.signedInUrl ? normalizeUrl(opts.signedInUrl, opts.startUrl) : null;
                // Only a positive sign proves it: a public landing page ("/" of a shop) opens without a password field signed out too.
                if (signedInUrl && !(await sentToSignIn(await load(page, signedInUrl), signedInUrl)) && (await offersSignOut(page))) {
                    status = await load(page, next.url);
                } else if (renewals < MAX_RENEWALS && (await opts.relogin().catch(() => false))) {
                    renewals++;
                    ctx.emit({ stage: "discovery", kind: "session_renewed", message: "Signed in again after the session ended" });
                    status = await load(page, next.url);
                } else {
                    renewalOff = true;
                    signedOut = renewals < MAX_RENEWALS ? "the session ended and signing in again did not work" : `the session ended again after ${MAX_RENEWALS} renewals`;
                    ctx.emit({ stage: "discovery", kind: "session_lost", level: "warn", message: `${signedOut[0]!.toUpperCase()}${signedOut.slice(1)}; the rest is explored signed out` });
                }
            }
            // A page the last exploration knew that is gone now is left out: it is a broken link only when a page links to it now, and then
            // that link brings it back (and it is recorded as any broken page is).
            if (status >= 400 && next.source === "known") {
                seen.delete(next.url);
                skipped++;
                knownGone++;
                continue;
            }
            if (status >= 400 && next.via) {
                // Typical SPA on a static host: the route only exists client-side, so click to it instead.
                const replayed = await replayClickPath(page, next.via, next.url);
                status = replayed ?? (await load(page, next.url));
            }
            const finalUrl = normalizeUrl(page.url(), opts.startUrl);
            if (finalUrl && finalUrl !== next.url) {
                if (visited.has(finalUrl)) {
                    skipped++;
                    continue;
                }
                seen.add(finalUrl);
                visited.add(finalUrl);
                landed.set(next.url, finalUrl);
            }
            visited.add(next.url);
            // The page's own errors as it loaded: what the crawl does to it from here on (covering fields for a picture, under a
            // Content-Security-Policy that refuses the cover's style) is not the page's (else every page would look failing).
            const loadErrors = [...consoleErrors];
            // An error the page also logged (console.error(err), then thrown on) is one error.
            for (const text of await uncaughtErrors()) if (!loadErrors.some((e) => e.includes(text.slice(0, 150)))) loadErrors.push(text.slice(0, 200));
            // The Explorer view (only when someone watches): the page that just opened.
            await ctx.frames?.capture(page, { note: activityLine({ kind: "opened", url: page.url() }), phase: "exploring", pagesSeen: pages.length + 1 });

            // Calls from here on (probes, late loads) belong to the page landed on, not the address asked for.
            session.network.setCurrentPage(page.url());
            const model = await extractPage(page, next.url, next.depth, status, Date.now() - t0, understand);
            model.consoleErrors = loadErrors.slice(-5);
            // A single-page app answers every address with its page and shows its own "Page not found" view (status 200): when it does the
            // same for an address it cannot have, this page is that view (a broken link), not a page of the app.
            if (model.type !== "error" && status < 400 && (await saysNotFound(page))) {
                const kind = routeHash(new URL(page.url()).hash) ? "hash" : "path";
                if (!missingNotFound.has(kind)) missingNotFound.set(kind, missingSaysNotFound(session, page.url()));
                if (await missingNotFound.get(kind)) model.type = "error";
            }
            // One document at several addresses of different pages is the site's outage, maintenance or block page (www.mozilla.org's
            // "temporarily unavailable", answered 200 at 25 addresses), not those pages: all of them are error pages, so none is checked. Home
            // (the first page) is always kept: many sites show it at addresses they do not have (/careers) or at a few of its own (/home, /en).
            // An address with a sort or search value is the same page; a sign-in form shown in place of each page stays a sign-in page.
            if (model.type !== "error" && model.type !== "login" && model.type !== "register" && status < 400) {
                const key = await documentKey(page);
                if (key) {
                    const doc = shown.get(key) ?? { title: model.title, pages: [], at: new Set<string>() };
                    shown.set(key, doc);
                    doc.pages.push(model);
                    doc.at.add(routePath(model.url).replace(/\/+$/, "") || "/");
                    if (doc.at.size >= SAME_DOCUMENT_ADDRESSES) for (const p of doc.pages) if (p !== pages[0]) p.type = "error";
                }
            }
            // Same-origin frames (a frameset back office, an embedded admin panel) are pages of their own: their links and forms are read there.
            const frames: Array<{ url: string; name: string }> = [];
            for (const f of page.mainFrame().childFrames().slice(0, FRAME_READ_LIMITS.frames)) frames.push({ url: f.url(), name: f.name() || (await f.title().catch(() => "")) || "frame" });
            // Before any probe opens a menu or types into a field: the page as it opened, its secret fields covered (or no picture).
            await opts.thumbnails?.take(page, model);
            // The calls made while loading are recorded under the address asked for, those after under the one landed on (a redirect).
            const keys = [pageKey(next.url), pageKey(page.url())];
            model.apiCalls = session.network
                .getDiscoveredEndpoints()
                .filter((e) => keys.some((k) => e.usedIn.includes(k)))
                .map((e) => `${e.method} ${e.path}${e.graphql ? ` ${e.graphql.operation}` : ""}`);
            // A page with a captcha stops this path: nothing on it is tried and its links are not followed (hard sign-ins, ../auth/captcha.ts).
            const captcha = await detectCaptcha(page);
            if (captcha) sayCaptcha(ctx, captcha, page.url());
            let hidden: Array<{ text: string; href: string }> = [];
            const probing = model.type !== "error" && !captcha;
            // An unchanged known page takes its earlier probe results (a spot check probes it anyway and compares); every other is probed.
            const decision = probing && known ? known.decide(model) : ({ kind: "probe" } as const);
            if (decision.kind === "reuse") hidden = known!.take(model, decision.known);
            else if (probing) {
                hidden = await probePage(session, model, probed, opts.refuse, understand);
                if (decision.kind === "spot") known!.check(model, decision.known);
            }
            sayOff();
            await ctx.frames?.capture(page, { note: activityLine({ kind: "read", links: model.links.length }), phase: "exploring", pagesSeen: pages.length + 1 });

            patternCount.set(pat, (patternCount.get(pat) ?? 0) + 1);
            opened.push(next);
            if (slug) patternCount.set(slug, (patternCount.get(slug) ?? 0) + 1);
            pages.push(model);
            if (next.source) foundBy[next.source]++;
            if (next.from) navigation.push({ from: next.from, to: model.path, label: next.label ?? "" });
            ctx.emit({
                stage: "discovery",
                kind: "page_visited",
                message: `Visited ${model.path} (${model.type}, ${model.forms.length} forms, ${model.components.length} controls)${model.reusedFrom ? `; unchanged since ${model.reusedFrom.at.slice(0, 10)}, so its menus, conditional fields and validation messages were taken from then` : ""}`,
                data: { url: model.url, status, depth: next.depth, type: model.type, ...(model.reusedFrom ? { reusedFrom: model.reusedFrom.at } : {}), ...(model.thumbnail ? { thumbnail: model.thumbnail } : {}) },
            });

            const here = normalizeUrl(model.url, opts.startUrl) ?? next.url;
            const note = (href: string, label: string, via: CrawlTransition["via"]) => {
                const to = normalizeUrl(href, opts.startUrl);
                if (to && to !== here && new URL(to).origin === origin && transitions.length < MAX_TRANSITIONS) transitions.push({ from: here, to, label, via });
            };
            if (!captcha) {
                for (const l of model.links) note(l.href, l.text, "link");
                for (const l of hidden) note(l.href, l.text, "menu");
            }
            if (next.depth < opts.maxDepth && !captcha) {
                const d = next.depth + 1;
                for (const l of model.links) enqueue(l.href, d, model.path, l.text, { parent: model.url, href: l.href }, undefined, l.row);
                for (const l of hidden) if (new URL(l.href).origin === origin) enqueue(l.href, d, model.path, l.text, undefined, "revealed");
                const { routes, links: shown } = model.type !== "error" ? await probeClientRoutes(page, page.url(), probed, opts.refuse) : { routes: [], links: [] };
                for (const r of routes) {
                    note(r.url, r.name, "click");
                    enqueue(r.url, d, model.path, r.name, { parent: model.url, name: r.name });
                }
                for (const l of shown) {
                    note(l.href, l.text, "menu");
                    if (new URL(l.href).origin === origin) enqueue(l.href, d, model.path, l.text, undefined, "revealed");
                }
                for (const f of frames) enqueue(f.url, d, model.path, f.name);
                for (const u of moved) enqueue(u, d, model.path, "");
            }
        } catch (err) {
            skipped++;
            const lost = session.lostReason();
            if (lost) {
                // Every page after this one would fail the same way: one warning, and the crawl ends with what it found.
                ctx.emit({ stage: "discovery", kind: "discovery_browser_crashed", level: "warn", message: `${lost} while loading ${next.url}; exploring stopped with the ${pages.length} pages found so far` });
                break;
            }
            // A download (an invoice, a PDF answered as an attachment): the browser saves a file, there is no page to read. Not a failure.
            if (/Download is starting/i.test(err instanceof Error ? err.message : String(err))) continue;
            ctx.emit({
                stage: "discovery",
                kind: "page_failed",
                level: "warn",
                message: `Could not load ${next.url}: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`,
            });
        } finally {
            page.off("console", onConsole);
            page.off("framenavigated", onNavigated);
            queueSitemap();
        }
    }
    skipped += queue.length;
    for (const doc of shown.values()) {
        if (doc.at.size < SAME_DOCUMENT_ADDRESSES) continue;
        const at = [...doc.at];
        const home = doc.pages.find((p) => p === pages[0]);
        ctx.emit({
            stage: "discovery",
            kind: "same_page_many_addresses",
            level: "warn",
            message: `The site showed the same page${doc.title ? ` ("${doc.title.slice(0, 80)}")` : ""} at ${at.length} different addresses (${at.slice(0, 5).join(", ")}${at.length > 5 ? ` and ${at.length - 5} more` : ""}). ${home ? `It may show this page for addresses it does not have, or it may have been down, or showing a maintenance or block page, so only ${home.path} was kept for the checks.` : "It may have been down, or showing a maintenance or block page, so these pages were not checked."}`,
            data: { title: doc.title, paths: at.slice(0, 50) },
        });
    }
    // Reuse was switched off after some pages had taken earlier results: those are probed now, so nothing in this run rests on them.
    if (known?.off && known.reused.length) {
        const again = known.reused.splice(0);
        let done = 0;
        for (const p of again) {
            throwIfAborted(ctx.signal);
            try {
                session.network.setCurrentPage(p.url);
                const status = await load(page, p.url);
                if (status >= 400 || normalizeUrl(page.url(), opts.startUrl) !== normalizeUrl(p.url, opts.startUrl)) throw new Error(`it answered ${status} or moved to ${page.url()}`);
                clearProbes(p);
                delete p.reusedFrom;
                const links = await probePage(session, p, probed, opts.refuse, understand);
                const here = normalizeUrl(p.url, opts.startUrl)!;
                for (const l of links) {
                    const to = normalizeUrl(l.href, opts.startUrl);
                    if (to && to !== here && new URL(to).origin === origin && transitions.length < MAX_TRANSITIONS) transitions.push({ from: here, to, label: l.text, via: "menu" });
                }
                done++;
            } catch (err) {
                // Not probed again: it keeps the earlier results and says so (reusedFrom), never shown as tried this run.
                known.reused.push(p);
                ctx.emit({ stage: "discovery", kind: "page_failed", level: "warn", message: `Could not try ${p.path} again: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}; it keeps the results of ${p.reusedFrom?.at.slice(0, 10) ?? "the last exploration"}`, data: { reprobeFailed: true, path: p.path } });
            }
        }
        if (done) ctx.emit({ stage: "discovery", kind: "reuse_reprobed", message: `Tried again the ${done} ${done === 1 ? "page" : "pages"} whose earlier results were taken before reuse was switched off.`, data: { pages: done } });
    }
    if (known?.reused.length) {
        const n = known.reused.length;
        const since = known.since()!.slice(0, 10);
        const list = known.reused.slice(0, 8).map((p) => p.path).join(", ");
        ctx.emit({
            stage: "discovery",
            kind: "probes_reused",
            message: `reused: ${n} ${n === 1 ? "page" : "pages"} unchanged since ${since}. Their menus, tabs, conditional fields and validation messages were taken from then, not tried again this run (${list}${n > 8 ? ` and ${n - 8} more` : ""}). ${known.spotChecked} ${known.spotChecked === 1 ? "page was" : "pages were"} spot-checked and matched.`,
            data: {
                pages: n,
                since: known.since(),
                spotChecked: known.spotChecked,
                expired: known.expired,
                changed: known.changedPaths.length,
                paths: known.reused.slice(0, 50).map((p) => p.path),
                changedPaths: known.changedPaths.slice(0, 20),
                actionsSkipped: known.reused.reduce((sum, p) => sum + probeActions(probesOf(p)), 0),
            },
        });
    }
    if (foundBy.known || knownGone) {
        const gone = knownGone ? `; ${knownGone} ${knownGone === 1 ? "is" : "are"} gone now and ${knownGone === 1 ? "was" : "were"} left out` : "";
        ctx.emit({ stage: "discovery", kind: "pages_from_memory", message: `Started from ${foundBy.known} ${foundBy.known === 1 ? "page" : "pages"} the last exploration knew${gone}`, data: { pages: foundBy.known, gone: knownGone } });
    }
    if (foundBy.sitemap) ctx.emit({ stage: "discovery", kind: "pages_from_sitemap", message: `Found ${foundBy.sitemap} ${foundBy.sitemap === 1 ? "page" : "pages"} from the sitemap` });
    if (foundBy.revealed) ctx.emit({ stage: "discovery", kind: "pages_from_menus", message: `Found ${foundBy.revealed} ${foundBy.revealed === 1 ? "page" : "pages"} behind menus, tabs and "Load more"` });
    for (const t of transitions) t.to = landed.get(t.to) ?? t.to;
    return { pages, navigation, transitions, skipped, ...(signedOut ? { signedOut } : {}) };
}

/**
 * The probes of a page as read now: open its menus, tabs and dialogs, try its choices for fields that appear and (with page understanding)
 * read its validation messages. Returns the links the menus revealed. With page understanding, the page records them and when it was probed.
 */
async function probePage(session: BrowserSession, model: PageModel, probed: Set<string>, refuse: Refuse | undefined, understand: boolean): Promise<Array<{ text: string; href: string }>> {
    const { page } = session;
    const { revealed, links } = await exploreSafeInteractions(page, page.url(), model.links, model.forms, probed, understand, refuse, understand ? { structures: model as PageModel & PageStructures, network: session.network, interactions: (model.interactions = []) } : undefined);
    model.revealed = revealed;
    await probeConditionalFields(page, model.forms, refuse);
    if (understand) {
        await probeValidation(session, page.url(), model.forms, refuse);
        model.revealedLinks = links.slice(0, 60);
        model.probedAt = new Date().toISOString();
        model.reuses = 0;
    }
    return links;
}

const SITEMAP_FILES = 6;

/**
 * Page addresses from the site's sitemaps: /sitemap.xml and any named in robots.txt, following a sitemap index one
 * level down. Same origin only (checked by the caller), at most `cap` addresses.
 */
export async function sitemapUrls(session: BrowserSession, origin: string, cap: number): Promise<string[]> {
    const get = async (url: string): Promise<string> => {
        try {
            const res = await session.context.request.get(url, { timeout: 5_000 });
            return res.ok() ? (await res.text()).slice(0, 2_000_000) : "";
        } catch {
            return "";
        }
    };
    const files = [`${origin}/sitemap.xml`];
    for (const m of (await get(`${origin}/robots.txt`)).matchAll(/^\s*sitemap:\s*(\S+)/gim)) {
        try {
            const u = new URL(m[1]!, origin);
            if (u.origin === origin && !files.includes(u.href)) files.push(u.href);
        } catch {
            /* not an address */
        }
    }
    const out: string[] = [];
    for (let i = 0; i < files.length && i < SITEMAP_FILES && out.length < cap; i++) {
        const xml = await get(files[i]!);
        if (!/<(urlset|sitemapindex)\b/i.test(xml)) continue;
        const locs = [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\s\]]+)/g)].map((m) => m[1]!.replace(/&amp;/g, "&"));
        if (/<sitemapindex\b/i.test(xml)) {
            for (const l of locs) if (!files.includes(l) && URL.canParse(l) && new URL(l).origin === origin) files.push(l);
        } else {
            for (const l of locs) if (out.length < cap && !out.includes(l)) out.push(l);
        }
    }
    return out;
}

/** Pages the signed-out pass may visit at most (within the crawl's own cap). */
export const SIGNED_OUT_PAGES = 8;

/**
 * After a signed-in crawl: one short pass signed out, in a fresh browser session with no sign-in, so the model also has the sign-in page
 * the crawl signed in on (with its form) and the public pages the signed-in navigation hides (welcome, sign-in, create account). It starts
 * on the sign-in page, goes one link deep, and uses the crawl's own rules (nothing dangerous is followed, no form is sent; only the
 * validation probe types, with the network shut). A page whose address pattern the crawl already has is not added again. Together the
 * pages stay within `maxPages`. Returns how many pages were added; a pass that fails adds nothing and says so.
 */
export async function addSignedOutPages(
    result: CrawlResult,
    ctx: EngineContext,
    o: { launch: () => Promise<BrowserSession>; startUrl: string; signInPath?: string; maxPages: number; maxPerPattern: number; includePaths?: string[]; refuse?: Refuse; pageUnderstanding?: boolean },
): Promise<number> {
    const room = Math.min(SIGNED_OUT_PAGES, o.maxPages - result.pages.length);
    if (room <= 0) return 0;
    const signIn = o.signInPath ? normalizeUrl(o.signInPath, o.startUrl) : null;
    const known = new Set(result.pages.map((p) => urlPattern(p.url)));
    let session: BrowserSession | undefined;
    try {
        session = await o.launch();
        const extra = await crawl(session, ctx, {
            startUrl: signIn ?? o.startUrl,
            seedUrls: signIn ? [o.startUrl] : undefined,
            maxPages: room + Math.min(known.size, SIGNED_OUT_PAGES),
            maxDepth: 1,
            maxPerPattern: o.maxPerPattern,
            ...(o.includePaths ? { includePaths: o.includePaths } : {}),
            ...(o.refuse ? { refuse: o.refuse } : {}),
            ...(o.pageUnderstanding === false ? { pageUnderstanding: false } : {}),
        });
        const fresh = extra.pages.filter((p) => !known.has(urlPattern(p.url))).slice(0, room);
        result.pages.push(...fresh);
        const paths = new Set(result.pages.map((p) => p.path));
        const edge = new Set(result.navigation.map((n) => `${n.from}\n${n.to}\n${n.label}`));
        for (const n of extra.navigation) if (paths.has(n.from) && paths.has(n.to) && !edge.has(`${n.from}\n${n.to}\n${n.label}`)) result.navigation.push(n);
        for (const t of extra.transitions) if (result.transitions.length < MAX_TRANSITIONS) result.transitions.push(t);
        if (fresh.length) ctx.emit({ stage: "discovery", kind: "signed_out_pages", message: `Found ${fresh.length} ${fresh.length === 1 ? "page" : "pages"} signed out (${fresh.map((p) => p.path).slice(0, 5).join(", ")})` });
        return fresh.length;
    } catch (e) {
        ctx.emit({ stage: "discovery", kind: "signed_out_pass_failed", level: "warn", message: `The signed-out pages could not be read: ${redactText(e instanceof Error ? e.message.split("\n")[0] : String(e), 200)}` });
        return 0;
    } finally {
        await session?.close().catch(() => undefined);
    }
}
