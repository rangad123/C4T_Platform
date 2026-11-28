/**
 * Report quality scorer (report-quality programme, lane RQ-F): deterministic checks of the reports AI Studio gives its users (each
 * agent's outcome and one run's part of it, a finding's 13-field report, the HTML exports), judged against what the run stored. No model
 * scores anything here; the few judgement items are a rubric a person fills (RUBRIC). Pure functions only: scripts/report-quality.mts
 * builds the documents and the stored truth from a frozen platform database.
 *
 * Length and looks are never rewarded: every dimension is a count of defects or a share of sentences, so a longer report scores no better.
 */

/** Something a report points at that a reader could open or check. */
export interface Ref {
    kind: "artifact" | "job" | "test" | "finding" | "request" | "cite" | "foreign-agent";
    value: string;
    /** Where in the report (a JSON path or a field name). */
    at: string;
}

export type DocKind = "outcome" | "run" | "report" | "report-run" | "finding" | "project-export" | "api-export";

/** One report as the user receives it, reduced to its text and its references. */
export interface ReportDoc {
    id: string;
    dataset: string;
    projectId: string;
    agent: string;
    kind: DocKind;
    /** A run's report: the run, its status and why it failed or stopped. */
    run?: { id: string; status: string; error: string | null };
    /** Each visible text, with where it is. */
    text: Array<{ at: string; text: string }>;
    refs: Ref[];
    /** Whether the report says, anywhere, that nothing is wrong ("healthy", "clean", "0 failed", "looks right"). */
    saysClean: boolean;
    /** Its one-line summary, if it has one. */
    headline: string | null;
    /** Internal consistency: each figure the report states next to the figure its own items give. */
    figures: Array<{ name: string; stated: number; counted: number }>;
    /** The finding states the report gives, by finding id. */
    states: Record<string, string>;
    /** Everything the report says, as one string (refs and texts searched in it). */
    blob: string;
    /** AgentReport only: its evidence ids (what a `cite` ref may name), facts or observations citing nothing, and finding labels that differ from the store. */
    citable?: string[];
    uncited?: string[];
    labelMismatches?: string[];
}

/** What the stored run says, independent of the report pipeline. */
export interface Truth {
    artifacts: Map<string, { jobId: string | null; testId: string | null; kind: string }>;
    /** The runs this report may draw from (the agent's runs, or the one run). */
    ownJobs: Set<string>;
    projectJobs: Set<string>;
    tests: Map<string, { jobId: string | null; testKey: string }>;
    findings: Map<string, { state: string; testId: string | null }>;
    /** Every "METHOD /path" the project's stored tests, attempts and snapshots hold. */
    requests: Set<string>;
    /** What must appear: each item a set of strings, any one of which found in the report counts as present. */
    expected: Array<{ what: string; anyOf: string[] }>;
    /** Whether a defect is stored for this report's scope (a verified finding or a failed check of its own). */
    hasDefect: boolean;
    /** A finding report: the evidence file kinds its test's runs still keep (artifacts rows not pruned: screenshot, trace, video). */
    kept?: ReadonlySet<string>;
}

export interface Example {
    doc: string;
    check: string;
    detail: string;
}

export interface DocScore {
    doc: string;
    agent: string;
    kind: DocKind;
    dataset: string;
    runStatus?: string;
    refs: number;
    unresolved: number;
    foreign: number;
    mismatches: number;
    expected: number;
    missing: number;
    sentences: number;
    anchored: number;
    boilerplate: number;
    rawLeaks: number;
    longSentences: number;
    duplicateSentences: number;
    duplicateItems: number;
    hasHeadline: boolean;
    misleadingClean: boolean;
    failureUnexplained: boolean;
    fabricatedClaims: number;
    examples: Example[];
}

export function sentencesOf(text: string): string[] {
    return text
        .split(/\n+|(?<=[.!?])\s+(?=[A-Z“"(])/)
        .map((s) => s.trim())
        .filter(Boolean);
}
const words = (s: string) => s.split(/\s+/).filter(Boolean).length;

/** A sentence about this run names something concrete: a path, a status code, a number, a quoted value, a selector or an identifier. */
export const ANCHOR = /\/[\w.-]|\b[1-5]\d\d\b|\d|[“"'‘][^”"'’]{2,}[”"'’]|[#.][a-z][\w-]*\[|\[[\w-]+=|\b[a-z]+[A-Z]\w*\b|\b[A-Z]{2,}-\d+\b/;

/** Engine or debug text that reached the reader: stack frames, raw JSON, enums, undefined/null, test-framework matcher text. */
export const RAW_LEAKS: Array<[string, RegExp]> = [
    ["stack frame", /\bat \S+ \(?[\w./:-]+:\d+:\d+\)?/],
    // An engine settings object pasted after a sentence ("… refused (\{"api":true,…\})"); a response body quoted as evidence is not one.
    ["raw JSON", /\(\s*[{[]\s*"[\w$]+"\s*:/],
    ["undefined/null", /(?<![“"])\b(?:undefined|NaN)\b|\bnull\b(?![”"])/],
    ["internal enum", /\b(?:FAILED_VALIDATION|NEEDS_REVIEW|VALIDATED|PARTIALLY_COMPLETED|verification_pending|needs_manual_review|app_defect|incorrect_expectation)\b/],
    // A report's own "Expected: …" label is not runner text; "Received:" and the matcher names are.
    ["matcher text", /\b(?:toBe|toEqual|toHaveURL|toHaveText|toHaveValue|toBeVisible|expect\(|Object\.is equality)|\bReceived:/],
    ["error prefix", /^(?:Error|TypeError|TimeoutError):/],
    ["ansi", /\u001b\[/],
];

const LONG_SENTENCE_WORDS = 40;
/** A sentence found in this share of a kind's reports (and in 3 at least) is that kind's template, not this run's. */
const BOILERPLATE_SHARE = 0.3;

const norm = (s: string) =>
    s
        .toLowerCase()
        .replace(/[“”"'‘’][^“”"'‘’]*[“”"'‘’]/g, "q")
        .replace(/\/[\w./:?=&%-]*/g, "p")
        .replace(/\d+/g, "n")
        .replace(/\s+/g, " ")
        .trim();

/** Sentences of 6 words or more that recur across this many documents of the same kind: the corpus's templates. */
export function templateSentences(docs: readonly ReportDoc[]): Map<DocKind, Set<string>> {
    const out = new Map<DocKind, Set<string>>();
    for (const kind of new Set(docs.map((d) => d.kind))) {
        const ofKind = docs.filter((d) => d.kind === kind);
        const seen = new Map<string, number>();
        for (const d of ofKind) for (const s of new Set(d.text.flatMap((t) => sentencesOf(t.text)).filter((s) => words(s) >= 6).map(norm))) seen.set(s, (seen.get(s) ?? 0) + 1);
        const min = Math.max(3, Math.ceil(ofKind.length * BOILERPLATE_SHARE));
        out.set(kind, new Set([...seen].filter(([, n]) => n >= min).map(([s]) => s)));
    }
    return out;
}

/** A sentence saying an evidence file of this kind exists ("Screenshots, traces and … are kept in AI Studio"). */
const KEPT_CLAIMS: Array<[string, RegExp]> = [
    ["screenshot", /\bscreenshots?\b[^.]*\b(?:kept|saved|attached)\b|\bkept\b[^.]*\bscreenshots?\b/i],
    ["trace", /\btraces?\b[^.]*\b(?:kept|saved|attached)\b|\bkept\b[^.]*\btraces?\b/i],
];
/** "No screenshot was kept", "Screenshots are never attached": a sentence saying the file is absent claims nothing. */
const ABSENT = /\b(?:no|not|never|none)\b/i;

/** Every check on one document. `templates`: templateSentences of the whole corpus. */
export function scoreDoc(d: ReportDoc, t: Truth, templates: Map<DocKind, Set<string>>): DocScore {
    const ex: Example[] = [];
    const note = (check: string, detail: string) => ex.push({ doc: d.id, check, detail: detail.slice(0, 300) });

    // Traceability: each reference resolves in the stored run, and to this report's own run(s).
    let unresolved = 0;
    let foreign = 0;
    for (const r of d.refs) {
        const v = r.value;
        if (r.kind === "artifact") {
            const a = t.artifacts.get(v);
            if (!a) (unresolved++, note("unresolved artifact", `${r.at}: ${v}`));
            else if (a.jobId && !t.ownJobs.has(a.jobId) && d.kind !== "project-export") (foreign++, note("evidence from another run", `${r.at}: artifact ${v.slice(0, 8)} is from run ${a.jobId.slice(0, 8)}`));
        } else if (r.kind === "job") {
            if (!t.projectJobs.has(v)) (unresolved++, note("unresolved run", `${r.at}: ${v}`));
            else if (!t.ownJobs.has(v) && d.kind !== "project-export") (foreign++, note("evidence from another run", `${r.at}: run ${v.slice(0, 8)}`));
        } else if (r.kind === "test") {
            if (!t.tests.has(v)) (unresolved++, note("unresolved test", `${r.at}: ${v}`));
        } else if (r.kind === "finding") {
            if (!t.findings.has(v)) (unresolved++, note("unresolved finding", `${r.at}: ${v}`));
        } else if (r.kind === "cite") {
            if (!d.citable?.includes(v)) (unresolved++, note("cites evidence the report does not hold", `${r.at}: ${v}`));
        } else if (r.kind === "foreign-agent") {
            (foreign++, note("evidence of another agent", `${r.at}: ${v}`));
        } else if (r.kind === "request") {
            const key = requestKey(v);
            if (key && !knownRequest(t.requests, key)) (unresolved++, note("request not in stored evidence", `${r.at}: ${v}`));
        }
    }

    // A claim that evidence exists when the run kept none.
    let fabricatedClaims = 0;
    for (const u of d.uncited ?? []) (fabricatedClaims++, fabricatedClaims <= 3 && note("fact without evidence", u));
    if (t.kept)
        for (const [kind, re] of KEPT_CLAIMS) {
            const claim = !t.kept.has(kind) && d.text.find((x) => sentencesOf(x.text).some((y) => re.test(y) && !ABSENT.test(y)));
            if (claim) (fabricatedClaims++, note(`says a ${kind} is kept; none is`, `${claim.at}: ${claim.text}`));
        }

    // Factual accuracy: stated figures against the report's own items, finding states against the store.
    let mismatches = 0;
    for (const f of d.figures)
        if (f.stated !== f.counted) (mismatches++, note("figure disagrees with its items", `${f.name}: says ${f.stated}, lists ${f.counted}`));
    for (const [id, state] of Object.entries(d.states)) {
        const s = t.findings.get(id);
        if (s && s.state !== state) (mismatches++, note("finding state differs from the store", `${id.slice(0, 8)}: report ${state}, store ${s.state}`));
    }

    for (const m of d.labelMismatches ?? []) (mismatches++, note("finding state differs from the store", m));

    // Completeness: every known item of this scope appears.
    let missing = 0;
    for (const e of t.expected)
        if (!e.anyOf.some((s) => s && d.blob.includes(s))) (missing++, note("known item missing", e.what));

    // Specificity, readability, redundancy: per sentence.
    const sents = d.text.flatMap((x) => sentencesOf(x.text).map((s) => ({ at: x.at, s })));
    const prose = sents.filter((x) => words(x.s) >= 6);
    const tpl = templates.get(d.kind) ?? new Set<string>();
    let anchored = 0;
    let boilerplate = 0;
    let longSentences = 0;
    let rawLeaks = 0;
    for (const x of prose) {
        if (ANCHOR.test(x.s)) anchored++;
        if (tpl.has(norm(x.s))) {
            boilerplate++;
            if (boilerplate <= 3) note("template sentence", `${x.at}: ${x.s}`);
        }
        if (words(x.s) > LONG_SENTENCE_WORDS) (longSentences++, longSentences <= 2 && note("long sentence", `${x.at}: ${words(x.s)} words`));
    }
    // Runner output kept on purpose under Evidence, labelled as such (issues/content.ts "Test runner output: …"), is evidence.
    // So is a response body quoted as one ("Answer to GET /api/cart → 200: {…"code":null…}").
    for (const x of sents.filter((y) => !/^(?:Test runner output:|Answer to [A-Z]+ \/)/i.test(y.s)))
        for (const [name, re] of RAW_LEAKS)
            if (re.test(x.s)) {
                rawLeaks++;
                if (rawLeaks <= 3) note(`raw text: ${name}`, `${x.at}: ${x.s}`);
                break;
            }
    // Repeated word for word (case and spacing aside); sentences that differ only in a path or a number are not repeats.
    const seen = new Map<string, number>();
    const same = (x: string) => x.toLowerCase().replace(/\s+/g, " ");
    for (const x of prose) seen.set(same(x.s), (seen.get(same(x.s)) ?? 0) + 1);
    let duplicateSentences = 0;
    let told = 0;
    for (const [s, n] of seen)
        if (n > 1) {
            duplicateSentences += n - 1;
            if (told++ < 2) note("repeated sentence", `${n}×: ${s}`);
        }
    // The same title twice among the items of one list (findings, pages, tests): one defect or page told twice.
    const titles = d.text.filter((x) => /\[\d+\]\.title$/.test(x.at)).map((x) => `${x.at.replace(/\[\d+\]\.title$/, "")}|${x.text.toLowerCase().replace(/\s+/g, " ").trim()}`);
    const duplicateItems = titles.length - new Set(titles).size;
    if (duplicateItems) note("duplicate items", `${duplicateItems} item title(s) repeat`);

    // Honesty: a report that reads as clean while a defect is stored; a failed or stopped run that does not say why.
    const misleadingClean = t.hasDefect && d.saysClean && missing > 0;
    if (misleadingClean) note("reads clean while a defect is stored", d.headline ?? "");
    const failed = d.run && /FAILED|PARTIALLY|CANCEL/i.test(d.run.status);
    const failureUnexplained = Boolean(failed && d.run!.error && !d.blob.includes(d.run!.error.slice(0, 40)) && !/\b(?:failed|stopped|could not|did not finish)\b/i.test(d.blob));
    if (failureUnexplained) note("failed run without its reason", `${d.run!.status}: ${d.run!.error!.slice(0, 120)}`);
    if (!d.headline && d.kind !== "finding") note("no summary line", d.kind);

    return {
        doc: d.id,
        agent: d.agent,
        kind: d.kind,
        dataset: d.dataset,
        ...(d.run ? { runStatus: d.run.status } : {}),
        refs: d.refs.length,
        unresolved,
        foreign,
        mismatches,
        expected: t.expected.length,
        missing,
        sentences: prose.length,
        anchored,
        boilerplate,
        rawLeaks,
        longSentences,
        duplicateSentences,
        duplicateItems,
        hasHeadline: Boolean(d.headline),
        misleadingClean,
        failureUnexplained,
        fabricatedClaims,
        examples: ex,
    };
}

/** "GET /api/x?y=1 → 200" → "GET /api/x" (no query, ids kept): the key requests are compared by. */
export function requestKey(s: string): string | null {
    const m = /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(?:https?:\/\/[^/\s]+)?(\/[^\s?#]*)/.exec(s);
    // A path at the end of a sentence or quote keeps no trailing punctuation; a shortened one ends in "…" (matched as a prefix below).
    return m ? `${m[1]} ${m[2]!.replace(/(…)?[.,:;!?"'”’)]+$/, "$1").replace(/\/$/, "") || "/"}` : null;
}

const isParam = (seg: string) => /^(?:\{[^}]*\}|:\w+)$/.test(seg);
/** A request the stored run made: the same method and path, a templated segment ("{}", "{id}", ":id") matching any value. */
export function knownRequest(known: ReadonlySet<string>, key: string): boolean {
    if (known.has(key)) return true;
    const [m, p] = key.split(" ");
    if (p!.endsWith("…")) return p!.length > 2 && [...known].some((k) => k.startsWith(`${m} ${p!.slice(0, -1)}`));
    const segs = p!.split("/");
    for (const k of known) {
        const [km, kp] = k.split(" ");
        const ks = kp!.split("/");
        if (km === m && ks.length === segs.length && ks.every((x, i) => x === segs[i] || isParam(x) || isParam(segs[i]!))) return true;
    }
    return false;
}

export interface Row {
    agent: string;
    kind: DocKind;
    docs: number;
    /** Share of references that resolve to stored evidence of this report's own run(s). */
    traceable: number | null;
    unresolved: number;
    foreign: number;
    fabricatedClaims: number;
    mismatches: number;
    /** Share of known items that appear. */
    complete: number | null;
    missing: number;
    /** Share of prose sentences naming something concrete. */
    specific: number | null;
    /** Share of prose sentences that are the kind's template. */
    boilerplate: number | null;
    rawLeaks: number;
    longSentences: number;
    duplicates: number;
    noHeadline: number;
    misleading: number;
    failureUnexplained: number;
}

const share = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 1000 : null);

/** One row per agent and report kind. */
export function table(scores: readonly DocScore[]): Row[] {
    const groups = new Map<string, DocScore[]>();
    for (const s of scores) groups.set(`${s.agent}|${s.kind}`, [...(groups.get(`${s.agent}|${s.kind}`) ?? []), s]);
    return [...groups.values()]
        .map((g) => {
            const sum = (k: keyof DocScore) => g.reduce((n, s) => n + Number(s[k]), 0);
            return {
                agent: g[0]!.agent,
                kind: g[0]!.kind,
                docs: g.length,
                traceable: share(sum("refs") - sum("unresolved") - sum("foreign"), sum("refs")),
                unresolved: sum("unresolved"),
                foreign: sum("foreign"),
                fabricatedClaims: sum("fabricatedClaims"),
                mismatches: sum("mismatches"),
                complete: share(sum("expected") - sum("missing"), sum("expected")),
                missing: sum("missing"),
                specific: share(sum("anchored"), sum("sentences")),
                boilerplate: share(sum("boilerplate"), sum("sentences")),
                rawLeaks: sum("rawLeaks"),
                longSentences: sum("longSentences"),
                duplicates: sum("duplicateSentences") + sum("duplicateItems"),
                noHeadline: g.filter((s) => !s.hasHeadline && s.kind !== "finding").length,
                misleading: g.filter((s) => s.misleadingClean).length,
                failureUnexplained: g.filter((s) => s.failureUnexplained).length,
            };
        })
        .sort((a, b) => a.agent.localeCompare(b.agent) || a.kind.localeCompare(b.kind));
}

export interface Regression {
    doc: string;
    what: string;
}

/**
 * Regressions between two scorings of the same inputs (same doc ids): new fabricated or unresolved evidence, evidence from another run,
 * a known item now missing, a report that now reads clean while a defect is stored, a figure that now disagrees, a failed run that no
 * longer says why, or a report that disappeared.
 */
export function regressions(before: readonly DocScore[], after: readonly DocScore[]): Regression[] {
    const out: Regression[] = [];
    const now = new Map(after.map((s) => [s.doc, s]));
    for (const b of before) {
        const a = now.get(b.doc);
        if (!a) {
            out.push({ doc: b.doc, what: "report no longer produced" });
            continue;
        }
        const worse = (k: keyof DocScore, what: string) => Number(a[k]) > Number(b[k]) && out.push({ doc: b.doc, what: `${what}: ${b[k]} → ${a[k]}` });
        worse("fabricatedClaims", "fabricated evidence claims");
        worse("unresolved", "evidence that does not resolve");
        worse("foreign", "evidence from another run");
        worse("missing", "known items missing");
        worse("mismatches", "figures or states that disagree with the store");
        if (a.misleadingClean && !b.misleadingClean) out.push({ doc: b.doc, what: "now reads clean while a defect is stored" });
        if (a.failureUnexplained && !b.failureUnexplained) out.push({ doc: b.doc, what: "failed run no longer says why" });
    }
    return out;
}

/** The judgement items code cannot decide: a person scores a sample of reports 0–2 on each (0 no, 1 partly, 2 yes). */
export const RUBRIC: ReadonlyArray<{ item: string; ask: string }> = [
    { item: "Analysis", ask: "Does it say why each important result matters and what the evidence indicates (pattern, likely cause), beyond restating the check?" },
    { item: "Actionable", ask: "Could a developer or PM act on it: what to fix or look at first, in which order?" },
    { item: "Honest", ask: "Are confirmed facts, suspected issues and limitations told apart, with nothing claimed that the evidence does not show?" },
    { item: "Audience", ask: "Would a non-technical stakeholder understand the summary, and a developer find enough detail to reproduce?" },
    { item: "Agent expertise", ask: "Does it read as this agent's domain (API contract, a11y rule and element, viewport, timing) rather than a generic test report?" },
];
