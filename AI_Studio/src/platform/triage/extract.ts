/**
 * Pure extraction of triage facts from one bug (port of Crowd4Test's triage ingest/extract.ts).
 *
 * Nothing here invents a value: a field the bug does not state stays null or empty and, where triage needs it, adds a missing-information
 * code. The bug is only read; the result (stored as profile_json) is a derived view.
 */

export const NORMALISER_VERSION = 5;

/** The text fields of a triage_bugs row that extraction and matching read. */
export interface TriageBugText {
    id: string;
    title: string;
    description: string | null;
    steps: string | null;
    expected: string | null;
    actual: string | null;
    environment: string | null;
    area: string | null;
}

export const MISSING_INFO_CODES = ["steps", "expected", "actual", "environment"] as const;
export type MissingInfoCode = (typeof MISSING_INFO_CODES)[number];

export interface Environment {
    /** The environment text as the bug states it. */
    text: string | null;
    browser: string | null;
    browserVersion: string | null;
    os: string | null;
    osVersion: string | null;
    device: string | null;
}

export interface ReportFacts {
    version: number;
    errorSignature: string | null;
    urls: string[];
    endpoints: string[];
    stackFrames: string[];
    components: string[];
    environment: Environment;
    missingInfo: MissingInfoCode[];
}

// ─── text helpers ───────────────────────────────────────────────────────────

/** Empty, or a placeholder a person types to get past a required field. */
const PLACEHOLDER = /^(n\/?a|na|none|nil|null|[-–—]+|\.+|tbd|todo|same|same as above|see above|nothing|\?+)$/i;

export function isBlank(value: string | null | undefined): boolean {
    if (value == null) return true;
    const t = value.trim();
    return t.length === 0 || PLACEHOLDER.test(t);
}

function clean(value: string | null | undefined): string | null {
    return isBlank(value) ? null : value!.trim();
}

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/** One path segment that is an identifier rather than a name. */
function isIdSegment(seg: string): boolean {
    if (/^\d+$/.test(seg)) return true;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) return true;
    if (/^[0-9a-f]{12,}$/i.test(seg)) return true; // hex ids, object ids
    if (/^c[a-z0-9]{20,}$/.test(seg)) return true; // cuid
    // mixed letters+digits token of 10+ chars (order ids like ORD8F3K2Q9Z1)
    if (seg.length >= 10 && /\d/.test(seg) && /[a-z]/i.test(seg) && /^[a-z0-9_-]+$/i.test(seg)) return true;
    return false;
}

function normalisePath(path: string): string {
    const segs = path
        .split("/")
        .filter((s) => s.length > 0)
        .map((s) => {
            let d = s;
            try {
                d = decodeURIComponent(s);
            } catch {
                /* keep raw */
            }
            return isIdSegment(d) ? ":id" : d.toLowerCase();
        });
    return "/" + segs.join("/");
}

const uniq = <T>(items: T[]): T[] => [...new Set(items)];

// ─── URLs and endpoints ─────────────────────────────────────────────────────

const URL_RE = /\bhttps?:\/\/[^\s<>"'`)\]]+/gi;
const ASSET_FILE = /\.(?:m?js|cjs|jsx|tsx?|css|map)(?::\d+)*$/i;

/** Every web address in the text: host lower-cased, query and fragment dropped, ids collapsed. */
export function extractUrls(text: string): string[] {
    const out: string[] = [];
    for (const m of text.matchAll(URL_RE)) {
        const raw = m[0].replace(/[.,;:!?]+$/, "");
        try {
            const u = new URL(raw);
            // A script or style file (a stack line's bundle) is not a page the report is about.
            if (ASSET_FILE.test(u.pathname)) continue;
            const path = normalisePath(u.pathname);
            out.push(`${u.protocol}//${u.host.toLowerCase()}${path === "/" ? "" : path}`);
        } catch {
            /* not a URL after all */
        }
    }
    return uniq(out);
}

const METHOD_RE = /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(?:https?:\/\/[^\s/]+)?(\/[^\s?#"'`)\],;]*)/g;

/** "GET /api/cart/:id" style endpoints, only where the bug names the HTTP method next to the path: a bare page link is a URL. */
export function extractEndpoints(text: string): string[] {
    const out: string[] = [];
    for (const m of text.matchAll(METHOD_RE)) out.push(`${m[1]} ${normalisePath(m[2]!.replace(/[.:!]+$/, ""))}`);
    return uniq(out);
}

// ─── error signature ────────────────────────────────────────────────────────

// A quote not glued to a word, so the apostrophes of "can't" and "user's" are not read as quotes.
const QUOTED = /(?<![\w])(["'`])((?:(?!\1).){0,200})\1(?![\w])/g;
/** A short identifier (a property or field name) says which error it is and is kept; any other quoted value is data and is masked. */
const quotedValue = (_: string, _q: string, value: string) => (/^[A-Za-z_$][\w$]{0,39}$/.test(value) ? `'${value}'` : "<str>");

/** Numbers, ids, hex, quoted data and a closing full stop removed, so two runs of the same failure compare equal. */
export function normaliseMessage(message: string): string {
    return message
        .replace(QUOTED, quotedValue)
        .replace(URL_RE, "<url>")
        .replace(UUID, "<id>")
        .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
        .replace(/\b[0-9a-f]{12,}\b/gi, "<hex>")
        .replace(/\b(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{10,}\b/gi, "<id>")
        .replace(/\d+(?:\.\d+)*/g, "#")
        .replace(/\s+/g, " ")
        .replace(/[\s.]+$/, "")
        .trim()
        .toLowerCase();
}

const EXCEPTION_RE = /(?:^|[\s(:])((?:Uncaught\s+(?:\(in promise\)\s+)?)?(?:[A-Za-z_$][\w$]*\.)*[A-Z][\w$]*(?:Error|Exception)(?::[ \t]*[^\n]{0,300})?)/m;
const CAUSED_BY = /^\s*Caused by:\s*([^\n]+)/gm;
/** A status the text says should come ("should return 400", "expected status 422", "instead of 404"), not the one that came. */
const WANTED_BEFORE = /\b(?:should(?!\s*n[o'’]t)|must(?!\s*n[o'’]t)|expect(?:s|ed|ing)?|supposed\s+to|instead\s+of)\s+(?:\w+\s+)?$/i;

/**
 * Firefox, Safari and older Chrome or Node word the same TypeError differently; each is written as current Chrome does, so one crash
 * seen in two browsers is one error. (Safari's "evaluating 'cart.items'" would otherwise be masked as data, making every such crash equal.)
 */
function chromeWording(message: string): string {
    return message
        .replace(/can[’']t access property (["'`]?)([\w$]+)\1, .+? is (undefined|null)\b/i, "Cannot read properties of $3 (reading '$2')")
        .replace(/\b(undefined|null) is not an object \(evaluating ['"`][^'"`]*\.([\w$]+)['"`]\)/i, "Cannot read properties of $1 (reading '$2')")
        .replace(/Cannot read property (['"`])([^'"`]+)\1 of (undefined|null)\b/i, "Cannot read properties of $3 (reading '$2')");
}
/** Error codes a bug quotes verbatim: Chrome/Node ERR_*, Node system errors, Oracle ORA-#####. */
const ERROR_CODE_RE = /\b(ERR_[A-Z0-9_]{3,}|ORA-\d{5}|E(?:NOENT|CONNREFUSED|CONNRESET|TIMEDOUT|ACCES|PERM|ADDRINUSE|PIPE|NOTFOUND|HOSTUNREACH))\b/;
const STATUS_ONLY = /:\s*(?:request failed with )?status(?: code)?\s*([45]\d\d)\s*\.?\s*$/i;
const HTTP_STATUS_RE =
    /\b(?:HTTP(?:\/[\d.]+)?\s*|status(?:\s*code)?\s*[:=]?\s*|error\s+|return(?:s|ed)?\s+(?:an?\s+)?|got\s+(?:an?\s+)?)?([45]\d\d)\s*(Bad Request|Unauthorized|Forbidden|Not Found|Method Not Allowed|Conflict|Gone|Unprocessable (?:Entity|Content)|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out)?\b/gi;

function statusFromMatch(m: RegExpMatchArray): string | null {
    const prefix = m[0].slice(0, m[0].indexOf(m[1]!)).trim();
    // A bare 3-digit number is not a status unless the text says so.
    if (!prefix && !m[2]) return null;
    return `http ${m[1]}${m[2] ? " " + m[2].toLowerCase().replace(/-/, "") : ""}`;
}

/** The first error the bug quotes (exception line, error code or HTTP failure status), searched in the texts in order; null when none. */
export function extractErrorSignature(...texts: (string | null)[]): string | null {
    for (const raw of texts) {
        // The expected result says what should happen: an error or status quoted there is not the bug's.
        const text = raw && withoutExpected(raw);
        if (!text) continue;
        let ex = EXCEPTION_RE.exec(text);
        // A framework's or the language's wrapper (Spring's NestedServletException) says nothing about which defect it is: its root cause does.
        const cause = ex && javaFramework(/^[\w$.]+/.exec(ex[1]!)?.[0] ?? "") ? [...text.matchAll(CAUSED_BY)].at(-1) : undefined;
        if (cause) ex = EXCEPTION_RE.exec(cause[1]!) ?? ex;
        // An exception that only reports an HTTP status (axios: "Request failed with status code 500") is that bare status, not one shared
        // cause: normalising would also make its 404 and 500 equal.
        const status = ex && STATUS_ONLY.exec(ex[1]!);
        if (status) return `http ${status[1]}`;
        if (ex) return normaliseMessage(chromeWording(ex[1]!.replace(/^Uncaught\s+(?:\(in promise\)\s+)?/i, "")));
        const code = ERROR_CODE_RE.exec(text);
        if (code) return code[1]!.toLowerCase();
        // Every 3-digit number, not only the first: in "POST /api/cart/456 returns 500" the id comes before the status.
        for (const status of text.matchAll(HTTP_STATUS_RE)) {
            const s = !WANTED_BEFORE.test(text.slice(Math.max(0, status.index! - 40), status.index)) && statusFromMatch(status);
            if (s) return s;
        }
    }
    return null;
}

// ─── stack frames ───────────────────────────────────────────────────────────

const JS_FRAME = /^\s*at\s+(?:(.+?)\s+\()?((?:[a-z]+:\/\/)?[^\s()]+?)(?::\d+){1,2}\)?\s*$/i;
// A class loader or module may come first ("app//", "java.base/"); Spring Boot's log ends a frame with its jar ("~[spring-webmvc-5.3.20.jar:5.3.20]").
const JAVA_FRAME = /^\s*at\s+(?:[\w.$@-]+\/{1,2})?([\w$.<>]+)\(([^():]+)(?::\d+)?\)(?:\s*~?\[[^\]]*\])?\s*$/;
const PY_FRAME = /^\s*File\s+"([^"]+)",\s+line\s+\d+,\s+in\s+(\S+)/;

/** A minified bundle's frames (no function name, or one of 1-2 letters) match every error in the app, so they are not kept. */
const named = (fn: string | undefined) => (fn?.replace(/^(?:async|new)\s+/, "").split(".").pop()?.length ?? 0) > 2;
/**
 * A frame of an installed package or of the language itself (axios's settle, Django's request handler, Integer.parseInt) is the same in
 * every error that passes through it, so it says nothing about which defect this is: only the app's own frames are kept.
 */
const installed = (file: string) => /[\\/](?:node_modules|site-packages|dist-packages)[\\/]|^node:|[\\/]lib[\\/]python\d[\d.]*[\\/]/i.test(file);
/** The JVM's own classes and the frameworks every request passes through (Spring, Tomcat, Hibernate, Jetty, Netty): never the app's. */
const javaFramework = (name: string) =>
    /^(?:java|javax|jakarta|jdk|sun|com\.sun|kotlin|kotlinx|scala|org\.springframework|org\.apache|org\.hibernate|org\.eclipse\.jetty|io\.netty|io\.undertow|reactor|com\.fasterxml|org\.glassfish)\./.test(name);

function frameFile(file: string): string {
    let f = file;
    try {
        if (/^[a-z]+:\/\//i.test(f)) f = new URL(f).pathname;
    } catch {
        /* keep */
    }
    f = f.split(/[?#]/)[0] ?? f;
    // bundle hashes: main.3f9a1c2b.js -> main.<hash>.js
    return f.replace(/\.[0-9a-f]{6,}(?=\.[a-z]+$)/i, ".<hash>");
}

/** The top five of the app's own stack frames quoted in the bug, from the first text that has any, line and column numbers removed. */
export function extractStackFrames(...texts: (string | null)[]): string[] {
    const out: string[] = [];
    for (const text of texts) {
        if (!text) continue;
        for (const line of text.split(/\r?\n/)) {
            const java = JAVA_FRAME.exec(line);
            const js = java ? null : JS_FRAME.exec(line);
            const py = PY_FRAME.exec(line);
            if (java) {
                if (!javaFramework(java[1]!)) out.push(`${java[1]} (${java[2]})`);
            } else if (js) {
                if (named(js[1]) && !installed(js[2]!)) out.push(`${js[1]} (${frameFile(js[2]!)})`);
            } else if (py && !installed(py[1]!)) {
                // A Python traceback lists the most recent call last: its top is its last frame.
                out.unshift(`${py[2]} (${frameFile(py[1]!)})`);
            }
        }
        if (out.length) break; // frames from one block only
    }
    return uniq(out).slice(0, 5);
}

// ─── environment ────────────────────────────────────────────────────────────

const OS_RE = /\b(windows|mac\s?os(?:\s?x)?|ipados|ios|android|chrome\s?os|ubuntu|linux)\b[\s/v]*(\d+(?:\.\d+)*)?/i;
const BROWSER_RE = /\b(chrome|chromium|firefox|safari|microsoft edge|edge|opera|samsung internet|brave)\b(?!\s?os)[\s/v]*(\d+(?:\.\d+)*)?/i;
const DEVICE_RE =
    /\b(iphone(?:\s?\d+)?(?:\s(?:pro max|pro|plus|mini|max|se))?|ipad(?:\s(?:pro|air|mini))?|pixel\s?\d+a?(?:\spro)?|galaxy\s[a-z]?\d+\w*|oneplus\s?\d+\w*)/i;

/** The bug's one environment text read into its parts; a part the text does not name stays null. */
export function parseEnvironment(value: string | null): Environment {
    const text = clean(value);
    if (!text) return { text: null, browser: null, browserVersion: null, os: null, osVersion: null, device: null };
    const os = OS_RE.exec(text);
    const browser = BROWSER_RE.exec(text);
    const device = DEVICE_RE.exec(text);
    return {
        text,
        browser: browser?.[1] ?? null,
        browserVersion: browser?.[2] ?? null,
        os: os?.[1] ?? null,
        osVersion: os?.[2] ?? null,
        device: device?.[1] ?? null,
    };
}

/**
 * Whether a text names where the bug was seen: a device, a system, or a browser. A bare "windows" or "edge" is an everyday word, so
 * those two count only with a version ("Windows 11", "Edge 120").
 */
function namesEnvironment(text: string): boolean {
    const e = parseEnvironment(text);
    const plain = (name: string | null, version: string | null, word: string) => !!name && (!!version || name.toLowerCase() !== word);
    return !!e.device || plain(e.os, e.osVersion, "windows") || plain(e.browser, e.browserVersion, "edge");
}

// ─── sections of a free text ────────────────────────────────────────────────

type Section = "steps" | "expected" | "actual";
/** A line that heads one part of a report ("Steps to reproduce:", "*Expected result:* ...", "3. Actual: ..."), with the text after its colon. */
const SECTION_HEADING =
    /^(?:[-*•#]+\s*|\d+[.)]\s+)?[*_]{0,2}(steps(?:\s+to\s+reproduce)?|repro(?:duction)?\s+steps|expected|actual)(?:\s+(?:results?|behaviou?r|outcome))?[*_]{0,2}\s*(?::[*_]{0,2}\s*(.*))?$/i;

/**
 * Each line of a free text with the part it is under (null above the first heading, and after a blank line that ends a part's text); a
 * heading line gives the text after its colon.
 */
function sectionLines(text: string | null): { at: Section | null; text: string }[] {
    const out: { at: Section | null; text: string }[] = [];
    let at: Section | null = null;
    let filled = false;
    for (const raw of (text ?? "").split(/\r?\n/)) {
        const h = SECTION_HEADING.exec(raw.trim());
        if (h) {
            const w = h[1]!.toLowerCase();
            at = w.startsWith("exp") ? "expected" : w.startsWith("act") ? "actual" : "steps";
            const after = h[2]?.replace(/[*_]+/g, "") ?? "";
            filled = after.trim() !== "";
            out.push({ at, text: after });
            continue;
        }
        if (!raw.trim()) {
            if (filled) at = null;
        } else filled = true;
        out.push({ at, text: raw });
    }
    return out;
}

/**
 * The parts a free text states under their own heading, each with some text: a tracker with no steps, expected or actual field (a Jira
 * export) puts them in its description.
 */
function statedSections(text: string | null): Set<Section> {
    return new Set(sectionLines(text).flatMap((l) => (l.at && !isBlank(l.text) ? [l.at] : [])));
}

/** The text without its expected-result part. */
function withoutExpected(text: string): string {
    return sectionLines(text)
        .filter((l) => l.at !== "expected")
        .map((l) => l.text)
        .join("\n");
}

// ─── components ─────────────────────────────────────────────────────────────

function componentsOf(area: string | null, urls: string[], endpoints: string[]): string[] {
    const out: string[] = [];
    if (area) out.push(area.trim().toLowerCase());
    const paths = [
        ...urls.map((u) => {
            try {
                return new URL(u).pathname;
            } catch {
                return "";
            }
        }),
        ...endpoints.map((e) => e.split(" ")[1] ?? ""),
    ];
    for (const p of paths) {
        for (const seg of p.split("/")) {
            if (!seg || seg === ":id" || seg === "api" || /^v\d+$/.test(seg)) continue;
            if (/\.[a-z0-9]+$/i.test(seg)) continue; // file names
            out.push(seg);
        }
    }
    return uniq(out);
}

// ─── the whole bug ──────────────────────────────────────────────────────────

export function extractFacts(bug: TriageBugText): ReportFacts {
    const steps = clean(bug.steps);
    const expected = clean(bug.expected);
    const actual = clean(bug.actual);
    const description = clean(bug.description);
    const allText = [bug.title, description, steps, expected, actual].filter(Boolean).join("\n");
    const urls = extractUrls(allText);
    const endpoints = extractEndpoints(allText);
    const environment = parseEnvironment(bug.environment);

    // A part stated under its heading in the description (or the expected and actual results in the steps) is not missing.
    const stated = new Set([...statedSections(description), ...statedSections(steps)]);
    const missing: MissingInfoCode[] = [];
    if (!steps && !stated.has("steps")) missing.push("steps");
    if (!expected && !stated.has("expected")) missing.push("expected");
    if (!actual && !stated.has("actual")) missing.push("actual");
    // A report that says "in Chrome 120 on Windows 11" in its steps or description has stated its environment, field or not.
    if (!environment.text && !namesEnvironment(allText)) missing.push("environment");

    return {
        version: NORMALISER_VERSION,
        errorSignature: extractErrorSignature(actual, description, steps, bug.title),
        urls,
        endpoints,
        stackFrames: extractStackFrames(actual, description, steps),
        components: componentsOf(clean(bug.area), urls, endpoints),
        environment,
        missingInfo: missing,
    };
}
