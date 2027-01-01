/**
 * The UX agent's problems, one per thing to fix: the page health checks' lines (health/checks.ts) grouped across pages, so the same broken
 * link on 8 pages is one problem with 8 pages, each said in plain words with what it means for a visitor and what to do.
 */
import type { HealthCheck } from "../../engine/health/checks.js";
import { SEVERITIES, type Severity } from "../../engine/validation/severity.js";
import type { UxPage } from "./ux.js";

export interface UxIssue {
    id: string;
    check: HealthCheck;
    title: string;
    /** What it means for a visitor; null when the check said only that something is wrong. */
    what: string | null;
    fix: string;
    severity: Severity | null;
    pages: Array<{ path: string; run: number; jobId: string }>;
    /** What the check wrote, each different text once: addresses, error texts, status codes. */
    seen: string[];
}

type Said = Pick<UxIssue, "title" | "what" | "fix"> & { key: string };

const clip = (s: string, n = 90) => (s.length > n ? `${s.slice(0, n - 3).trimEnd()}...` : s);
/** A full address as the page sees it: without its scheme. */
const bare = (a: string) => a.replace(/^https?:\/\//i, "");

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX = /\b(?=[0-9a-f]*\d)[0-9a-f]{8,}\b/gi;
/**
 * A text without what changes from one page or load to the next (record numbers, ids, times), so one error is one problem. A status or error
 * code stays: "status 404" and "status 500" are two errors, and so are React's "error #418" and "error #423".
 * shortcut: numbers, UUIDs and hex ids only; an id of random letters still splits an error. Add its shape here when one is met.
 */
export const steady = (s: string) => s.replace(UUID, "#").replace(HEX, "#").replace(/(?<!\b(?:(?:status|code|http)[ :=]*|error #)\d*)\d+/gi, "#");
/** The same for a request's address: whole path parts and query values only, so /img/1.png and /img/2.png stay two missing pictures. */
const steadyAddress = (a: string) => {
    const [path = "", query] = a.split(/\?(.*)/s);
    return path.split("/").map((p) => (/^#?$/.test(steady(p)) ? steady(p) : p)).join("/") + (query === undefined ? "" : `?${steady(query)}`);
};

const ERROR_PAGE = "Visitors who follow it get an error page instead of what they clicked for.";
const MISSING_PART = "The part of the page that needs it may be missing or out of date.";
const DEVELOPER = "Ask a developer to fix it: the exact message and where it comes from are in the technical details.";
const SERVER_DOWN = "Check that the address is right and that the server behind it is running.";

const BASICS: Array<[RegExp, Omit<Said, "key">]> = [
    [/no title/, { title: "The page has no title", what: "Browser tabs, bookmarks and search results show its address instead of a name.", fix: "Give the page a short title that says what it is." }],
    [/declare its language/, { title: "The page does not say which language it is in", what: "A screen reader may read it aloud in the wrong language, and a browser may not offer to translate it.", fix: "State the page's language in its HTML." }],
    [/viewport/, { title: "Phones may show a shrunken desktop page", what: "Visitors on a phone have to zoom in and scroll sideways to read it.", fix: "Add the viewport setting for phones to the page's HTML." }],
    [/no main heading/, { title: "The page has no main heading", what: "People who use a screen reader, and search engines, look for it to learn what the page is about.", fix: "Give the page one main heading." }],
    [/main headings/, { title: "The page has more than one main heading", what: "People who use a screen reader, and search engines, cannot tell which one says what the page is about.", fix: "Keep one main heading and make the others subheadings." }],
];

/** One line of a check in plain words; undefined for a line in no known form (an older run's). */
function said(check: HealthCheck, text: string): Said | undefined {
    if (check === "noBrokenLinks") {
        const picture = pictureOf(text);
        if (picture) return { key: `picture ${picture.src}`, title: `A picture does not load: ${clip(picture.alt || bare(picture.src))}`, what: "Visitors see an empty or broken picture.", fix: "Put the picture back, or correct its address on the page." };
        const m = /^(.+) (?:returned HTTP (\d+)|(could not be reached)|shows a "not found" page)$/.exec(text);
        if (!m) return undefined;
        const at = clip(m[1]!);
        if (m[3]) return { key: `link silent ${m[1]}`, title: `A link leads to a page that does not answer: ${at}`, what: "Visitors who follow it wait, and then see their browser's own error.", fix: SERVER_DOWN };
        if (Number(m[2]) >= 500) return { key: `link error ${m[1]}`, title: `A link leads to a page that fails with a server error: ${at}`, what: ERROR_PAGE, fix: "Ask a developer why the server fails for this address; the link itself may be right." };
        return { key: `link gone ${m[1]}`, title: `A link leads to a page that does not exist: ${at}`, what: ERROR_PAGE, fix: "Correct or remove the link, or bring the page back." };
    }
    if (check === "noConsoleErrors") {
        const m = /^(Uncaught error|console\.error): (.*?)(?: \(at ([^()]+)\))?$/s.exec(text);
        if (!m) return undefined;
        const [, kind, message = "", at = ""] = m;
        // Where in a script file it was thrown tells two errors apart; a script written in the page itself has the page's own address, which does not.
        const file = /^(.*\.[mc]?[jt]sx?)(?:\?.*)?(:\d+)$/.exec(at);
        const key = `${kind} ${steady(message).slice(0, 100)} ${file ? steady(file[1]!) + file[2] : ""}`;
        return kind === "Uncaught error"
            ? { key, title: `A script stops with an error: ${clip(message)}`, what: "What the script does on the page (a button, a form, a list) may not work for visitors.", fix: DEVELOPER }
            : { key, title: `A script reports an error: ${clip(message)}`, what: "Something on the page did not go as its script expected, so visitors may miss a part of it.", fix: DEVELOPER };
    }
    if (check === "noFailedRequests") {
        const r = requestOf(text);
        if (!r) return undefined;
        const at = clip(r.address);
        const key = (kind: string) => `request ${kind} ${r.method} ${steadyAddress(r.address)}`;
        if (r.foreign) return { key: key("script"), title: `A script from another site does not load: ${at}`, what: "What it adds to the page (a chat, a map, a payment form) may be missing.", fix: "Correct or remove it on the page, or ask the company it comes from." };
        if (!r.status) return { key: key("silent"), title: `Something the page asks for gets no answer: ${at}`, what: MISSING_PART, fix: SERVER_DOWN };
        if (r.status >= 500) return { key: key("error"), title: `The server fails on something the page asks for: ${at}`, what: MISSING_PART, fix: "Ask a developer why the server answers this address with an error." };
        if (r.status === 404 || r.status === 410) return { key: key("gone"), title: `The page asks for something that does not exist: ${at}`, what: MISSING_PART, fix: "Put it back at this address, or stop the page asking for it." };
        return { key: key("refused"), title: `The server refuses something the page asks for: ${at}`, what: MISSING_PART, fix: "Ask a developer whether the page asks for the right thing, and whether visitors may have it." };
    }
    if (check === "noMixedContent") return { key: `insecure ${text}`, title: `The page loads something over an insecure connection: ${clip(bare(text))}`, what: "Browsers block it or warn about it, so a part of the page may be missing.", fix: "Load it from an address that starts with https://." };
    const basic = BASICS.find(([re]) => re.test(text))?.[1];
    return basic && { ...basic, key: basic.title };
}

const pictureOf = (text: string) => {
    const m = /^Image (?:"(.*)" \((.+)\)|(.+)) did not load$/.exec(text);
    return m && { alt: m[1] ?? "", src: m[2] ?? m[3]! };
};
const requestOf = (text: string) => {
    const m = /^(Script from another host: )?([A-Z]+) (.+?) (?:returned HTTP (\d+)|failed \(.*\))(?: \(\d+ times\))?$/.exec(text);
    return m && { foreign: Boolean(m[1]), method: m[2]!, address: m[3]!, status: Number(m[4] ?? 0) };
};
/** A picture's full address as the failed-request line writes it: the site's own host is left out there, another's is kept. */
const sameFile = (src: string, address: string) => bare(src) === address || bare(src).replace(/^[^/]*/, "") === address;

/** When a check said only that something is wrong, or wrote a line in no known form. */
const PLAIN: Record<HealthCheck, string> = {
    noBrokenLinks: "A link or picture is broken",
    noConsoleErrors: "A script reports an error",
    noFailedRequests: "Something the page asks for fails",
    noMixedContent: "The page loads something over an insecure connection",
    pageBasics: "A basic detail of the page is missing",
};
const CHECK_ORDER = Object.keys(PLAIN);
const rank = (s: Severity | null) => (s ? SEVERITIES.indexOf(s) : SEVERITIES.length);

/** The problems of the pages that have any (a page a person marked not a bug is left out), worst first, then the one on most pages. */
export function issuesOf(pages: readonly UxPage[]): UxIssue[] {
    const out = new Map<string, UxIssue>();
    for (const p of pages) {
        if (p.state !== "problems") continue;
        const pictures = p.checks.flatMap((c) => (c.check === "noBrokenLinks" ? c.problems : [])).flatMap((x) => pictureOf(x.text) ?? []);
        for (const c of p.checks) {
            // "...and 2 more" names no problem: counted in unlistedOf.
            const named = c.problems.filter((x) => x.severity !== null);
            for (const x of named.length ? named : [{ severity: null, text: c.summary }]) {
                // A picture that does not load is also a failed request of the page: one problem.
                const asked = c.check === "noFailedRequests" ? requestOf(x.text) : null;
                const picture = asked && pictures.find((i) => sameFile(i.src, asked.address));
                const words = picture ? said("noBrokenLinks", `Image ${picture.src} did not load`)! : (said(c.check, x.text) ?? { key: `${c.check} ${x.text}`, title: PLAIN[c.check], what: null, fix: c.advice });
                const had = out.get(words.key);
                const i = had ?? { id: words.key, check: picture ? "noBrokenLinks" : c.check, title: words.title, what: words.what, fix: words.fix, severity: x.severity, pages: [], seen: [] };
                if (rank(x.severity) < rank(i.severity)) i.severity = x.severity;
                if (!i.pages.some((q) => q.path === p.path)) i.pages.push({ path: p.path, run: p.run, jobId: p.jobId });
                if (!i.seen.includes(x.text)) i.seen.push(x.text);
                out.set(words.key, i);
            }
        }
    }
    return [...out.values()].sort((a, b) => rank(a.severity) - rank(b.severity) || b.pages.length - a.pages.length || CHECK_ORDER.indexOf(a.check) - CHECK_ORDER.indexOf(b.check) || a.title.localeCompare(b.title));
}

/** Problems a page's check counted but did not name (it lists five of a kind at most), and the pages: never a silent gap. */
export function unlistedOf(pages: readonly UxPage[]): { count: number; pages: string[] } {
    const on = pages
        .filter((p) => p.state === "problems")
        .map((p) => ({ path: p.path, n: p.checks.flatMap((c) => c.problems).reduce((n, x) => n + Number((x.severity === null && /^\.\.\.and (\d+) more$/.exec(x.text)?.[1]) || 0), 0) }))
        .filter((p) => p.n);
    return { count: on.reduce((n, p) => n + p.n, 0), pages: on.map((p) => p.path) };
}
