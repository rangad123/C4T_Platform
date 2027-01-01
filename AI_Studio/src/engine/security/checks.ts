/**
 * Passive security checks: read-only HTTP looks at an application's own origin, judged deterministically
 * (no LLM, no attack payloads, no state changes: GET requests only, plus one TLS handshake).
 *
 * One source of truth, like ../health/checks.ts: `SECURITY_HELPER_SOURCE` is plain JavaScript. The API
 * generator pastes it verbatim into every script that uses a security check, and `loadSecurityRuntime()`
 * compiles the very same text for tests, so a script and the engine cannot disagree about a message.
 *
 * Every check inspects *all responses received so far in the test* (`calls`), so one spec can probe
 * several paths and report every hit:
 *  - securityHeaders    expected = "csp,frame,nosniff,referrer,hsts". HSTS is only judged on https
 *                       responses: a plain-http site cannot have it and is never flagged for it.
 *  - cookieFlags        session-looking cookies (SESSION_COOKIE; CSRF cookies are exempt because scripts must
 *                       read them) need HttpOnly, Secure (on https only) and SameSite: those the answers set, and
 *                       those a signed-in call's session holds (sign-in cookies are set at sign-in). No session
 *                       cookie at all passes; only a redirect answer cannot be judged.
 *  - corsPolicy         responses to a request with a made-up Origin (or Origin: null): "null" or the echoed origin together with
 *                       Allow-Credentials (high); an echoed origin without credentials (low, the same reach as *);
 *                       * with credentials (info: browsers refuse that pair, but the policy is not what was meant).
 *  - noExposedFiles     a probed path counts only when the body has that file's *content signature*
 *                       (".git/HEAD starts with ref:", ".env has KEY=value lines and is not HTML"...). Many
 *                       single-page apps answer 200 + HTML to every path; that is never a hit.
 *  - noInfoDisclosure   Server / X-Powered-By style version banners and "Index of /" directory listings.
 *  - tlsCertificate     https only: trusted, matches the host, not expired, not expiring within N days.
 *  - openRedirect       a crawled address with a "where to go next" parameter set to a PROBE_REDIRECTS value must not answer
 *                       with a redirect (3xx, not followed) to that outside host.
 * Failure messages: "<prefix> <headline>" then "- [severity] problem. How to fix." lines, worst first (max 5, max SECURITY_MAX_CHARS).
 */
import * as tls from "node:tls";

/** First words of every security failure; securityFinding keys on it. */
export const SECURITY_FAILURE_PREFIX = "Security check failed:";
/** First words of the note a passing check keeps for what is worth knowing and no hole. */
export const SECURITY_NOTE_PREFIX = "Worth knowing: ";

export const SECURITY_CHECKS = ["securityHeaders", "cookieFlags", "corsPolicy", "noExposedFiles", "noInfoDisclosure", "tlsCertificate", "openRedirect"] as const;
export type SecurityCheck = (typeof SECURITY_CHECKS)[number];
export const isSecurityCheck = (c: string): c is SecurityCheck => (SECURITY_CHECKS as readonly string[]).includes(c);

export const SECURITY_MAX_LINES = 5;
/** A failure message's length limit, under the 800 characters the runner keeps of a step's error (agent-protocol, validation runner). */
export const SECURITY_MAX_CHARS = 790;
export const TLS_WARN_DAYS = 14;
/** The made-up origin sent to see whether the server echoes it back. It is never contacted. */
export const PROBE_ORIGIN = "https://untrusted-origin.example";

/** Paths probed for sensitive files, with the content signature that proves a real hit. */
export const EXPOSED_FILE_GROUPS = {
    secrets: ["/.env", "/.git/HEAD", "/.git/config", "/.svn/entries", "/wp-config.php.bak", "/.htpasswd"],
    other: ["/backup.zip", "/.DS_Store", "/server-status", "/phpinfo.php"],
} as const;

/** Query parameters that usually say where to go next; the open-redirect check sets them to PROBE_REDIRECT. */
export const REDIRECT_PARAMS = ["next", "url", "redirect", "redirect_uri", "return", "returnTo", "return_to", "continue", "dest", "destination", "goto"] as const;
/** An outside address that cannot exist (.invalid is reserved). It is never contacted: redirects are not followed. */
export const PROBE_REDIRECT = "https://c4t-probe.invalid/";
/** Each probe value: the full address, and the //host form a "starts with /" guard lets through. */
export const PROBE_REDIRECTS = [PROBE_REDIRECT, "//c4t-probe.invalid/"] as const;
export const MAX_REDIRECT_PROBES = 10;

/**
 * Addresses on `origin` with a redirect-like parameter, that parameter set to each PROBE_REDIRECTS value: one address per path and
 * parameter name, at most MAX_REDIRECT_PROBES in all (absolute URLs).
 */
export function redirectProbeUrls(addresses: Iterable<string>, origin: string): string[] {
    const names = new Set<string>(REDIRECT_PARAMS.map((p) => p.toLowerCase()));
    const seen = new Set<string>();
    const out: string[] = [];
    for (const address of addresses) {
        let u: URL;
        try {
            u = new URL(address);
        } catch {
            continue;
        }
        if (u.origin !== origin) continue;
        for (const name of new Set(u.searchParams.keys())) {
            if (!names.has(name.toLowerCase()) || seen.has(`${u.pathname}|${name}`)) continue;
            seen.add(`${u.pathname}|${name}`);
            for (const value of PROBE_REDIRECTS) {
                if (out.length >= MAX_REDIRECT_PROBES) return out;
                const probe = new URL(u.pathname + u.search, origin);
                probe.searchParams.set(name, value);
                out.push(probe.toString());
            }
        }
    }
    return out;
}

/** Cookie names that look like a session (CSRF cookies are exempted where it is used: scripts must read them). */
export const SESSION_COOKIE = /sess|(?:^|[_.-])(?:sid|auth|token|jwt|login|sso)(?:$|[_.-])|connect\.sid|identity|aspxauth|aspnetcore\.cookies|wordpress_(?:sec|logged_in)|remember_/i;
/** Session-looking cookies that analytics and payment scripts set themselves (never HttpOnly): not the site's sign-in session. */
export const SCRIPT_COOKIE = /^(?:_hj|ai_|__stripe_|intercom-|s_sess|s_cc|optimizely|_pendo|driftt_|crisp-|ajs_|mp_|amp_|_clsk|_ga|_gid|_fbp)/i;

/**
 * GET addresses a read-only check never sends: they sign out or change data on a GET (bad practice, but common). The rule of the passive
 * assessment's discovery; the API access surveys and the Security agent's own reads use the crawler's narrower DANGEROUS.
 */
export const UNSAFE_GET = /log[-_]?out|sign[-_]?out|signoff|delete|remove|destroy|unsubscribe|deactivate|cancel-account|\/pay\b|checkout\/confirm|purchase|(?:^|[/_.-])(?:log[-_]?off|sign[-_]off|end[-_]?session|clear)(?:[/_.?;-]|$)/i;

/** Folders probed for directory listings. */
export const LISTING_PATHS = ["/uploads/", "/files/", "/backup/", "/images/", "/assets/"] as const;

/**
 * Self-contained, dependency-free (apart from `tls`) helper. Keep it free of backticks and "${": it lives
 * in a template literal and is evaluated with `new Function`.
 */
export const SECURITY_HELPER_SOURCE = String.raw`const SEC_PREFIX = ${JSON.stringify(SECURITY_FAILURE_PREFIX)};
const SEC_MAX_LINES = ${SECURITY_MAX_LINES};
const SEC_MAX_CHARS = ${SECURITY_MAX_CHARS};
const SEC_NOTE = ${JSON.stringify(SECURITY_NOTE_PREFIX)};
const SEC_PROBE_ORIGIN = ${JSON.stringify(PROBE_ORIGIN)};
const SEC_PROBE_REDIRECT_HOST = ${JSON.stringify(new URL(PROBE_REDIRECT).hostname)};

function secClip(s, n) {
    const t = String(s).replace(/\s+/g, " ").trim();
    return t.length > n ? t.slice(0, n - 3) + "..." : t;
}
function secPlural(n, one, many) { return n + " " + (n === 1 ? one : many || one + "s"); }
function secPath(url) { try { const u = new URL(url); return u.pathname + u.search; } catch (e) { return String(url); } }
/** A redirect is not the page: judging its headers or cookies would pass or fail what visitors never get, so it cannot be judged. */
function secNotRedirect(c, what) {
    if (c.status < 300 || c.status >= 400) return;
    const to = String(c.headers["location"] || "another address");
    throw new Error(secPath(c.url) + " answered with a redirect (HTTP " + c.status + ") to " + secClip(to, 80) + ", not with the page, so its " + what + " could not be judged. This happens when the start page needs a sign-in: it says nothing either way about the page.");
}
function secIsHtml(call) { return /text\/html/i.test(call.headers["content-type"] || "") || /^\s*<(?:!doctype|html|\?xml)/i.test(call.text); }

const SEC_RANK = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
function secRank(line) { const m = /^- \[(\w+)\]/.exec(line); return m && SEC_RANK[m[1]] !== undefined ? SEC_RANK[m[1]] : 5; }
/**
 * One failure: a headline plus "- [severity] problem. Fix." lines, worst first, at most SEC_MAX_LINES and SEC_MAX_CHARS in all. The
 * runner keeps only 800 characters of a step's error, so a longer message lost its last lines mid-sentence, and with them the worst
 * severity when that line came late.
 */
function secFail(headline, lines) {
    const sorted = lines.slice().sort((a, b) => secRank(a) - secRank(b));
    // Room for the "- ...and N more" line only while lines are left out.
    const room = (n) => SEC_MAX_CHARS - (n < sorted.length ? 20 : 0);
    let text = SEC_PREFIX + " " + headline;
    let shown = 0;
    while (shown < sorted.length && shown < SEC_MAX_LINES && text.length + 1 + sorted[shown].length <= room(shown + 1)) text += "\n" + sorted[shown++];
    if (shown === 0) text += "\n" + secClip(sorted[shown++], room(1) - text.length - 1);
    if (sorted.length > shown) text += "\n- ...and " + (sorted.length - shown) + " more";
    throw new Error(text);
}

function secHeaders(calls, expected) {
    const want = new Set(String(expected || "csp,frame,nosniff,referrer,hsts").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
    const c = calls[calls.length - 1];
    if (!c) throw new Error("No response to check: the test sent no request");
    secNotRedirect(c, "security headers");
    const h = c.headers;
    const csp = String(h["content-security-policy"] || "").trim();
    // A <meta http-equiv> policy guards scripts as well as the header does (browsers ignore its frame-ancestors, so framing reads the header only).
    const metaCsp = /<meta\b(?=[^>]*http-equiv\s*=\s*["']?content-security-policy["'\s/>])(?=[^>]*\bcontent\s*=\s*["']?[^"'\s>])[^>]*>/i.test(String(c.text || ""));
    const lines = [];
    if (want.has("csp") && !csp && !metaCsp) lines.push("- [medium] Content-Security-Policy is missing, so the browser has no allow-list for scripts. Add a Content-Security-Policy header (start with default-src 'self').");
    // Only DENY or SAMEORIGIN protect (ALLOWALL and the dropped ALLOW-FROM do not), and a frame-ancestors rule that lists * allows every site.
    const xfoOk = String(h["x-frame-options"] || "").split(",").every((v) => /^\s*(?:deny|sameorigin)\s*$/i.test(v)) && !!h["x-frame-options"];
    // A header sent twice arrives joined with ", ", one policy each, and browsers enforce every policy: one that names the sites is enough.
    const ancestors = csp.split(",").map((p) => /(?:^|;)\s*frame-ancestors\s+([^;]*)/i.exec(p)).filter(Boolean);
    // Browsers obey frame-ancestors and ignore X-Frame-Options once it is there; * or a bare scheme (https:) allows every site.
    const ancestorsOk = ancestors.some((a) => !/(?:^|\s)(?:\*|https?:)(?:\s|$)/i.test(a[1]));
    if (want.has("frame") && (ancestors.length ? !ancestorsOk : !xfoOk)) lines.push("- [low] Other sites can show this page in a frame (clickjacking). Add X-Frame-Options: DENY or SAMEORIGIN, or CSP frame-ancestors naming the allowed sites (not * or https:).");
    // Browsers read the first value, so a header sent twice ("nosniff, nosniff") is still nosniff.
    if (want.has("nosniff") && String(h["x-content-type-options"] || "").split(",")[0].trim().toLowerCase() !== "nosniff") lines.push("- [low] X-Content-Type-Options: nosniff is missing, so browsers may guess file types. Add X-Content-Type-Options: nosniff.");
    if (want.has("referrer") && (!String(h["referrer-policy"] || "").trim() || /unsafe-url/i.test(h["referrer-policy"]))) lines.push("- [low] Referrer-Policy is missing or unsafe, so full page addresses may leak. Add Referrer-Policy: strict-origin-when-cross-origin.");
    // Plain http cannot have HSTS, so it is only judged on https responses.
    if (want.has("hsts") && /^https:/i.test(c.url)) {
        const hsts = String(h["strict-transport-security"] || "");
        // The header's grammar allows a quoted value (max-age="31536000").
        const age = /max-age\s*=\s*"?(\d+)/i.exec(hsts);
        if (!hsts.trim()) lines.push("- [low] Strict-Transport-Security is missing, so browsers may use plain http. Add Strict-Transport-Security: max-age=31536000.");
        else if (!age || Number(age[1]) < 15552000) lines.push("- [low] Strict-Transport-Security lasts under 6 months, which weakens it. Use max-age=31536000 or more.");
    }
    if (lines.length === 0) return;
    secFail(secPlural(lines.length, "browser security header") + " missing or weak", lines);
}

const SEC_SESSION_COOKIE = ${SESSION_COOKIE};
const SEC_SCRIPT_COOKIE = ${SCRIPT_COOKIE};
function secCookies(calls, expected) {
    const want = new Set(String(expected || "httponly,secure,samesite").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
    const lines = [];
    const seen = new Set();
    for (const c of calls) {
        // What the answer set, then what a signed-in call's session held (secHeld): sign-in sets the session cookie, not this answer.
        for (const raw of [...(c.setCookies || []), ...(c.held || [])]) {
            const parts = String(raw).split(";").map((s) => s.trim());
            const eq = parts[0].indexOf("=");
            const name = eq > 0 ? parts[0].slice(0, eq) : parts[0];
            if (!SEC_SESSION_COOKIE.test(name) || /csrf|xsrf/i.test(name) || seen.has(name)) continue;
            const flags = parts.slice(1).map((p) => p.toLowerCase());
            // A Set-Cookie that deletes the cookie (no value, or already expired) leaves nothing to protect; Max-Age wins over Expires.
            const maxAge = flags.find((f) => f.startsWith("max-age="));
            const expires = parts.slice(1).find((p) => /^expires=/i.test(p));
            const gone = maxAge ? Number(maxAge.slice(8)) <= 0 : expires ? Date.parse(expires.slice(8)) < Date.now() : false;
            if (eq <= 0 || !parts[0].slice(eq + 1).replace(/^"|"$/g, "").trim() || gone) continue;
            seen.add(name);
            const sameSite = flags.find((f) => f.startsWith("samesite="));
            const secure = flags.includes("secure");
            const missing = [];
            let severity = "low";
            if (want.has("httponly") && !flags.includes("httponly")) { missing.push("HttpOnly (page scripts can read it)"); severity = "medium"; }
            if (want.has("secure") && /^https:/i.test(c.url) && !secure) { missing.push("Secure (it can travel over plain http)"); severity = "medium"; }
            if (want.has("samesite") && !sameSite) missing.push("SameSite (other sites can trigger requests with it)");
            else if (want.has("samesite") && sameSite === "samesite=none" && !secure) { missing.push("Secure, which SameSite=None needs"); severity = "medium"; }
            if (missing.length) lines.push("- [" + severity + '] Cookie "' + secClip(name, 200) + '" is missing ' + missing.join(", ") + ". Add the flag(s) where the cookie is set.");
        }
    }
    // No session cookie seen on a redirect says nothing: the page it points to may set one. A site with no session cookie passes.
    if (lines.length === 0 && !seen.size && calls.length) secNotRedirect(calls[calls.length - 1], "cookies");
    if (lines.length === 0) return;
    secFail(secPlural(lines.length, "session cookie") + " not fully protected", lines);
}

/**
 * The cookies a signed-in session holds for an address (Playwright's storageState cookies), as Set-Cookie lines without their values.
 * Page scripts set cookies too, and the session does not say who set one: those of known analytics and payment scripts are left out.
 */
function secHeld(cookies, url) {
    const host = new URL(url).hostname;
    return cookies
        .filter((c) => { const d = String(c.domain || "").replace(/^\./, ""); return (host === d || host.endsWith("." + d)) && !SEC_SCRIPT_COOKIE.test(c.name); })
        .map((c) => c.name + "=1; Path=" + (c.path || "/") + (c.httpOnly ? "; HttpOnly" : "") + (c.secure ? "; Secure" : "") + (c.sameSite ? "; SameSite=" + c.sameSite : ""));
}

async function secCors(calls, attach) {
    const lines = [];
    const allowOf = (c) => String(c.headers["access-control-allow-origin"] || "").trim();
    const credsOf = (c) => String(c.headers["access-control-allow-credentials"] || "").trim().toLowerCase() === "true";
    // An address that echoes every origin with credentials trusts "null" too: that is one hole, reported once.
    const echoesAll = new Set(calls.filter((c) => c.sent && c.sent.origin && c.sent.origin !== "null" && allowOf(c) === c.sent.origin && credsOf(c)).map((c) => c.url));
    for (const c of calls) {
        const sent = (c.sent && c.sent.origin) || "";
        if (!sent) continue;
        const allow = allowOf(c);
        const creds = credsOf(c);
        const where = secClip(secPath(c.url), 60);
        // Browsers refuse * together with credentials, so no other site can read a signed-in answer: worth knowing, not a hole.
        if (allow === "*" && creds) lines.push("- [info] " + where + " sends Allow-Origin * together with Allow-Credentials, which browsers refuse for signed-in requests, so the policy is not what was meant. Allow only your own origins.");
        else if (allow === "null" && creds) { if (!echoesAll.has(c.url)) lines.push("- [high] " + where + " trusts the 'null' origin with credentials. Remove it from the allow-list."); }
        // "null" without credentials reaches no more than * does.
        else if (sent !== "null" && allow === sent && creds) lines.push("- [high] " + where + " echoes back any Origin and allows credentials, so any website can read logged-in responses. Check the Origin against an allow-list.");
        else if (sent !== "null" && allow === sent) lines.push("- [low] " + where + " echoes back any Origin in Access-Control-Allow-Origin. Allow only known origins.");
    }
    if (lines.length === 0) return;
    // Worth knowing and no hole: a test keeps it as a note and passes. Without attach (the security assessment) it is returned as its info line.
    if (attach && lines.every((l) => l.startsWith("- [info] "))) return attach("notes", JSON.stringify(lines.map((l) => SEC_NOTE + l.slice(9))));
    secFail(secPlural(lines.length, "permissive cross-origin (CORS) setting"), lines);
}

// What a real hit looks like, per path. A bare HTTP 200 proves nothing: single-page apps answer 200 + HTML for everything.
const SEC_EXPOSED = {
    "/.env": ["critical", "it holds secret settings", (c) => !secIsHtml(c) && /^[ \t]*(?:export[ \t]+)?[A-Za-z_][A-Za-z0-9_.]*[ \t]*=[ \t]*\S/m.test(c.text)],
    "/.git/head": ["critical", "it is the site's source-control data", (c) => /^ref:\s*refs\//.test(c.text.trim()) || /^[0-9a-f]{40}$/.test(c.text.trim())],
    "/.git/config": ["critical", "it is the site's source-control data", (c) => /\[core\]/.test(c.text) && /repositoryformatversion|\[remote /.test(c.text)],
    "/.svn/entries": ["high", "it is the site's source-control data", (c) => /^\d+\s*\r?\n(?:\s*\r?\n)?dir\b/.test(c.text)],
    "/wp-config.php.bak": ["critical", "it holds the database password", (c) => /DB_PASSWORD|DB_NAME|AUTH_KEY/.test(c.text)],
    "/.htpasswd": ["high", "it holds password hashes", (c) => /^[^\s:]+:(?:\$apr1\$|\$2[aby]\$|\{SHA\}|\$1\$|\$5\$|\$6\$)/m.test(c.text)],
    "/backup.zip": ["high", "it is a downloadable backup", (c) => c.text.startsWith("PK\u0003\u0004")],
    "/.ds_store": ["low", "it lists the names of files on the server", (c) => c.text.startsWith("\u0000\u0000\u0000\u0001Bud1")],
    "/server-status": ["medium", "it shows live server internals", (c) => /Apache Server Status|Server Version:/i.test(c.text)],
    "/phpinfo.php": ["high", "it shows the server's PHP setup", (c) => /<title>phpinfo\(\)<\/title>|PHP Version \d/i.test(c.text)],
};
function secExposed(calls) {
    const lines = [];
    const seen = new Set();
    for (const c of calls) {
        if (c.status !== 200 && c.status !== 206) continue;
        let pathname;
        try { pathname = new URL(c.url).pathname; } catch (e) { continue; }
        const rule = SEC_EXPOSED[pathname.toLowerCase()];
        if (!rule || seen.has(pathname) || !rule[2](c)) continue;
        seen.add(pathname);
        lines.push("- [" + rule[0] + "] " + pathname + " can be downloaded by anyone (" + rule[1] + "). Remove it from the web server's public folder or block it in the server settings.");
    }
    if (lines.length === 0) return;
    secFail(secPlural(lines.length, "sensitive file") + (lines.length === 1 ? " is" : " are") + " publicly readable", lines);
}

function secDisclosure(calls) {
    const lines = [];
    const seen = new Set();
    const add = (key, line) => { if (!seen.has(key)) { seen.add(key); lines.push(line); } };
    for (const c of calls) {
        const server = String(c.headers["server"] || "");
        if (/\d+\.\d+/.test(server)) add("server:" + server, '- [low] The Server header reveals the software version ("' + secClip(server, 50) + '"), which helps attackers pick known exploits. Hide the version in the server settings.');
        const powered = String(c.headers["x-powered-by"] || "");
        if (powered) add("powered:" + powered, '- [low] The X-Powered-By header reveals the technology ("' + secClip(powered, 50) + '"). Remove the header.');
        for (const name of ["x-aspnet-version", "x-aspnetmvc-version"]) {
            if (c.headers[name]) add(name, "- [low] The " + name + " header reveals the framework version. Remove it.");
        }
        if (/<title>\s*Index of \/|<h1>\s*Index of \//i.test(c.text)) add("listing:" + secPath(c.url), "- [medium] " + secClip(secPath(c.url), 60) + " lists the files in a folder (directory listing). Turn off directory listing in the server settings.");
    }
    if (lines.length === 0) return;
    secFail(secPlural(lines.length, "detail") + " about the server " + (lines.length === 1 ? "is" : "are") + " exposed", lines);
}

function secRedirect(calls) {
    const lines = [];
    for (const c of calls) {
        if (c.status < 300 || c.status >= 400) continue;
        let to;
        try { to = new URL(String(c.headers["location"] || ""), c.url); } catch (e) { continue; }
        if (to.hostname !== SEC_PROBE_REDIRECT_HOST) continue;
        const from = new URL(c.url);
        let param = "";
        for (const [k, v] of from.searchParams) if (!param && v.includes(SEC_PROBE_REDIRECT_HOST)) param = k;
        lines.push("- [medium] " + secClip(from.pathname, 60) + ' sends visitors to any outside address given in its "' + secClip(param || "?", 30) + '" parameter (it redirected to ' + secClip(to.href, 80) + "), so a link that looks like this site can lead to a fake one. Only redirect to this site's own pages, or check the address against an allow-list.");
    }
    if (lines.length === 0) return;
    secFail(secPlural(lines.length, "open redirect") + " to an outside site", lines);
}

/** Pure judgement of a certificate (what Node's TLS socket reported); testable without a network. */
function secCertLines(info, host, now, warnDays) {
    const lines = [];
    const validTo = Date.parse(info.cert.valid_to);
    const when = Number.isFinite(validTo) ? new Date(validTo).toISOString().slice(0, 10) : "an unknown date";
    if (Number.isFinite(validTo) && validTo < now) lines.push("- [high] The HTTPS certificate expired on " + when + ", so browsers show a full-page warning. Renew it.");
    else if (Number.isFinite(validTo) && validTo - now <= warnDays * 86400000) lines.push("- [medium] The HTTPS certificate expires on " + when + " (in " + Math.max(0, Math.ceil((validTo - now) / 86400000)) + " days). Renew it before then.");
    const mismatch = tls.checkServerIdentity(host, info.cert);
    if (mismatch) lines.push("- [high] The HTTPS certificate is not valid for " + secClip(host, 60) + " (it is issued for " + secClip((info.cert.subjectaltname || (info.cert.subject && info.cert.subject.CN) || "another name").replace(/DNS:|IP Address:/g, ""), 60) + "). Get a certificate that covers this address.");
    const code = info.authError ? String(info.authError.code || info.authError.message || info.authError) : "";
    if (code && !/EXPIRED|ALTNAME|HOSTNAME/i.test(code)) lines.push("- [medium] The HTTPS certificate is not trusted (" + secClip(code, 50).toLowerCase().replace(/_/g, " ") + "), so browsers show a warning. Use a certificate from a trusted authority.");
    return lines;
}

async function secTls(calls, expected) {
    const c = calls[calls.length - 1];
    if (!c) throw new Error("No response to check: the test sent no request");
    const url = new URL(c.url);
    if (url.protocol !== "https:") return;
    const warnDays = Number.isFinite(Number(expected)) && String(expected).trim() !== "" ? Number(expected) : ${TLS_WARN_DAYS};
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const info = await new Promise((resolve, reject) => {
        const socket = tls.connect({ host, port: Number(url.port) || 443, servername: /^[\d.]+$|:/.test(host) ? undefined : host, rejectUnauthorized: false, timeout: 10000 }, () => {
            const cert = socket.getPeerCertificate();
            const authError = socket.authorized ? undefined : socket.authorizationError;
            socket.end();
            resolve({ cert, authError });
        });
        socket.on("timeout", () => { socket.destroy(); reject(new Error("TLS handshake with " + host + " timed out")); });
        socket.on("error", reject);
    });
    const lines = secCertLines(info, host, Date.now(), warnDays);
    if (lines.length === 0) return;
    secFail(secPlural(lines.length, "problem") + " with the HTTPS certificate", lines);
}

/** Run one security check over every response received so far. Throws "<prefix> ..." when it fails; attach(name, json) keeps a note. */
async function secAssert(calls, check, expected, attach) {
    if (check === "securityHeaders") return secHeaders(calls, expected);
    if (check === "cookieFlags") return secCookies(calls, expected);
    if (check === "corsPolicy") return secCors(calls, attach);
    if (check === "noExposedFiles") return secExposed(calls);
    if (check === "noInfoDisclosure") return secDisclosure(calls);
    if (check === "tlsCertificate") return secTls(calls, expected);
    if (check === "openRedirect") return secRedirect(calls);
    throw new Error("Unknown security check: " + check);
}
`;

/** An app's own placeholder for a secret it did not send ("********"); a value masked in part ("****1234") is none. */
export const PLACEHOLDER = /^[*•·xX.\-]{3,}$/;

/** Pasted into the scripts that check a leaked field again (functional.ts sensitiveFieldSpecs). */
export const HELD_HELPER_SOURCE = String.raw`/**
 * The type of what a field still holds; "undefined" when that is nothing: no field, null, "", true/false or a full mask.
 * A list position in the path means every record of the list, whose order may differ between two reads.
 */
function heldType(v, path) {
    if (path.length === 0) {
        const empty = v === null || v === undefined || typeof v === "boolean" || (typeof v === "string" && (v.trim() === "" || ${PLACEHOLDER}.test(v.trim())));
        return empty ? "undefined" : Array.isArray(v) ? "array" : typeof v;
    }
    if (v === null || typeof v !== "object") return "undefined";
    const inside = Array.isArray(v) && /^\d+$/.test(path[0]) ? v : [v[path[0]]];
    return inside.map((x) => heldType(x, path.slice(1))).find((t) => t !== "undefined") || "undefined";
}
`;

/** One recorded HTTP response, as the generated API script keeps it. */
export interface SecurityCall {
    status: number;
    /** Lower-case header names. */
    headers: Record<string, string>;
    text: string;
    url: string;
    /** Request headers that were sent (lower-case names). */
    sent?: Record<string, string>;
    setCookies?: string[];
    /** A signed-in call: the cookies its session held (secHeld), which no answer of this test set. */
    held?: string[];
}

export interface SecurityRuntime {
    secAssert(calls: SecurityCall[], check: SecurityCheck, expected?: string | number, attach?: (name: string, body: string) => Promise<void> | void): Promise<void>;
    secHeld(cookies: Array<{ name: string; domain: string; path: string; httpOnly: boolean; secure: boolean; sameSite: string }>, url: string): string[];
    secCertLines(info: { cert: Partial<tls.PeerCertificate> & { valid_to: string }; authError?: { code?: string; message?: string } }, host: string, now: number, warnDays: number): string[];
}

let runtime: SecurityRuntime | undefined;

/** The exact helper the generated scripts carry, compiled for use in tests and tooling. */
export function loadSecurityRuntime(): SecurityRuntime {
    runtime ??= new Function("tls", `${SECURITY_HELPER_SOURCE}\nreturn { secAssert, secCertLines, secHeld };`)(tls) as SecurityRuntime;
    return runtime;
}

/** Run a check and return its failure message (undefined = passed). Other errors propagate. */
export async function evaluateSecurity(check: SecurityCheck, calls: SecurityCall[], expected?: string | number): Promise<string | undefined> {
    try {
        await loadSecurityRuntime().secAssert(calls, check, expected);
        return undefined;
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (message.startsWith(SECURITY_FAILURE_PREFIX)) return message;
        throw e;
    }
}

/** What each check protects, shown next to the severity. */
export const SECURITY_BASIS: Record<SecurityCheck, string> = {
    securityHeaders: "browser security headers missing",
    cookieFlags: "session cookie not fully protected",
    corsPolicy: "permissive cross-origin (CORS) setting",
    noExposedFiles: "sensitive file readable by anyone",
    noInfoDisclosure: "server reveals technical details",
    tlsCertificate: "problem with the HTTPS certificate",
    openRedirect: "open redirect to an outside site",
};

/** Which check a failure message came from, judged by its headline. */
export function securityCheckOf(message: string): SecurityCheck | undefined {
    if (/browser security headers? missing or weak/.test(message)) return "securityHeaders";
    if (/session cookies? not fully protected/.test(message)) return "cookieFlags";
    if (/permissive cross-origin \(CORS\) settings?/.test(message)) return "corsPolicy";
    if (/sensitive files? (?:is|are) publicly readable/.test(message)) return "noExposedFiles";
    if (/details? about the server (?:is|are) exposed/.test(message)) return "noInfoDisclosure";
    if (/problems? with the HTTPS certificate/.test(message)) return "tlsCertificate";
    if (/open redirects? to an outside site/.test(message)) return "openRedirect";
    return undefined;
}
