/**
 * Page health checks: what a page does while it loads, judged deterministically (no LLM).
 *
 * One source of truth: `HEALTH_HELPER_SOURCE` is plain JavaScript. The Playwright generator pastes it
 * verbatim into every script that contains a health assert (so a downloaded script runs on its own),
 * and `loadHealthRuntime()` compiles the very same text for the live interpreter and for tests, so
 * the script and the engine can never disagree about a failure message.
 *
 * Semantics (assert checks, none takes `expected`):
 * "The site" is the page's own site (healthSite): its host without "www.", its subdomains such as api., either scheme.
 *  - noConsoleErrors   uncaught page errors + console.error from the site's own scripts, minus known noise (favicon,
 *                      browser extensions, analytics / tag-manager hosts, "Failed to load resource" which
 *                      noFailedRequests already covers). A third-party script's errors are not the page's; a host
 *                      the page's HTML loads a <script src> from (the app's bundle on a CDN) counts as the site's.
 *  - noFailedRequests  requests to the site that failed (network error) or answered HTTP >= 400; the host the page's HTML loads
 *                      its own scripts from counts too, for scripts and styles only (the app's bundle on a CDN); a script of
 *                      such a host is said as one from another host. What noMixedContent lists is not listed again.
 *                      5xx is "high", 4xx "medium". Aborted requests (navigated away) are ignored, and so is
 *                      a background fetch refused with 401 / 403 (a visitor asking /api/me).
 *  - noBrokenLinks     <a href> to the site on the page (de-duplicated, at most 40, state-changing
 *                      looking paths such as /logout skipped) checked with HEAD (GET to confirm),
 *                      following redirects within the site; 404 / 410 / 5xx / unreachable are broken,
 *                      2xx / 3xx / 401 / 403 are fine, except a 2xx page that says "not found" on a single-page app.
 *                      Also every picture on the page that did not load, from any host (lazy ones loaded first).
 *  - noMixedContent    http:// subresources on an https page (requests, blocked-content console
 *                      messages and http:// attributes in the DOM).
 *  - pageBasics        <title>, <html lang>, viewport meta, exactly one <h1> (all "low").
 * The collector must be installed before the first navigation (`installHealthCollector`).
 */
import type { Page } from "@playwright/test";

/** First words of every health failure; healthFinding keys on it. */
export const HEALTH_FAILURE_PREFIX = "Page health check failed:";

export const HEALTH_CHECKS = ["noConsoleErrors", "noFailedRequests", "noBrokenLinks", "noMixedContent", "pageBasics"] as const;
export type HealthCheck = (typeof HEALTH_CHECKS)[number];

export const isHealthCheck = (c: string): c is HealthCheck => (HEALTH_CHECKS as readonly string[]).includes(c);

/** Lines kept per failure: the runner truncates step errors at 800 characters, so whole lines are kept within HEALTH_MAX_CHARS. */
export const HEALTH_MAX_LINES = 5;
export const HEALTH_MAX_CHARS = 760;
export const HEALTH_MAX_LINKS = 40;

/**
 * Plain JavaScript, under its own `name` (the input check pastes it too, and two helpers in one script never declare the same function).
 * The site an address belongs to: the host without "www." and, for a domain name, its last two labels (three under co.uk-style
 * suffixes and under shared hosts such as vercel.app, where each app owns its own first label), so the app's api. subdomain and a move to
 * www. or https stay the same site. An IP address or localhost is one site on every port (an app on :5174 with its API on :4000).
 * "" for an address that is not http(s).
 */
export const siteSource = (name: string) => String.raw`function ${name}(u) {
    try {
        const x = new URL(u);
        if (!/^https?:$/.test(x.protocol)) return "";
        const h = x.hostname.replace(/^www\./, "");
        if (!h.includes(".") || /^[\d.]+$|^\[/.test(h)) return h;
        const l = h.split(".");
        const shared = /\.(?:vercel\.app|netlify\.app|herokuapp\.com|onrender\.com|github\.io|gitlab\.io|pages\.dev|workers\.dev|web\.app|firebaseapp\.com|appspot\.com|azurewebsites\.net|azurestaticapps\.net|fly\.dev|railway\.app|glitch\.me|replit\.app|surge\.sh|ngrok-free\.app|trycloudflare\.com)$/i;
        const cc = l.length > 2 && ((l[l.length - 1].length === 2 && /^(?:co|com|net|org|gov|edu|ac)$/.test(l[l.length - 2])) || shared.test(h));
        return l.slice(cc ? -3 : -2).join(".");
    } catch (e) { return ""; }
}`;

/**
 * Self-contained, dependency-free helper. Uses only the Playwright `page` it is given.
 * Keep it free of backticks and "${": it lives in a template literal and is evaluated with `new Function`.
 */
export const HEALTH_HELPER_SOURCE = String.raw`const HEALTH_PREFIX = ${JSON.stringify(HEALTH_FAILURE_PREFIX)};
const HEALTH_MAX_LINES = ${HEALTH_MAX_LINES};
const HEALTH_MAX_CHARS = ${HEALTH_MAX_CHARS};
const HEALTH_MAX_LINKS = ${HEALTH_MAX_LINKS};
// Known noise: not the application's own defects.
const HEALTH_TAG_URL = /favicon\.ico|apple-touch-icon|\/\.well-known\/|(?:chrome|moz|safari)-extension:|google-analytics|googletagmanager|doubleclick|googlesyndication|connect\.facebook|facebook\.net|hotjar|clarity\.ms|segment\.(?:io|com)|mixpanel|amplitude|plausible\.io|matomo|cloudflareinsights/i;
// Error-monitoring agents wrap the page's timers, handlers and console.error, so they sit in the stack of the app's own errors and the
// browser reports the app's console.error at the agent's file: their requests are noise, but an error is judged by where it was thrown.
const HEALTH_WRAPPER_URL = /newrelic|nr-data\.net|datadoghq|fullstory|sentry\.io|sentry-cdn\.com/i;
const HEALTH_NOISE_URL = new RegExp(HEALTH_TAG_URL.source + "|" + HEALTH_WRAPPER_URL.source, "i");
// Widgets embedded with a <script src> in the HTML (payments, captchas, maps, video, chat): another company's script, not the app's bundle.
const HEALTH_WIDGET_URL = /js\.stripe\.com|stripe\.network|google\.com\/recaptcha|gstatic\.com|maps\.googleapis\.com|apis\.google\.com|youtube\.com|ytimg\.com|vimeo\.com|paypal\.com|paypalobjects\.com|calendly\.com|intercom|hs-scripts|zdassets|crisp\.chat|tawk\.to|hcaptcha\.com|challenges\.cloudflare\.com/i;
const HEALTH_NOISE_TEXT = /^Failed to load resource|(?:chrome|moz|safari)-extension:|ResizeObserver loop|^Script error\.?$/i;
// Links that look like they change state when fetched are never requested: judged on the path and the query (OpenCart signs out at
// index.php?route=account/logout, Devise at /users/sign_out), since the request carries the page's own sign-in. So are cart links
// (WooCommerce ?add-to-cart=12, Shopify /cart/add?id=) and any link that carries a one-time token or nonce: it is there to guard an
// action (WordPress's post.php?action=trash&_wpnonce=…, an e-mail confirmation ?token=…).
const HEALTH_RISKY_PATH = /(?:^|[\/_?&=.-])(?:log[-_]?out|sign[-_]?out|log[-_]?off|sign[-_]?off|delete|remove|destroy|unsubscribe|cancel|reset|add[-_]?to[-_]?(?:cart|basket|bag|wishlist)|cart\/add)(?:$|[\/._?&=;-])/i;
const HEALTH_ACTION_QUERY = /[?&](?:_?wpnonce|nonce|_?token|csrf[\w-]*|authenticity_token)=/i;
function healthRisky(u) { return HEALTH_RISKY_PATH.test(u.pathname + u.search) || HEALTH_ACTION_QUERY.test(u.search); }

${siteSource("healthSite")}

/** Start collecting. Call once, before the first navigation of the page. */
function installHealthCollector(page, origin) {
    const site = healthSite(origin);
    const isOwn = (u) => site !== "" && healthSite(u) === site;
    // A script is the site's own on its site, or on a host the page's HTML loads a <script src> from (a bundle served from a CDN or
    // storage host). Read from the HTML as served: a widget a snippet adds later and an embedded frame's scripts stay another site's.
    const scriptHosts = new Set();
    const ownScript = (u) => { try { return isOwn(u) || scriptHosts.has(new URL(u).host); } catch (e) { return false; } };
    const where = (u) => { try { const p = new URL(u); return (p.host === new URL(origin).host ? "" : p.host) + p.pathname + p.search; } catch (e) { return String(u); } };
    const state = { origin, errors: [], failed: [], insecure: [], reading: [], ownScript, where };
    // The page the browser was on when something was reported (healthOnlyPage).
    const on = () => { try { return new URL(page.url()).pathname.replace(/\/+$/, "") || "/"; } catch (e) { return ""; } };
    page.on("response", (r) => {
        if (r.request().resourceType() !== "document" || r.frame() !== page.mainFrame()) return;
        state.reading.push(r.text().then((html) => {
            for (const m of html.matchAll(/<script\b[^>]*?\bsrc\s*=\s*["']?([^"'\s>]+)/gi)) {
                try { const u = new URL(m[1], r.url()); if (/^https?:$/.test(u.protocol) && !HEALTH_NOISE_URL.test(u.href) && !HEALTH_WIDGET_URL.test(u.href)) scriptHosts.add(u.host); } catch (e) { /* not an address */ }
            }
        }, () => undefined));
    });
    page.on("pageerror", (e) => {
        const text = String((e && e.message) || e || "");
        const scripts = String((e && e.stack) || "").match(/https?:\/\/[^\s)]+/g) || [];
        // Thrown inside a tag or monitoring script (its first frame) is noise; one that only passes through it is not.
        if (HEALTH_NOISE_TEXT.test(text) || (scripts.length && HEALTH_NOISE_URL.test(scripts[0]))) return;
        // Judged when asserted (ownScript): thrown where none of the site's own scripts take part (an embedded player or chat widget) is not the page's error.
        state.errors.push({ kind: "Uncaught error", text, scripts, at: on() });
    });
    page.on("console", (m) => {
        const text = m.text();
        if (m.type() !== "error") return;
        const mixed = /Mixed Content: .*?requested an insecure [\w -]+ '([^']+)'/.exec(text);
        if (mixed) { state.insecure.push(mixed[1]); return; }
        const loc = m.location();
        if (HEALTH_NOISE_TEXT.test(text) || (loc && loc.url && HEALTH_TAG_URL.test(loc.url))) return;
        // Reported at a monitoring agent's console wrapper, the caller is unknown: the page's own, unless the text names a tag or widget host.
        if (loc && HEALTH_WRAPPER_URL.test(loc.url || "") && (HEALTH_TAG_URL.test(text) || HEALTH_WIDGET_URL.test(text))) return;
        const at = loc && /^https?:/i.test(loc.url || "") && !HEALTH_WRAPPER_URL.test(loc.url) ? loc.url + (typeof loc.lineNumber === "number" ? ":" + (loc.lineNumber + 1) : "") : "";
        state.errors.push({ kind: "console.error", text, scripts: at ? [at] : [], at: on() });
    });
    // A failure on another host is kept with its address and judged when asserted (ownScript): the host the page's HTML loads its own
    // scripts from (the app's bundle and styles on a CDN) is the site's, but the HTML may not have been read yet when the failure comes.
    // Only scripts and styles: a picture or a call of that host may be a vendor's own (a widget missing from HEALTH_WIDGET_URL).
    const other = (u, request) => (isOwn(u) ? {} : { url: u, type: request.resourceType() });
    page.on("response", (r) => {
        const url = r.url();
        if (r.status() < 400 || HEALTH_NOISE_URL.test(url)) return;
        // A visitor refused data by a background call (GET /api/me answering 401) is the expected answer; access is the Security agent's.
        if ((r.status() === 401 || r.status() === 403) && /^(?:fetch|xhr)$/.test(r.request().resourceType())) return;
        // doc: the main frame's own page, which a check through a journey does not count when it is the journey's end (healthOnlyPage).
        const doc = r.request().resourceType() === "document" && r.frame() === page.mainFrame();
        state.failed.push({ method: r.request().method(), status: r.status(), where: where(url), at: on(), doc, ...other(url, r.request()) });
    });
    page.on("requestfailed", (r) => {
        const url = r.url();
        const reason = (r.failure() && r.failure().errorText) || "network error";
        if (HEALTH_NOISE_URL.test(url) || /ERR_ABORTED|NS_BINDING_ABORTED|cancelled|Load request cancelled/i.test(reason)) return;
        state.failed.push({ method: r.method(), status: 0, where: where(url), reason, at: on(), ...other(url, r) });
    });
    page.on("request", (r) => {
        const url = r.url();
        if (/^http:\/\//i.test(url) && r.resourceType() !== "document") state.insecure.push(url);
    });
    return state;
}

/**
 * A check through a journey (a11y/specs.ts throughJourney), or after a sign-in, judges the page it ends on, not the way there: what was reported while
 * the browser was on another page, and the journey's own submissions on this one that were refused (a 422 for the invalid coupon it means to
 * try), are dropped.
 * So is a 4xx the page itself answered: the journey that passed meant to open it (a "not found" page answers 404). A 5xx stays.
 */
function healthOnlyPage(health, path) {
    const own = (f) => f.doc && f.status < 500 && (f.where.split(/[?#]/)[0].replace(/\/+$/, "") || "/") === path;
    health.errors = health.errors.filter((e) => e.at === path);
    // A submission's refusal is the journey's own; its server error is not (a coupon the journey means to refuse answered 500).
    health.failed = health.failed.filter((f) => f.at === path && (f.method === "GET" || f.method === "HEAD" || f.status >= 500) && !own(f));
}

function healthClip(s, n) {
    const t = String(s).replace(/\s+/g, " ").trim();
    return t.length > n ? t.slice(0, n - 3) + "..." : t;
}
function healthPlural(n, one, many) { return n + " " + (n === 1 ? one : many || one + "s"); }

/**
 * One failure: a headline plus at most HEALTH_MAX_LINES "- [severity] detail" lines, whole ones within HEALTH_MAX_CHARS: the runner keeps
 * 800 characters of a step's error, and a cut there loses the last problems mid-sentence and the "...and N more" line.
 */
function healthFail(headline, lines) {
    let text = HEALTH_PREFIX + " " + headline;
    let n = 0;
    while (n < lines.length && n < HEALTH_MAX_LINES && (n === 0 || text.length + 1 + lines[n].length + (n + 1 < lines.length ? 24 : 0) <= HEALTH_MAX_CHARS)) text += "\n" + lines[n++];
    if (lines.length > n) text += "\n- ...and " + (lines.length - n) + " more";
    throw new Error(text);
}

async function healthSettle(page) {
    await page.waitForLoadState("load");
    // Single-page apps keep fetching after "load": wait for the network to go quiet, but never for long.
    await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => undefined);
}

async function healthLinkStatus(page, url) {
    const opts = { maxRedirects: 0, failOnStatusCode: false, timeout: 10000 };
    try {
        // Redirects are followed by hand (at most 5): only within the site, never to a state-changing looking path.
        for (let hop = 0; ; hop++) {
            let res = await page.request.head(url, opts);
            // Some servers answer HEAD badly: confirm anything suspicious with a GET before calling it broken.
            if (res.status() >= 400) res = await page.request.get(url, opts);
            const status = res.status();
            const to = status >= 300 && status < 400 && hop < 5 ? res.headers()["location"] : undefined;
            if (!to) return status;
            const next = new URL(to, url);
            if (healthSite(next.href) !== healthSite(url) || healthRisky(next)) return status;
            url = next.href;
        }
    } catch (e) {
        return 0;
    }
}

async function healthLinks(page, origin) {
    // A Rails link with data-method="delete" (or Turbo's data-turbo-method) is a form sent with that method: its address is no page.
    const anchors = await page.$$eval("a[href]", (els) => els.map((a) => ({ raw: (a.getAttribute("href") || "").trim(), href: a.href, method: (a.getAttribute("data-method") || a.getAttribute("data-turbo-method") || "get").trim().toLowerCase() })));
    const seen = new Set();
    const out = [];
    for (const { raw, href, method } of anchors) {
        // In-page anchors (#top) and non-http schemes (mailto:, tel:, javascript:) are not links to check.
        if (!raw || raw.startsWith("#") || (method && method !== "get")) continue;
        let u;
        try { u = new URL(href); } catch (e) { continue; }
        if (!/^https?:$/.test(u.protocol) || healthSite(u.href) !== healthSite(origin)) continue;
        u.hash = "";
        const key = u.toString();
        if (seen.has(key) || healthRisky(u)) continue;
        seen.add(key);
        out.push(key);
    }
    return out.slice(0, HEALTH_MAX_LINKS);
}

/**
 * A single-page app answers 200 at every address and its router draws "Page not found": a link to such a page is broken too. Judged only
 * when a made-up address of the site draws such a page, so the app's wording is known to match; at most 5 links, opened in a new tab.
 * Header and menu links are the same on every page: only the home page's check opens them.
 */
async function healthSoftNotFound(page, origin, all) {
    const home = new URL(page.url()).pathname === "/";
    const menus = home ? [] : await page.$$eval("header a[href], nav a[href], [role=navigation] a[href], [role=banner] a[href]", (els) => els.map((a) => a.href)).catch(() => []);
    const shared = new Set(menus.map((h) => { try { const u = new URL(h); u.hash = ""; return u.toString(); } catch (e) { return h; } }));
    const urls = all.filter((u) => !shared.has(u)).slice(0, 5);
    if (urls.length === 0) return [];
    const missing = new URL("/aitp-missing-" + Math.random().toString(36).slice(2, 10), origin).href;
    try {
        if ((await healthLinkStatus(page, missing)) >= 300) return [];
        const tab = await page.context().newPage();
        try {
            const notFound = async (url) => {
                await tab.goto(url, { waitUntil: "load", timeout: 10000 });
                await tab.waitForSelector("h1", { timeout: 2000 }).catch(() => undefined);
                const seen = await tab.evaluate(() => ({ title: document.title, h1: ((document.querySelector("h1") || {}).textContent || "").slice(0, 200) }));
                return /\b404\b|not found/i.test(seen.title + " " + seen.h1);
            };
            if (!(await notFound(missing))) return [];
            const out = [];
            for (const url of urls) if (await notFound(url).catch(() => false)) out.push(url);
            return out;
        } finally {
            await tab.close().catch(() => undefined);
        }
    } catch (e) {
        return [];
    }
}

/** Pictures that did not load, wherever they are served from (a shop's CDN); lazy ones are loaded first. A 1×1 tracking pixel is no picture. */
async function healthBrokenImages(page) {
    const found = await page.evaluate(async () => {
        const pause = () => new Promise((r) => setTimeout(r, 100));
        for (const img of Array.from(document.images)) if (img.loading === "lazy") img.loading = "eager";
        for (let i = 0, y = 0; i < 20 && y < Math.min(document.documentElement.scrollHeight, 15000); i++, y += window.innerHeight) { window.scrollTo(0, y); await pause(); }
        window.scrollTo(0, 0);
        for (let t = 0; t < 50 && !Array.from(document.images).every((i) => i.complete); t++) await pause();
        return Array.from(document.images).filter((i) => {
            const r = i.getBoundingClientRect();
            return i.complete && i.naturalWidth === 0 && /^https?:/i.test(i.currentSrc || i.src) && r.width >= 2 && r.height >= 2;
        }).map((i) => ({ src: i.currentSrc || i.src, alt: (i.alt || "").trim() }));
    }).catch(() => []);
    return (Array.isArray(found) ? found : []).filter((i) => !HEALTH_NOISE_URL.test(i.src));
}

/** The http:// resources of a secure page: those it asked for, and those its HTML names (the browser may ask for a picture over https instead). */
async function healthInsecure(page, health) {
    if (!/^https:/i.test(page.url())) return [];
    const dom = await page.evaluate(() => {
        const attrs = [["img[src]", "src"], ["script[src]", "src"], ["iframe[src]", "src"], ["audio[src]", "src"], ["video[src]", "src"], ["source[src]", "src"], ["embed[src]", "src"], ["object[data]", "data"], ["link[rel~=stylesheet][href]", "href"]];
        const found = [];
        for (const [sel, attr] of attrs) for (const el of document.querySelectorAll(sel)) { const v = el.getAttribute(attr) || ""; if (/^http:\/\//i.test(v)) found.push(v); }
        return found;
    });
    return [...new Set([...health.insecure, ...dom])].filter((u) => !HEALTH_NOISE_URL.test(u));
}

/** The errors of the site's own scripts, each once. */
async function healthOwnErrors(health) {
    await Promise.all(health.reading);
    const seen = new Set();
    return health.errors.filter((e) => { const k = e.kind + e.text; if (seen.has(k) || (e.scripts.length && !e.scripts.some(health.ownScript))) return false; seen.add(k); return true; });
}

/** Run one health check against what the collector has seen. Throws "<prefix> ..." when it fails. */
async function healthAssert(page, health, check) {
    await healthSettle(page);
    if (check === "noConsoleErrors") {
        const errs = await healthOwnErrors(health);
        if (errs.length === 0) return;
        // Where it came from: the first of the site's own scripts in its stack, "/app.js:12" (the end of a long path is the part that tells).
        const at = (e) => {
            try {
                const u = new URL(e.scripts.find(health.ownScript));
                const p = (u.host === new URL(health.origin).host ? "" : u.host) + (u.pathname + u.search).replace(/(:\d+):\d+$/, "$1");
                return " (at " + (p.length > 60 ? "..." + p.slice(-57) : p) + ")";
            } catch (x) { return ""; }
        };
        healthFail(healthPlural(errs.length, "JavaScript error") + (errs.length === 1 ? " was" : " were") + " reported on this page",
            errs.map((e) => "- [medium] " + e.kind + ": " + healthClip(e.text, 140) + at(e)));
    } else if (check === "noFailedRequests") {
        await Promise.all(health.reading || []);
        const own = health.ownScript;
        // Blocked, or asked for over https and not there: the insecure address is the problem, and noMixedContent says so.
        const insecure = new Set(health.failed.some((f) => !f.status) ? (await healthInsecure(page, health).catch(() => [])).map(health.where) : []);
        const byKey = new Map();
        for (const f of health.failed) {
            if (f.url && !(/^(?:script|stylesheet)$/.test(f.type) && own(f.url))) continue;
            if (!f.status && insecure.has(f.where)) continue;
            const k = f.method + " " + f.status + " " + f.where;
            const hit = byKey.get(k);
            if (hit) hit.n++; else byKey.set(k, { ...f, n: 1 });
        }
        const list = [...byKey.values()].sort((a, b) => (b.status >= 500) - (a.status >= 500));
        if (list.length === 0) return;
        const foreign = (f) => f.type === "script";
        const scripts = list.filter(foreign).length;
        const head = [];
        if (list.length > scripts) head.push(healthPlural(list.length - scripts, "request") + " to this site failed");
        if (scripts) head.push(healthPlural(scripts, "script") + " from another host did not load");
        healthFail(head.join(" and "), list.map((f) => "- [" + (f.status >= 500 || f.status === 0 ? "high" : "medium") + "] " + (foreign(f) ? "Script from another host: " : "") + f.method + " " + healthClip(f.where, 100) + " " +
            (f.status ? "returned HTTP " + f.status : "failed (" + healthClip(f.reason || "network error", 40) + ")") + (f.n > 1 ? " (" + f.n + " times)" : "")));
    } else if (check === "noBrokenLinks") {
        const urls = await healthLinks(page, health.origin);
        const bad = [];
        const fine = [];
        let next = 0;
        const worker = async () => {
            while (next < urls.length) {
                const url = urls[next++];
                const status = await healthLinkStatus(page, url);
                if (status === 404 || status === 410 || status >= 500 || status === 0) bad.push({ url, status });
                else if (status >= 200 && status < 300) fine.push(url);
            }
        };
        await Promise.all(Array.from({ length: Math.min(6, urls.length) }, worker));
        for (const url of await healthSoftNotFound(page, health.origin, fine.sort())) bad.push({ url, status: 200 });
        const images = await healthBrokenImages(page);
        if (bad.length === 0 && images.length === 0) return;
        bad.sort((a, b) => a.url.localeCompare(b.url));
        const head = [];
        if (bad.length) head.push(healthPlural(bad.length, "link") + " on this page " + (bad.length === 1 ? "is" : "are") + " broken (checked " + urls.length + ")");
        if (images.length) head.push(healthPlural(images.length, "image") + (bad.length ? "" : " on this page") + " did not load");
        healthFail(head.join(" and "), [
            ...bad.map((b) => { const p = new URL(b.url); return "- [medium] " + healthClip(p.pathname + p.search, 100) + " " + (b.status === 200 ? 'shows a "not found" page' : b.status ? "returned HTTP " + b.status : "could not be reached"); }),
            ...images.map((i) => "- [medium] Image " + (i.alt ? '"' + healthClip(i.alt, 40) + '" (' + healthClip(i.src, 100) + ")" : healthClip(i.src, 100)) + " did not load"),
        ]);
    } else if (check === "noMixedContent") {
        const urls = await healthInsecure(page, health);
        if (urls.length === 0) return;
        healthFail(healthPlural(urls.length, "insecure (http://) resource") + (urls.length === 1 ? " is" : " are") + " loaded on this secure page",
            urls.map((u) => "- [medium] " + healthClip(u, 120)));
    } else if (check === "pageBasics") {
        const info = await page.evaluate(() => ({
            title: document.title.trim(),
            lang: (document.documentElement.getAttribute("lang") || "").trim(),
            viewport: !!document.querySelector('meta[name="viewport" i]'),
            // Headings the page renders: a display:none copy (the other layout's header, a kept-alive route) is no heading anyone meets.
            h1: Array.from(document.querySelectorAll("h1")).filter((h) => (h.checkVisibility ? h.checkVisibility({ visibilityProperty: true }) : h.getClientRects().length > 0)).length,
        }));
        const lines = [];
        if (!info.title) lines.push("- [low] The page has no title (the <title> tag is missing or empty)");
        if (!info.lang) lines.push("- [low] The page does not declare its language (<html lang> is missing)");
        if (!info.viewport) lines.push("- [low] There is no viewport setting, so phones may show a shrunken desktop page");
        if (info.h1 === 0) lines.push("- [low] The page has no main heading (<h1>)");
        if (info.h1 > 1) lines.push("- [low] The page has " + info.h1 + " main headings (<h1>); it should have one");
        if (lines.length === 0) return;
        healthFail(healthPlural(lines.length, "basic detail") + " missing or wrong on this page", lines);
    } else {
        throw new Error("Unknown health check: " + check);
    }
}
`;

export interface HealthCollector {
    origin: string;
    errors: unknown[];
    failed: unknown[];
    insecure: string[];
}

export interface HealthRuntime {
    installHealthCollector(page: Page, origin: string): HealthCollector;
    healthAssert(page: Page, health: HealthCollector, check: HealthCheck): Promise<void>;
    healthOnlyPage(health: HealthCollector, path: string): void;
    healthOwnErrors(health: HealthCollector): Promise<Array<{ kind: string; text: string }>>;
}

let runtime: HealthRuntime | undefined;

/** The exact helper the generated scripts carry, compiled for use inside the engine and in tests. */
export function loadHealthRuntime(): HealthRuntime {
    runtime ??= new Function(`${HEALTH_HELPER_SOURCE}\nreturn { installHealthCollector, healthAssert, healthOnlyPage, healthOwnErrors };`)() as HealthRuntime;
    return runtime;
}

const collectors = new WeakMap<Page, HealthCollector>();

/**
 * For the exploration: starts a page's visit (what an earlier one reported is forgotten) and returns how to read the uncaught errors of
 * the site's own scripts since then, judged as noConsoleErrors judges them. One collector per page, however often it is explored.
 */
export function watchUncaughtErrors(page: Page, origin: string): () => Promise<string[]> {
    const rt = loadHealthRuntime();
    const health = collectors.get(page) ?? rt.installHealthCollector(page, origin);
    collectors.set(page, health);
    Object.assign(health, { errors: [], failed: [], insecure: [] });
    return async () => (health.errors.length ? (await rt.healthOwnErrors(health)).filter((e) => e.kind === "Uncaught error").map((e) => e.text) : []);
}

/**
 * Live (interpreter) execution of a health assert. A page already navigated has missed its own load
 * events, so the first health assert installs the collector and reloads the page once to observe it.
 */
export async function runHealthCheck(page: Page, check: HealthCheck): Promise<void> {
    const rt = loadHealthRuntime();
    let collector = collectors.get(page);
    if (!collector) {
        // Let whatever the page is still loading finish first, so those events are not counted twice.
        await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => undefined);
        collector = rt.installHealthCollector(page, new URL(page.url()).origin);
        collectors.set(page, collector);
        await page.reload({ waitUntil: "load" });
    }
    await rt.healthAssert(page, collector, check);
}

/** Severity tag worst-first, e.g. "- [high] ..." -> "high". */
export function worstTag(text: string): "critical" | "high" | "medium" | "low" | undefined {
    for (const s of ["critical", "high", "medium", "low"] as const) if (text.includes(`[${s}]`)) return s;
    return undefined;
}

/** What each check looks for and how to fix it, in plain words (appended to a finding's reason). */
export const HEALTH_ADVICE: Record<HealthCheck, string> = {
    noConsoleErrors: "Open the page with the browser's developer console (F12) to see the error, then fix the script that throws it.",
    noFailedRequests: "Check the listed addresses: fix the server error or remove/repair the request the page makes to them.",
    noBrokenLinks: "Fix or remove the listed links and images so visitors do not land on a missing page or see a broken picture.",
    noMixedContent: "Load these resources over https:// (or relative URLs); browsers block or warn about insecure content on secure pages.",
    pageBasics: "Add the missing basics to the page's HTML; they help search engines, screen readers and phones.",
};

/** Short basis shown next to the severity, keyed by the check that produced the worst problem. */
export const HEALTH_BASIS: Record<HealthCheck, string> = {
    noConsoleErrors: "JavaScript error on the page",
    noFailedRequests: "request to the site failed",
    noBrokenLinks: "broken link",
    noMixedContent: "insecure content on a secure page",
    pageBasics: "missing page basics",
};

/** Which check a failure message came from, judged by its headline (used when no spec is at hand). */
export function healthCheckOf(message: string): HealthCheck | undefined {
    if (/JavaScript errors? (?:was|were) reported/.test(message)) return "noConsoleErrors";
    if (/requests? to this site failed|scripts? from another host did not load/.test(message)) return "noFailedRequests";
    if (/links? on this page (?:is|are) broken|images? on this page did not load/.test(message)) return "noBrokenLinks";
    if (/insecure \(http:\/\/\) resources? (?:is|are) loaded/.test(message)) return "noMixedContent";
    if (/basic details? missing or wrong/.test(message)) return "pageBasics";
    return undefined;
}
