/**
 * Judging: turns what the passive assessment observed (responses as received) into raw results for FIND's `ingest`, using the very same
 * judging logic and wording as the platform's read-only security checks (src/engine/security/checks.ts). Nothing here sends a request:
 * the one check that would make its own connection (the TLS handshake) is given an observation the assessment made through the scope
 * guard instead, and judged by that check's pure function.
 *
 * Each check runs per observed response, so every problem line is tied to the address it was seen on.
 */
import type * as tls from "node:tls";
import type { StorageState } from "../../engine/auth/storage-state.js";
import { evaluateSecurity, loadSecurityRuntime, PROBE_ORIGIN, SCRIPT_COOKIE, SECURITY_FAILURE_PREFIX, TLS_WARN_DAYS, type SecurityCall, type SecurityCheck } from "../../engine/security/checks.js";
import { fromCheckFailure, type RawResult } from "../findings/normalize.js";
import type { DiscoveryResult } from "./types.js";

/** The problem part of a line ("- [low] X is missing, so ... Add X." → "x is missing"), digits folded so day counts do not matter. */
export function lineKey(check: string, line: string): string {
    const text = line.replace(/^-\s*\[\w+\]\s*/, "");
    return `${check}|${text.split(/[.,(]/)[0]!.toLowerCase().replace(/\d+/g, "#").trim()}`;
}

/**
 * The check's failure message for these answers; undefined when it passed or could not judge them (a redirect is not the page, no session
 * cookie). The offline rules eval (eval/offline/rules.ts) judges the same way, so its scores follow this rule.
 */
export async function judgeQuietly(check: SecurityCheck, calls: SecurityCall[], expected?: string): Promise<string | undefined> {
    try {
        return await evaluateSecurity(check, calls, expected);
    } catch (e) {
        if (e instanceof Error && /could not be judged/.test(e.message)) return undefined;
        throw e;
    }
}

async function judgeEach(check: SecurityCheck, calls: SecurityCall[], expected?: (c: SecurityCall) => string | undefined): Promise<RawResult[]> {
    const out: RawResult[] = [];
    for (const call of calls) {
        const message = await judgeQuietly(check, [call], expected?.(call));
        if (message?.startsWith(SECURITY_FAILURE_PREFIX)) out.push(...fromCheckFailure(check, message, call));
    }
    return out;
}

/**
 * Browser security headers, judged on each HTML page that loaded (HSTS only on https, as the check says). FIND's ingest groups the same
 * problem seen on several pages into one site-wide finding with a "seen on" list, so every page's result is handed over.
 */
export const judgeHeaders = (pages: SecurityCall[]) =>
    judgeEach("securityHeaders", pages, (c) => (/^https:/i.test(c.url) ? "csp,frame,nosniff,referrer,hsts" : "csp,frame,nosniff,referrer"));

/** Session-looking cookies without HttpOnly / Secure (https only) / SameSite: each cookie once, from the first answer that set it. */
export async function judgeCookies(calls: SecurityCall[]): Promise<RawResult[]> {
    const out: RawResult[] = [];
    const seen = new Set<string>();
    for (const call of calls) {
        for (const raw of call.setCookies ?? []) {
            const name = raw.split(";")[0]!.split("=")[0]!.trim();
            if (!name || seen.has(name)) continue;
            const single = { ...call, setCookies: [raw] };
            const message = await judgeQuietly("cookieFlags", [single], /^https:/i.test(call.url) ? "httponly,secure,samesite" : "httponly,samesite");
            if (!message) continue;
            seen.add(name);
            out.push(...fromCheckFailure("cookieFlags", message, single));
        }
    }
    return out;
}

/**
 * The saved sign-in's cookies: a signed-in assessment starts from them, so the server never sends their Set-Cookie again. Judged as the
 * browser stored them, like a Set-Cookie of `url`: only the target host's cookies, not ones analytics scripts set, never their value.
 */
export async function judgeSavedCookies(cookies: StorageState["cookies"], url: string): Promise<RawResult[]> {
    const host = new URL(url).hostname.toLowerCase();
    const setCookies = cookies
        .filter((c) => {
            const domain = c.domain.replace(/^\./, "").toLowerCase();
            return (host === domain || host.endsWith(`.${domain}`)) && !SCRIPT_COOKIE.test(c.name) && !(c.expires > 0 && c.expires * 1000 <= Date.now());
        })
        .map((c) => [`${c.name}=(saved)`, ...(c.httpOnly ? ["HttpOnly"] : []), ...(c.secure ? ["Secure"] : []), `SameSite=${c.sameSite}`].join("; "));
    const note = "Judged from the saved sign-in's cookies as the browser stored them: the server sets them when signing in, which the assessment does not do.";
    return (await judgeCookies([{ status: 200, headers: {}, text: "", url, setCookies }])).map((r) => ({ ...r, note }));
}

const echoesWithCredentials = (c: SecurityCall) =>
    c.sent?.origin === PROBE_ORIGIN && c.headers["access-control-allow-origin"]?.trim() === PROBE_ORIGIN && c.headers["access-control-allow-credentials"]?.trim().toLowerCase() === "true";

/** Answers to ordinary GETs sent with a made-up Origin or Origin: null (never contacted); an address that echoes every origin is reported once. */
export const judgeCors = (probes: SecurityCall[]) => judgeEach("corsPolicy", probes.filter((c) => c.sent?.origin !== "null" || !probes.some((o) => o.url === c.url && echoesWithCredentials(o))));

/** Visited addresses with their "where to go next" parameter set to an outside address: a 3xx there is an open redirect. */
export const judgeRedirects = (calls: SecurityCall[]) => judgeEach("openRedirect", calls);

/** Files that should not be public: a hit needs the file's real content signature (a page answered for every path is no hit). */
export const judgeExposedFiles = (calls: SecurityCall[]) => judgeEach("noExposedFiles", calls);

/** Version banners (once per site and banner) and directory listings (per folder). */
export async function judgeDisclosure(calls: SecurityCall[]): Promise<RawResult[]> {
    const results = await judgeEach("noInfoDisclosure", calls);
    const seen = new Set<string>();
    return results.filter((r) => {
        const listing = /lists the files in a folder/.test(r.line ?? "");
        const key = listing ? `${r.url.split(/[?#]/)[0]}|listing` : lineKey(r.check, r.line ?? "");
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

/** What one TLS handshake reported (made by the assessment through the scope guard). */
export interface TlsObservation {
    url: string;
    host: string;
    cert: Partial<tls.PeerCertificate> & { valid_to: string };
    authError?: { code?: string; message?: string };
}

/** The certificate, judged by the existing check's own pure function. */
export function judgeTls(obs: TlsObservation, nowMs = Date.now()): RawResult[] {
    const lines = loadSecurityRuntime().secCertLines({ cert: obs.cert, authError: obs.authError }, obs.host, nowMs, TLS_WARN_DAYS);
    const names = String(obs.cert.subjectaltname || obs.cert.subject?.CN || "").slice(0, 300);
    const note = `Certificate presented by ${obs.host}: valid until ${obs.cert.valid_to}${names ? `; names: ${names}` : ""}${obs.authError ? `; trust check: ${obs.authError.code ?? obs.authError.message ?? "failed"}` : ""}.`;
    return lines.map((line) => ({ check: "tlsCertificate" as const, line, url: obs.url, note }));
}

/** Query parameter names that carry a credential (?token=, ?access_token=, ?api_key=, ?session=, ?password=); not a CSRF or paging token. */
const CREDENTIAL_PARAM =
    /^(?:(?:access|refresh|id|auth|bearer|session|user|client|private)[-_]?)?(?:token|secret|password|passwd|pwd|jwt)$|^(?:api|access|private|secret|client)[-_]?key$|^(?:session|sess|sid|jsessionid|phpsessid|session[-_]?id|auth|authorization)$/i;
/** Links that carry a one-time token by design: password reset, e-mail confirmation, invitation, sign-in callback. */
const ONE_TIME_PATH = /reset|verif|confirm|activat|invit|unsubscrib|magic|callback|oauth/i;
const NOT_A_VALUE = /^(?:true|false|0|1|yes|no|on|off|null|undefined)$/i;
/** Names that are as often a store id, a term or a provider (?sid=3, ?session=2026-spring, ?auth=google): a credential only with a secret-like value. */
const AMBIGUOUS_PARAM = /^(?:session|sess|sid|auth)$/i;
const SECRET_LIKE = /^(?=.*[A-Za-z])(?=.*\d)[\w\-.~+/=%]{16,}$/;

/**
 * Secrets in addresses, judged from what discovery saw (no request): a form whose method attribute says GET with a password field
 * (high, per page), and app addresses carrying a credential-named parameter with a value (medium, one per site). The evidence names
 * the parameters and the paths, never a value.
 */
export function judgeSecretsInAddresses(d: DiscoveryResult): RawResult[] {
    const out: RawResult[] = [];
    for (const page of new Set(d.getPasswordForms ?? [])) {
        let path: string;
        try {
            path = new URL(page).pathname;
        } catch {
            continue;
        }
        out.push({
            check: "other",
            url: page,
            note: `The form on ${path} has a password field and method="get". The form was not sent.`,
            custom: {
                key: "password-in-address",
                check: "secretsInAddress",
                title: "A form sends the password in the address",
                category: "secrets",
                severity: "high",
                confidence: "high",
                description: `The form on ${path} has a password field and says method="get", so the browser puts the typed password in the address when the form is sent.`,
                impact: "The password is kept in the browser history and in server and proxy logs, and can be sent to other sites in the Referer header.",
                remediation: 'Send the form with method="post" and accept it only as a POST on the server.',
                reproduction: `1. Open ${page}.\n2. Type a made-up value (not a real password) in the password field and send the form.\n3. Look at the address bar: the password field's name and the value you typed are in it.`,
            },
        });
    }
    const names = new Set<string>();
    const paths = new Set<string>();
    let origin = "";
    for (const url of [...d.pages.map((p) => p.url), ...d.documents.map((c) => c.url), ...d.apiAnswers.map((c) => c.url)]) {
        let u: URL;
        try {
            u = new URL(url);
        } catch {
            continue;
        }
        if (ONE_TIME_PATH.test(u.pathname)) continue;
        const found = [...u.searchParams].filter(([k, v]) => CREDENTIAL_PARAM.test(k) && v.trim() && !NOT_A_VALUE.test(v.trim()) && (!AMBIGUOUS_PARAM.test(k) || SECRET_LIKE.test(v.trim()))).map(([k]) => k);
        // A session id in the path itself (/account;jsessionid=...).
        for (const m of u.pathname.matchAll(/;(jsessionid|phpsessid|sid)=[^;/]+/gi)) found.push(m[1]!);
        if (!found.length) continue;
        for (const k of found) names.add(k.slice(0, 60));
        paths.add(u.pathname.replace(/;.*$/, "").slice(0, 200));
        origin ||= u.origin;
    }
    if (names.size) {
        const list = [...names].slice(0, 10).join(", ");
        const seen = [...paths].slice(0, 10);
        out.push({
            check: "other",
            url: `${origin}/`,
            note: `Parameter names: ${list}. Seen on: ${seen.join(", ")}${paths.size > seen.length ? ", …" : ""}. The values are not kept.`,
            custom: {
                key: "credential-in-address",
                check: "secretsInAddress",
                title: "Credentials are sent in addresses",
                category: "secrets",
                severity: "medium",
                scope: "site",
                description: `The application's own addresses carry parameters named like credentials (${list}), for example on ${seen[0]}.`,
                impact: "Addresses are kept in the browser history and in server and proxy logs, and can be sent to other sites in the Referer header, so a token, key or session id in them can be read and reused by others.",
                remediation: "Send tokens, keys and session ids in a header (Authorization) or a cookie, not in the address. Turn off session ids in addresses (for example ;jsessionid) in the server's settings.",
                reproduction: `1. Open the application in a browser and press F12 to open Developer tools, then choose the Network tab.\n2. Open ${origin}${seen[0]} the way the application does.\n3. Look at the request addresses: ${list} appear in them.`,
            },
        });
    }
    return out;
}
