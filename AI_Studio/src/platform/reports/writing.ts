/**
 * Writing rules for agent reports (report-quality CONTRACT.md §4, RQ-C), enforced in code where code can: one copy of each claim and
 * finding, no stock filler, raw engine text turned into plain words, and technical terms the report uses explained once. Pure, no I/O.
 */
import type { AgentReport, Claim, ReportFinding } from "./agent-report.js";

const SPACE = /\s+/g;
/** Text as compared for duplicates: case, spacing, quotes and the end mark do not make two sentences different. */
export const normalise = (s: string) =>
    s
        .toLowerCase()
        .replace(/[“”"'‘’`]/g, "")
        .replace(SPACE, " ")
        .replace(/[\s.;:!,]+$/, "")
        .trim();

/** A repeat's evidence and findings join the copy that stays. */
function mergeClaim(into: Claim, from: Claim): void {
    for (const e of from.evidence) if (!into.evidence.includes(e)) into.evidence.push(e);
    if (from.findingIds?.length) into.findingIds = [...new Set([...(into.findingIds ?? []), ...from.findingIds])];
}

/** One claim per text: a repeat is dropped and its evidence joins the first copy's. Order kept. */
export function dedupeClaims(claims: readonly Claim[]): Claim[] {
    const out: Claim[] = [];
    const at = new Map<string, Claim>();
    for (const c of claims) {
        const key = `${c.kind}|${normalise(c.text)}`;
        const first = at.get(key);
        if (first) {
            mergeClaim(first, c);
            continue;
        }
        const copy = { ...c, evidence: [...c.evidence], ...(c.findingIds ? { findingIds: [...c.findingIds] } : {}) };
        at.set(key, copy);
        out.push(copy);
    }
    return out;
}

/**
 * One copy of each sentence across groups of claims (summary, sections, findings, limitations, recommendations, in reading order): a
 * sentence keeps its first place, a later copy is dropped and its evidence joins the first. Within a group, the same. Kind is ignored:
 * the same words said as a fact and as an observation are still the same words.
 */
export function dedupeAcross(groups: ReadonlyArray<readonly Claim[]>): Claim[][] {
    const first = new Map<string, Claim>();
    return groups.map((g) =>
        g.flatMap((c) => {
            const k = normalise(c.text);
            const had = first.get(k);
            if (had) {
                mergeClaim(had, c);
                return [];
            }
            const copy = { ...c, evidence: [...c.evidence], ...(c.findingIds ? { findingIds: [...c.findingIds] } : {}) };
            first.set(k, copy);
            return [copy];
        }),
    );
}

/**
 * One finding per defect: the same id, or the same title on the same affected places (a failed check and the verified finding of that
 * check, an issue seen on two runs). The first copy stays (the caller orders the most important first); a verified copy wins over an
 * unverified one; evidence, affected places and claims are merged. Returns the findings and, for each dropped id, the id it merged into.
 */
export function dedupeFindings(findings: readonly ReportFinding[]): { findings: ReportFinding[]; mergedInto: Record<string, string> } {
    const out: ReportFinding[] = [];
    const mergedInto: Record<string, string> = {};
    const keyOf = (f: ReportFinding) => `${normalise(f.title)}|${[...f.affected].map(normalise).sort().join(",")}`;
    for (const f of findings) {
        const same = out.find((o) => o.id === f.id || keyOf(o) === keyOf(f) || (f.findingId && o.findingId === f.findingId));
        if (!same) {
            out.push({ ...f, affected: [...f.affected], evidence: [...f.evidence], claims: [...f.claims] });
            continue;
        }
        if (same.id !== f.id) mergedInto[f.id] = same.id;
        if (f.verified && !same.verified) {
            // The verified one's facts lead; the other's evidence is kept.
            const keep = { ...f, affected: [...f.affected], evidence: [...f.evidence], claims: [...f.claims] };
            mergeInto(keep, same);
            if (same.id !== keep.id) mergedInto[same.id] = keep.id;
            delete mergedInto[keep.id];
            out[out.indexOf(same)] = keep;
            continue;
        }
        mergeInto(same, f);
    }
    for (const f of out) f.claims = dedupeClaims(f.claims);
    return { findings: out, mergedInto };
}
function mergeInto(into: ReportFinding, from: ReportFinding) {
    for (const a of from.affected) if (!into.affected.some((x) => normalise(x) === normalise(a))) into.affected.push(a);
    for (const e of from.evidence) if (!into.evidence.includes(e)) into.evidence.push(e);
    into.claims.push(...from.claims);
    into.testId ??= from.testId;
    if (from.testIds) into.testIds = [...new Set([...(into.testIds ?? []), ...from.testIds])];
    into.findingId ??= from.findingId;
}

/**
 * Stock phrases that say nothing about this run (they would fit any report), and hedges that pad. A report sentence holding one is
 * reworded by its producer; an AI-written summary holding one is rejected and the rules' summary is used.
 */
export const BANNED_FILLER: readonly string[] = [
    "it is important to note",
    "it is worth noting",
    "it should be noted",
    "in today's",
    "in conclusion",
    "overall, the",
    "comprehensive analysis",
    "comprehensive overview",
    "robust",
    "seamless",
    "leverage",
    "cutting-edge",
    "state-of-the-art",
    "best practices",
    "delve",
    "a testament to",
    "plays a crucial role",
    "crucial role",
    "various aspects",
    "a wide range of",
    "ensure a smooth",
    "enhance the user experience",
    "improve the overall",
    "overall quality",
    "further investigation may be needed",
    "it is recommended to",
    "should be addressed",
    "as an ai",
    "i hope this",
    "rest assured",
    "needless to say",
];

/** The banned phrases a text holds (lower case), in list order. */
export function fillerProblems(text: string): string[] {
    const t = ` ${text.toLowerCase().replace(/[’]/g, "'").replace(SPACE, " ")} `;
    return BANNED_FILLER.filter((p) => new RegExp(`(?<![a-z])${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z])`).test(t));
}

/** Terms a non-technical reader may not know, each with when it counts as used and what it means here. */
export const GLOSSARY: ReadonlyArray<{ term: string; match: RegExp; meaning: string }> = [
    { term: "API", match: /\bAPIs?\b/, meaning: "The interface programs use to talk to the application: a request goes to an address and an answer comes back." },
    { term: "Endpoint", match: /\bendpoints?\b/i, meaning: "One address of the API together with its method (GET to read, POST to create, and so on)." },
    { term: "HTTP status", match: /\b(?:HTTP )?status(?:es)? (?:code )?[1-5]\d\d\b|\b[1-5]xx\b|\b(?:4|5)\d\d\b(?= (?:answer|response|error))/i, meaning: "The three-digit code an answer starts with: 2xx means it worked, 4xx that the request was refused or wrong, 5xx that the server failed." },
    { term: "Contract", match: /\bcontract\b/i, meaning: "The API document's promise about what each answer contains; an answer that differs breaks the contract." },
    { term: "Schema", match: /\bschema\b/i, meaning: "The written shape an answer must have: its fields and their types." },
    { term: "WCAG", match: /\bWCAG\b/, meaning: "The Web Content Accessibility Guidelines, the common standard for making web pages usable by people with disabilities." },
    { term: "axe", match: /\baxe\b/i, meaning: "An open-source accessibility checker; each of its rules tests one WCAG requirement." },
    { term: "Screen reader", match: /\bscreen readers?\b/i, meaning: "Software that reads a page aloud for people who cannot see it; it relies on labels and structure in the page." },
    { term: "Colour contrast", match: /\bcolou?r[- ]contrast\b/i, meaning: "How much text stands out from its background; low contrast is hard to read, especially for people with low vision." },
    { term: "Viewport", match: /\bviewports?\b/i, meaning: "The visible area of the browser: the screen size a page was checked at." },
    { term: "Baseline", match: /\bbaselines?\b/i, meaning: "An earlier screenshot accepted as correct; later screenshots are compared with it." },
    { term: "Visual difference", match: /\bvisual[- ]diff(?:erence)?s?\b/i, meaning: "The parts of a screenshot that changed compared with its baseline." },
    { term: "CORS", match: /\bCORS\b/, meaning: "Cross-origin resource sharing: the browser rule that decides which other websites may read this site's answers." },
    { term: "CSP", match: /\bCSP\b|content[- ]security[- ]policy/i, meaning: "Content Security Policy: a header that tells the browser which scripts and resources a page may load, limiting injected code." },
    { term: "HSTS", match: /\bHSTS\b|strict-transport-security/i, meaning: "A header that tells browsers to use HTTPS only for this site." },
    { term: "Security header", match: /\bsecurity headers?\b/i, meaning: "Instructions the server sends with each page that switch on browser protections." },
    { term: "Access control", match: /\baccess control\b|\bIDOR\b/i, meaning: "The rules that decide which signed-in user may see or change which data." },
    { term: "XSS", match: /\bXSS\b|cross-site scripting/i, meaning: "Cross-site scripting: an attacker's script running in another user's browser through the site." },
    { term: "Injection", match: /\binjection\b/i, meaning: "Input that the application runs as a command or query instead of treating it as data." },
    { term: "LCP", match: /\bLCP\b|largest contentful paint/i, meaning: "Largest Contentful Paint: how long until the main content of the page is visible." },
    { term: "TTFB", match: /\bTTFB\b|time to first byte/i, meaning: "Time to first byte: how long the server takes to start answering." },
    { term: "Response time", match: /\bresponse times?\b|\bp(?:50|95|99)\b/i, meaning: "How long an answer takes; p95 is the time 95 out of 100 answers were faster than." },
    { term: "Load test", match: /\bload tests?\b/i, meaning: "Many requests sent at once to see how the application copes with traffic." },
    { term: "Budget", match: /\bbudgets?\b/i, meaning: "The time limit a page or call is expected to stay within; going over it is reported." },
    { term: "Console error", match: /\bconsole errors?\b|\bscript errors?\b/i, meaning: "An error the page's own code reported in the browser; the user does not see it, but it often breaks part of the page." },
    { term: "Broken link", match: /\bbroken links?\b/i, meaning: "A link whose target page answers with an error or does not exist." },
    { term: "Locator", match: /\blocators?\b/i, meaning: "How a test finds an element on the page (by its role, label or text)." },
    { term: "Timeout", match: /\btimeouts?\b|\btimed out\b/i, meaning: "The test waited the allowed time and the page did not do what it expected." },
    { term: "Flaky", match: /\bflak(?:y|iness)\b/i, meaning: "A result that changes between runs without any change to the application." },
    { term: "Boundary value", match: /\bboundar(?:y|ies)\b/i, meaning: "An input at the edge of what is allowed (the longest name, zero, the last valid date), where bugs often hide." },
    { term: "Traceability", match: /\btraceab(?:le|ility)\b|\btraced to\b/i, meaning: "Which requirement each test case comes from, so uncovered requirements show." },
    { term: "Regression", match: /\bregressions?\b/i, meaning: "Something that worked before and no longer does." },
    { term: "Verified finding", match: /\bverified\b/i, meaning: "A problem AI Studio ran again on its own and saw fail the same way, not only once." },
];

/** The glossary entries the given texts use, each once, in glossary order. */
export function glossaryFor(texts: Iterable<string>): Array<{ term: string; meaning: string }> {
    const all = [...texts].join("\n");
    return GLOSSARY.filter((g) => g.match.test(all)).map(({ term, meaning }) => ({ term, meaning }));
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/g;

/**
 * Raw engine and test-runner text in plain words, for report sentences: no colour codes, no call log, no "Error:" prefix, and the
 * common Playwright messages said as what they mean. A message with nothing to translate stays as it was (cut to `max`), so no fact
 * is lost; the full text stays on the test's page.
 */
export function plainWords(raw: string | null | undefined, max = 400): string {
    let t = String(raw ?? "")
        .replace(ANSI, "")
        .split(/\n\s*Call log:/)[0]!
        // The engine's note about its own repair attempt (one level of parentheses inside) is not about the application.
        .replace(/\s*\(automatic repair (?:skipped|failed)[^()]*(?:\([^()]*\)[^()]*)*\)/g, "")
        .trim();
    t = t
        .replace(/\b(?:Timeout|TimeoutError):?\s*(?:locator\.|page\.)?(\w+):\s*Timeout (\d+)ms exceeded\.?/gi, (_m, act: string, ms: string) => `the ${actWord(act)} did not finish within ${seconds(Number(ms))}.`)
        .replace(/\bTimeout (\d+)ms exceeded\.?/gi, (_m, ms: string) => `nothing happened within ${seconds(Number(ms))}.`)
        .replace(/\bexpect\(received\)\.(?:toBe|toEqual|toStrictEqual)\(expected\)\s*(?:\/\/\s*[\w. ]+)?/g, "the value differs from what was expected")
        .replace(/\bexpect\(received\)\.(\w+)\(expected\)/g, "the check failed")
        .replace(/\bnet::ERR_([A-Z_]+)/g, (_m, code: string) => `the browser could not connect (${code.toLowerCase().replace(/_/g, " ")})`)
        .replace(/^\s*Error:\s*/i, "")
        .replace(/\s*\bError:\s*/g, " ")
        .replace(SPACE, " ")
        .trim();
    return t.length > max ? `${t.slice(0, max - 1).replace(/\s+\S*$/, "")}…` : t;
}
const actWord = (a: string) => ({ click: "click", fill: "typing", goto: "page load", waitFor: "wait for the element", check: "tick", selectOption: "selection", press: "key press", hover: "hover" })[a] ?? a;
const seconds = (ms: number) => (ms >= 1000 ? counted(+(ms / 1000).toFixed(1), "second") : `${ms} ms`);

/** A sentence: one space between words, a capital first letter and an end mark. */
export function sentence(s: string): string {
    const t = s.replace(SPACE, " ").trim();
    if (!t) return t;
    const first = t.charAt(0).toUpperCase() + t.slice(1);
    return /[.!?…)]$/.test(first) ? first : `${first}.`;
}

export const counted = (n: number, word: string, plural = `${word}s`) => `${n} ${n === 1 ? word : plural}`;

/** Text made safe to put in the report pages' HTML. */
export const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
export const when = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;
export const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "a", "a and b", "a, b and c"; more than `max` items end in "and N more". */
export function listWords(items: readonly string[], max = 5): string {
    const shown = items.slice(0, max);
    const rest = items.length - shown.length;
    const parts = rest > 0 ? [...shown, `${rest} more`] : shown;
    return parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** A finding's next steps: its own recommendation, else the report's recommendations that list it in `findingIds` (compose.ts, analysis.ts). */
export function findingNext(r: Pick<AgentReport, "recommendations">, f: ReportFinding): Claim[] {
    return f.recommendation ? [f.recommendation] : r.recommendations.filter((c) => c.findingIds?.includes(f.id));
}

/** How sure the problem is and why, in words. */
export const howSure = (f: ReportFinding) => {
    // A basis that only restates the replay count ("3 of 3 attempts failed the same way") is the Repeated line: said once.
    const basis = f.reproduction?.of && f.confidenceBasis?.includes(`${f.reproduction.same} of ${f.reproduction.of}`) ? null : f.confidenceBasis;
    const state = f.verified ? (f.stateLabel ?? "Confirmed") : f.stateLabel;
    return [state, !f.verified && !f.ruleBased ? "Not confirmed by a repeat yet" : null, basis ?? (f.ruleBased ? "A fixed rule’s result, so it needs no repeat" : null)].filter((x): x is string => Boolean(x)).map(sentence).join(" ");
};

/** What the problem is and means: the agent's own sentence on its impact; an impact that is only likely stands behind what was seen. */
export const meaning = (f: ReportFinding): Claim[] => (f.impact && f.impact.kind !== "hypothesis" ? [f.impact] : [...f.claims, ...(f.impact ? [f.impact] : [])]);
