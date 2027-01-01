/**
 * Every report AI Studio produces, reduced to one ReportDoc (score.ts) so the old outputs and the new AgentReport are scored the same
 * way on the same inputs: an agent's outcome JSON (agent-outcomes/*), an HTML export (api-report, project-report, security report), the
 * 13-field finding report (issues/content.ts), and the shared AgentReport (reports/agent-report.ts, CONTRACT.md §3). Pure.
 */
import type { DocKind, Ref, ReportDoc } from "./score.js";

export interface DocMeta {
    id: string;
    dataset: string;
    projectId: string;
    agent: string;
    kind: DocKind;
    run?: ReportDoc["run"];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const notProse = (s: string) => UUID.test(s) || ISO.test(s) || /^[\w-]{1,24}$/.test(s) || /^[0-9a-f]{16,}$/i.test(s);
const ARTIFACT_KEYS = new Set(["shot", "diff", "screenshot", "artifactId", "baseline"]);

/** Problem counts zero and something passed: the outcome reads as "nothing wrong". */
const CLEAN_HEADLINE = /\b(?:no (?:problems?|issues?|findings?|defects?)(?: found)?|all (?:\d+ )?(?:passed|clean|healthy)|0 (?:failed|issues?|problems?))\b/i;
const PROBLEM_KEYS = ["issues", "problems", "failed", "critical", "high", "medium", "low"];
const OK_KEYS = ["clean", "healthy", "passed"];

interface Walked {
    text: ReportDoc["text"];
    refs: Ref[];
    states: Record<string, string>;
    /** `§page:<path>:<state>` for each item that has both: what a page-based outcome says about a page. */
    marks: string[];
}

function walk(v: unknown, at: string, key: string, parent: string, out: Walked): void {
    if (typeof v === "string") {
        if (ARTIFACT_KEYS.has(key) || parent === "shots") {
            if (v) out.refs.push({ kind: "artifact", value: v, at });
        } else if (key === "jobId") out.refs.push({ kind: "job", value: v, at });
        else if (key === "testId" || key === "testIds") out.refs.push({ kind: "test", value: v, at });
        else if (key === "findingId") out.refs.push({ kind: "finding", value: v, at });
        else if (parent === "requested" || key === "endpoint") out.refs.push({ kind: "request", value: v, at });
        else if (!notProse(v)) out.text.push({ at, text: v });
        return;
    }
    if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${at}[${i}]`, key, key, out));
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    // A finding: `finding: {id, state}` or an item of `findings`.
    if ((key === "finding" || parent === "findings") && typeof o.id === "string" && UUID.test(o.id)) {
        out.refs.push({ kind: "finding", value: o.id, at: `${at}.id` });
        if (typeof o.state === "string") out.states[o.id] = o.state;
    }
    if (typeof o.path === "string" && typeof o.state === "string") out.marks.push(`§page:${o.path}:${o.state}`);
    if (key === "request" && typeof o.method === "string" && typeof o.path === "string") out.refs.push({ kind: "request", value: `${o.method} ${o.path}`, at });
    for (const [k, x] of Object.entries(o)) walk(x, at ? `${at}.${k}` : k, k, key, out);
}

/** The stated counts next to the counts of the items the outcome lists. */
function figuresOf(o: Record<string, any>): ReportDoc["figures"] {
    const out: ReportDoc["figures"] = [];
    const byState = (list: Array<{ state?: string; result?: string }>, field: "state" | "result", value: string) => list.filter((x) => x[field] === value).length;
    if (o.counts && Array.isArray(o.pages)) {
        const map: Record<string, string> = { issues: "issues", clean: "clean", notChecked: "not-checked", dismissed: "dismissed", problems: "problems", healthy: "healthy" };
        for (const [k, state] of Object.entries(map)) if (typeof o.counts[k] === "number") out.push({ name: `counts.${k}`, stated: o.counts[k], counted: byState(o.pages, "state", state) });
    }
    if (o.summary && Array.isArray(o.tests)) {
        const s = o.summary;
        if (typeof s.tests === "number") out.push({ name: "summary.tests", stated: s.tests, counted: o.tests.length });
        for (const [k, r] of [["passed", "pass"], ["failed", "fail"], ["notRun", "not-run"]] as const) if (typeof s[k] === "number") out.push({ name: `summary.${k}`, stated: s[k], counted: byState(o.tests, "result", r) });
    }
    return out;
}

function cleanOf(o: Record<string, any>, headline: string | null): boolean {
    if (headline && CLEAN_HEADLINE.test(headline)) return true;
    for (const c of [o.counts, o.summary]) {
        if (!c || typeof c !== "object") continue;
        const bad = PROBLEM_KEYS.filter((k) => typeof c[k] === "number").reduce((n, k) => n + c[k], 0);
        const ok = OK_KEYS.filter((k) => typeof c[k] === "number").reduce((n, k) => n + c[k], 0);
        if (bad === 0 && ok > 0) return true;
    }
    return false;
}

/** An agent's outcome (or one run's part of it), as the Outcome tab shows it, with the card's headline. */
export function fromOutcome(json: unknown, headline: string | null, m: DocMeta): ReportDoc {
    const out: Walked = { text: [], refs: [], states: {}, marks: [] };
    walk(json, "", "", "", out);
    const o = (json ?? {}) as Record<string, any>;
    const h = headline ?? (typeof o.headline === "string" ? o.headline : null);
    return { ...m, text: out.text, refs: out.refs, states: out.states, headline: h, saysClean: cleanOf(o, h), figures: figuresOf(o), blob: `${h ?? ""}\n${out.marks.join("\n")}\n${JSON.stringify(json)}` };
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };
const unescape = (s: string) => s.replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (e, n: string) => ENTITIES[n] ?? (n[0] === "#" ? String.fromCodePoint(n[1] === "x" ? parseInt(n.slice(2), 16) : Number(n.slice(1))) : e));

/** An HTML export: its visible text by block, its title or first heading as the headline, and the requests it lists. */
export function fromHtml(html: string, m: DocMeta): ReportDoc {
    const body = html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, "").replace(/<head>[\s\S]*?<\/head>/i, "");
    const blocks = body
        .split(/<\/?(?:p|li|h[1-6]|td|th|div|section|tr|dd|dt|pre|caption)\b[^>]*>|<br\s*\/?>/i)
        .map((b) => unescape(b.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim())
        .filter(Boolean);
    const text = blocks.map((t, i) => ({ at: `block${i}`, text: t }));
    const refs: Ref[] = [];
    for (const t of text) for (const r of t.text.matchAll(/\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/[^\s,;)]*/g)) refs.push({ kind: "request", value: r[0], at: t.at });
    const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(body)?.[1];
    const lead = /<p class="lead"[^>]*>([\s\S]*?)<\/p>/i.exec(body)?.[1];
    const headline = lead ? unescape(lead.replace(/<[^>]+>/g, "")).trim() : h1 ? unescape(h1.replace(/<[^>]+>/g, "")).trim() : null;
    const all = text.map((t) => t.text).join("\n");
    return { ...m, text, refs, states: {}, headline, saysClean: headline ? CLEAN_HEADLINE.test(headline) : false, figures: [], blob: all };
}

/** The 13-field report of one finding (title, severity, … next step); `§field:<name>` marks each field that has text. */
export function fromFindingReport(r: Record<string, string[]>, findingId: string, state: string, m: DocMeta): ReportDoc {
    const text = Object.entries(r).flatMap(([k, lines]) => lines.map((t, i) => ({ at: `${k}${lines.length > 1 ? `[${i}]` : ""}`, text: t })));
    const refs: Ref[] = [{ kind: "finding", value: findingId, at: "id" }];
    for (const [i, l] of (r.evidence ?? []).entries()) if (/^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s/.test(l)) refs.push({ kind: "request", value: l, at: `evidence[${i}]` });
    const present = Object.entries(r)
        .filter(([, l]) => l.join(" ").trim())
        .map(([k]) => `§field:${k}`)
        .join(" ");
    return { ...m, text, refs, states: { [findingId]: state }, headline: r.title?.[0] ?? null, saysClean: false, figures: [], blob: `${present}\n${text.map((t) => t.text).join("\n")}` };
}

/** The fields of the shared model (CONTRACT.md §3) the scorer reads; reports/agent-report.ts AgentReport satisfies it. */
export interface AgentReportLike {
    agentId: string;
    title: string;
    summary: { headline: string; verdict: string; claims: ClaimLike[] };
    metrics: Record<string, number>;
    sections: Array<{ id: string; title: string; claims: ClaimLike[]; table?: { rows: Array<{ cells: Record<string, string | number | null>; evidence?: string[] }>; note?: string } }>;
    findings: Array<{ id: string; title: string; stateLabel: string | null; verified: boolean; claims: ClaimLike[]; impact: ClaimLike | null; recommendation: ClaimLike | null; evidence: string[]; testId?: string; findingId?: string; affected: string[] }>;
    recommendations: ClaimLike[];
    limitations: ClaimLike[];
    missingEvidence: Array<{ what: string; why: string }>;
    evidence: Array<{ id: string; kind: string; jobId: string | null; agentId: string | null; label: string; artifactId?: string; testId?: string; findingId?: string; excerpt?: string }>;
    scope: { runs: Array<{ jobId: string }>; objective: string };
}
interface ClaimLike {
    id: string;
    kind: string;
    text: string;
    evidence: string[];
    author?: string;
    basis?: string;
}

/**
 * The shared AgentReport. Its references are its evidence entries (artifact, run, test, finding, request excerpt) plus every claim's
 * citations, which must name an evidence entry of the same report; a fact or observation citing nothing counts as unsupported, and
 * an evidence entry of another agent as foreign. `state` holds the stored state of each finding (the report keeps only its label).
 */
export function fromAgentReport(r: AgentReportLike, m: DocMeta, storedStateLabel?: (findingId: string) => string | undefined): ReportDoc {
    const text: ReportDoc["text"] = [];
    const refs: Ref[] = [];
    const claims: Array<{ at: string; c: ClaimLike }> = [];
    const add = (at: string, c: ClaimLike | null) => {
        if (!c) return;
        claims.push({ at, c });
        text.push({ at, text: c.text });
    };
    text.push({ at: "title", text: r.title }, { at: "scope.objective", text: r.scope.objective });
    r.summary.claims.forEach((c, i) => add(`summary.claims[${i}]`, c));
    r.sections.forEach((s) => {
        s.claims.forEach((c, j) => add(`sections.${s.id}.claims[${j}]`, c));
        if (s.table?.note) text.push({ at: `sections.${s.id}.note`, text: s.table.note });
        s.table?.rows.forEach((row, j) => {
            Object.entries(row.cells).forEach(([k, v]) => typeof v === "string" && !notProse(v) && text.push({ at: `sections.${s.id}.rows[${j}].${k}`, text: v }));
            row.evidence?.forEach((id, n) => refs.push({ kind: "cite", value: id, at: `sections.${s.id}.rows[${j}].evidence[${n}]` }));
        });
    });
    r.findings.forEach((f, i) => {
        text.push({ at: `findings[${i}].title`, text: f.title });
        f.claims.forEach((c, j) => add(`findings[${i}].claims[${j}]`, c));
        add(`findings[${i}].impact`, f.impact);
        add(`findings[${i}].recommendation`, f.recommendation);
        if (f.findingId) refs.push({ kind: "finding", value: f.findingId, at: `findings[${i}].findingId` });
        if (f.testId) refs.push({ kind: "test", value: f.testId, at: `findings[${i}].testId` });
        f.evidence.forEach((id, j) => refs.push({ kind: "cite", value: id, at: `findings[${i}].evidence[${j}]` }));
    });
    r.recommendations.forEach((c, i) => add(`recommendations[${i}]`, c));
    r.limitations.forEach((c, i) => add(`limitations[${i}]`, c));
    r.missingEvidence.forEach((x, i) => text.push({ at: `missingEvidence[${i}]`, text: `${x.what}: ${x.why}` }));
    for (const e of r.evidence) {
        const at = `evidence.${e.id}`;
        if (e.artifactId) refs.push({ kind: "artifact", value: e.artifactId, at });
        if (e.jobId) refs.push({ kind: "job", value: e.jobId, at });
        if (e.testId) refs.push({ kind: "test", value: e.testId, at });
        if (e.findingId) refs.push({ kind: "finding", value: e.findingId, at });
        if (e.kind === "request" && e.excerpt) refs.push({ kind: "request", value: e.excerpt, at });
        if (e.agentId && e.agentId !== r.agentId) refs.push({ kind: "foreign-agent", value: e.agentId, at });
    }
    for (const { at, c } of claims) c.evidence.forEach((id, j) => refs.push({ kind: "cite", value: id, at: `${at}.evidence[${j}]` }));
    const labelMismatches: string[] = [];
    for (const f of r.findings) {
        const label = f.findingId && storedStateLabel?.(f.findingId);
        if (f.findingId && label && f.stateLabel !== label) labelMismatches.push(`${f.findingId.slice(0, 8)}: report ${f.stateLabel}, store ${label}`);
    }
    const metricFig = (k: string, counted: number) => (typeof r.metrics[k] === "number" ? [{ name: `metrics.${k}`, stated: r.metrics[k]!, counted }] : []);
    return {
        ...m,
        text,
        refs,
        states: {},
        labelMismatches,
        headline: r.summary.headline || null,
        saysClean: r.summary.verdict === "no-problems-found" || CLEAN_HEADLINE.test(r.summary.headline),
        figures: metricFig("findings", r.findings.length),
        citable: r.evidence.map((e) => e.id),
        uncited: claims.filter(({ c }) => (c.kind === "fact" || c.kind === "observation") && !c.evidence.length).map(({ at, c }) => `${at}: ${c.text}`),
        // A finding's affected page is a page with a problem (what a page-based outcome's `§page:` marks say).
        // What the report tells the reader: its findings, sections and summary (an evidence entry alone does not tell a defect).
        blob: `${r.findings.flatMap((f) => f.affected.flatMap((a) => [`§page:${a}:issues`, `§page:${a}:problems`])).join("\n")}\n${JSON.stringify({ summary: r.summary, sections: r.sections, findings: r.findings })}`,
    };
}
