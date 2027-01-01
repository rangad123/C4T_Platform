/**
 * One testing agent's report (reports/agent-report.ts AgentReport) as one self-contained HTML file, and through pdf.ts the same page as a
 * PDF. First what a manager reads: the result in one sentence, each problem once (what it means, what to do, how to see it again), what
 * was checked and what was not. Then the appendix: each problem's details and evidence, the agent's own sections, other evidence, terms.
 *
 * Safety: every text is HTML-escaped (it comes from the tested application, the AI or a person); no script, no external file, and no
 * screenshot is ever embedded: the report names the evidence (label and run) and says the file is kept in AI Studio.
 * Colours and type follow the Crowd4Test tokens (web/src/styles/tokens.css values, copied: the file must stand alone).
 */
import type { AgentReport, Claim, EvidenceRef, ReportFinding, ReportSection, ReportTable } from "./agent-report.js";
import { cap, esc, listWords, normalise, sentence, when } from "./writing.js";

/** An anchor id from a section id: letters, digits and dashes only. */
const anchor = (id: string) => `s-${id.replace(/[^a-zA-Z0-9-]+/g, "-")}`;
const SCREENSHOT_KINDS = new Set<EvidenceRef["kind"]>(["screenshot", "visual-diff", "baseline", "video", "trace"]);
/** More limits than this continue in the appendix. */
const LIMITS_SHOWN = 5;

/** The scope line: which runs the report covers. */
export function scopeText(r: AgentReport): string {
    const runs = r.scope.runs;
    if (r.scope.single && runs[0]) return `Run ${runs[0].number}, started ${when(runs[0].startedAt)}`;
    return runs.length ? `All runs (${runs.length})` : "No runs yet";
}

/** A finding's next steps: its own recommendation, else the report's recommendations that list it in `findingIds` (compose.ts, analysis.ts). */
export function findingNext(r: Pick<AgentReport, "recommendations">, f: ReportFinding): Claim[] {
    return f.recommendation ? [f.recommendation] : r.recommendations.filter((c) => c.findingIds?.includes(f.id));
}

/** How sure the problem is and why, in words (as the web's AgentReportView). */
const howSure = (f: ReportFinding) => {
    // A basis that only restates the replay count ("3 of 3 attempts failed the same way") is the Repeated line: said once.
    const basis = f.reproduction?.of && f.confidenceBasis?.includes(`${f.reproduction.same} of ${f.reproduction.of}`) ? null : f.confidenceBasis;
    const state = f.verified ? (f.stateLabel ?? "Confirmed") : f.stateLabel;
    return [state, !f.verified && !f.ruleBased ? "Not confirmed by a repeat yet" : null, basis ?? (f.ruleBased ? "A fixed rule's result, so it needs no repeat" : null)].filter((x): x is string => Boolean(x)).map(sentence).join(" ");
};

/** What the problem is and means: the agent's own sentence on its impact; an impact that is only likely stands behind what was seen. */
export const meaning = (f: ReportFinding): Claim[] => (f.impact && f.impact.kind !== "hypothesis" ? [f.impact] : [...f.claims, ...(f.impact ? [f.impact] : [])]);

export interface AgentReportHtmlOptions {
    /** Extra trusted HTML (already escaped by its renderer) placed after the agent's sections, e.g. the API agent's full test table. */
    appendix?: { title: string; html: string };
}

export function renderAgentReportHtml(r: AgentReport, opts: AgentReportHtmlOptions = {}): string {
    const runNo = new Map(r.scope.runs.map((x) => [x.jobId, x.number]));
    // Evidence is numbered in the order it is listed.
    const evNo = new Map(r.evidence.map((e, i) => [e.id, i + 1]));
    /** The evidence of a whole part as ranges ("E1–E12, E15"), once at its end: never after each sentence. */
    const evidenceLine = (ids: string[]) => {
        const ns = [...new Set(ids.flatMap((id) => evNo.get(id) ?? []))].sort((a, b) => a - b);
        const ranges: Array<[number, number]> = [];
        for (const n of ns) if (ranges.at(-1)?.[1] === n - 1) ranges.at(-1)![1] = n; else ranges.push([n, n]);
        const link = (n: number) => `<a href="#e-${n}">E${n}</a>`;
        return ns.length ? `<p class="mute">Evidence: ${ranges.map(([a, b]) => (a === b ? link(a) : `${link(a)}–${link(b)}`)).join(", ")}</p>` : "";
    };
    /** A likely explanation is never stated as a fact, and an AI's sentence says so; everything else is plain text. */
    const say = (c: Claim) => `${c.kind === "hypothesis" && !/\blikely\b/i.test(c.text) ? "Likely: " : ""}${esc(c.text)}${c.author === "ai" ? ' <span class="mute">(written by AI)</span>' : ""}${c.basis ? ` <span class="mute">${esc(c.basis)}</span>` : ""}`;
    const list = (cs: Claim[]) => (cs.length > 1 ? `<ul>${cs.map((c) => `<li>${say(c)}</li>`).join("")}</ul>` : cs.map((c) => `<p>${say(c)}</p>`).join(""));
    const evidenceOf = (cs: Claim[]) => cs.flatMap((c) => c.evidence);

    const table = (t: ReportTable) =>
        `<div class="tw"><table><thead><tr>${t.columns.map((c) => `<th${c.align === "right" ? ' class="num"' : ""}>${esc(c.label)}</th>`).join("")}</tr></thead><tbody>${t.rows
            .map((row) => `<tr${row.tone ? ` class="tone-${row.tone}"` : ""}>${t.columns.map((c) => `<td${c.align === "right" ? ' class="num"' : ""}>${esc(row.cells[c.key] ?? "—")}</td>`).join("")}</tr>`)
            .join("")}</tbody></table></div>${t.note ? `<p class="mute">${esc(t.note)}</p>` : ""}`;
    const part = (id: string, title: string, body: string) => `<section id="${id}"><h2>${esc(title)}</h2>${body}</section>`;
    const section = (s: ReportSection) => part(anchor(s.id), s.title, `${list(s.claims)}${s.table ? table(s.table) : ""}${evidenceLine([...evidenceOf(s.claims), ...(s.table?.rows ?? []).flatMap((x) => x.evidence ?? [])])}`);

    // A step several problems share is written at the first of them; the others point to it.
    const stepAt = new Map<string, number>();
    const problem = (f: ReportFinding) => {
        const n = r.findings.indexOf(f) + 1;
        const steps = findingNext(r, f).map((c) => {
            const at = stepAt.get(normalise(c.text));
            if (at !== undefined) return `The same as for <a href="#f-${at}">problem ${at}</a>.`;
            stepAt.set(normalise(c.text), n);
            return `${esc(c.text)}${c.author === "ai" ? ' <span class="mute">(written by AI)</span>' : ""}`;
        });
        const where = f.affected.filter((a) => !f.title.includes(a));
        return `<article class="finding" id="f-${n}"><header>${n}. <strong>${esc(f.title)}</strong>${f.severity ? ` <span class="sev sev-${f.severity}">${esc(cap(f.severityLabel ?? f.severity))}</span>` : ""}</header>
${where.length ? `<p class="mute">${esc(listWords(where, 3))}</p>` : ""}${list(meaning(f).map((c) => ({ ...c, basis: undefined })))}${steps.length ? `<p class="next"><strong>What to do:</strong> ${steps.join(" ")}</p>` : ""}${f.steps.length ? `<p class="h4">How to see it again</p><ol>${f.steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol>` : ""}<p class="mute"><a href="#d-${n}">${f.evidence.length ? `Evidence (${f.evidence.length}) and details` : "Details"}</a></p></article>`;
    };

    const listed = new Set<string>();
    const evidenceItems = (ids: string[]) => {
        const fresh = ids.filter((id) => evNo.has(id) && !listed.has(id));
        const before = ids.filter((id) => listed.has(id));
        fresh.forEach((id) => listed.add(id));
        return `${fresh.length ? `<ol class="evidence">${fresh.map((id) => evidenceLi(r.evidence[evNo.get(id)! - 1]!)).join("")}</ol>` : ""}${evidenceLine(before).replace("Evidence:", fresh.length ? "Also:" : "Evidence:")}`;
    };
    const evidenceLi = (e: EvidenceRef) => {
        const run = e.kind === "run" ? "" : e.jobId && runNo.has(e.jobId) ? `Run ${runNo.get(e.jobId)}` : e.jobId ? "" : "Project";
        const kept = e.artifactId && SCREENSHOT_KINDS.has(e.kind) ? `<br><span class="mute">The file is kept in AI Studio; people with access to the project open it there.</span>` : "";
        return `<li id="e-${evNo.get(e.id)}"><span class="mono">E${evNo.get(e.id)}</span> ${esc(e.label)}${run ? ` <span class="mute">${esc(run)}</span>` : ""}${e.excerpt ? `<pre>${esc(e.excerpt)}</pre>` : ""}${kept}</li>`;
    };
    const details = (f: ReportFinding, n: number) => {
        const dl: Array<[string, string]> = [["How sure", howSure(f)]];
        if (f.affected.length > 3) dl.push(["Where", f.affected.join(", ")]);
        if (f.reproduction?.of) dl.push(["Repeated", `Failed the same way ${f.reproduction.same} of ${f.reproduction.of} times`]);
        if (f.confidence) dl.push(["Confidence", cap(f.confidence)]);
        if (f.impact?.kind === "hypothesis" && f.impact.basis) dl.push(["Why likely", sentence(f.impact.basis)]);
        if (f.severityBasis) dl.push(["Why this severity", sentence(f.severityBasis)]);
        return `<article id="d-${n}"><h3><a href="#f-${n}">Problem ${n}</a>: ${esc(f.title)}</h3><dl>${dl.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join("")}</dl>${list(f.claims.filter((c) => !meaning(f).includes(c)))}${evidenceItems(f.evidence)}</article>`;
    };

    const problems = r.findings.filter((f) => !f.toConsider);
    const consider = r.findings.filter((f) => f.toConsider);
    const scope = r.sections.find((s) => s.kind === "scope");
    // With no problem of its own (Test Case Generation), a list of what needs a look is the result: shown first, not in the appendix.
    const lists = r.findings.length ? [] : r.sections.filter((s) => s.kind === "findings" && s.table);
    const rest = r.sections.filter((s) => s !== scope && !lists.includes(s) && (s.claims.length || s.table));
    const loose = r.recommendations.filter((c) => !c.findingIds?.some((id) => r.findings.some((f) => f.id === id)));
    const limits = r.limitations.slice(0, LIMITS_SHOWN);
    const more = r.limitations.slice(LIMITS_SHOWN);

    const appendix: Array<[id: string, title: string, html: string]> = [];
    const add = (id: string, title: string, body: string) => body && appendix.push([id, title, part(id, title, body)]);
    add("details", "Details and evidence of each problem", r.findings.map((f, i) => details(f, i + 1)).join(""));
    for (const s of rest) appendix.push([anchor(s.id), s.title, section(s)]);
    if (opts.appendix) add("appendix", opts.appendix.title, opts.appendix.html);
    add("limits-more", "What was not checked, continued", more.length ? `${list(more)}${evidenceLine(evidenceOf(more))}` : "");
    add("missing", "Left out because its evidence is missing", r.missingEvidence.length ? `<ul>${r.missingEvidence.map((m) => `<li>${esc(m.what)} <span class="mute">${esc(m.why)}</span></li>`).join("")}</ul>` : "");
    const others = evidenceItems(r.evidence.filter((e) => !listed.has(e.id)).map((e) => e.id));
    add("evidence", r.findings.length ? "Other evidence" : "Evidence", others);
    add("glossary", "Terms used", r.glossary.length ? `<dl>${r.glossary.map((g) => `<dt>${esc(g.term)}</dt><dd>${esc(g.meaning)}</dd>`).join("")}</dl>` : "");
    add("about", "About this report", `${r.scope.objective && scope ? `<p>${esc(r.scope.objective)}</p>` : ""}<p>Every sentence was written from the stored results${r.summary.author === "ai" ? "; the summary was written by AI and checked against its evidence" : ", without AI unless it says so"}. Screenshots and other files are never put into this file; they stay in AI Studio.</p>`);

    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(r.title)}</title>
<style>
:root{--fg:#17130f;--fg2:#4a423b;--mute:#625950;--line:#e4dfd9;--sunken:#f1ede8;--bg:#faf8f5;--brand:#086055;--brand-bg:#eaf6f3;--ok:#1f6b3a;--ok-bg:#e3f0e6;--bad:#a8321f;--bad-bg:#f9e3dd;--warn:#8a5200;--warn-bg:#f8ebd0}
*{box-sizing:border-box}body{font:15px/1.6 "Instrument Sans",system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--fg);background:var(--bg);margin:0 auto;padding:32px 28px;max-width:960px}
h1{font-size:26px;line-height:1.25;font-weight:600;margin:0 0 6px}h2{font-size:18px;font-weight:600;margin:32px 0 10px;padding-bottom:6px;border-bottom:1px solid var(--line)}h3{font-size:15px;font-weight:600;margin:22px 0 4px}.h4{font-weight:600;margin:10px 0 4px}
p{margin:6px 0;overflow-wrap:anywhere}li{overflow-wrap:anywhere}ul,ol{margin:6px 0;padding-left:22px}a{color:var(--brand)}.mute{color:var(--mute);font-size:13px}.mono,pre{font-family:"JetBrains Mono",ui-monospace,Menlo,Consolas,monospace}
.summary{border-left:4px solid var(--line);padding:4px 0 4px 16px;margin:18px 0}.v-problems-found{border-color:var(--bad)}.v-no-problems-found{border-color:var(--ok)}.v-incomplete{border-color:var(--warn)}
.lead{font-size:20px;line-height:1.4;font-weight:600;margin:0}
.finding{border:1px solid var(--line);border-radius:10px;padding:14px 18px;margin:12px 0;break-inside:avoid}.finding header{font-size:16px}
.sev{display:inline-block;font:600 11px/1.8 "JetBrains Mono",ui-monospace,monospace;letter-spacing:.06em;text-transform:uppercase;border-radius:999px;padding:0 8px;background:var(--sunken);color:var(--fg2)}.sev-critical,.sev-high{background:var(--bad-bg);color:var(--bad)}.sev-medium{background:var(--warn-bg);color:var(--warn)}
.next{background:var(--brand-bg);border-radius:6px;padding:8px 12px}
.appendix{margin-top:48px;padding-top:8px;border-top:2px solid var(--fg2)}.appendix>.top{font-size:20px;font-weight:600;margin:12px 0}.toc{columns:2 220px}.toc li{break-inside:avoid}
dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 16px;margin:8px 0}dt{color:var(--mute)}dd{margin:0;overflow-wrap:anywhere}
.tw{overflow-x:auto}.tw>table{min-width:520px}table{border-collapse:collapse;width:100%;font-size:14px}th,td{text-align:left;padding:7px 10px;border-bottom:1px solid var(--line);vertical-align:top;overflow-wrap:break-word}th{font-weight:600;color:var(--fg2);background:var(--sunken)}.num{text-align:right;font-variant-numeric:tabular-nums}tr{break-inside:avoid}
.tone-bad td:first-child{box-shadow:inset 3px 0 var(--bad)}.tone-warn td:first-child{box-shadow:inset 3px 0 var(--warn)}.tone-ok td:first-child{box-shadow:inset 3px 0 var(--ok)}.tone-mute td{color:var(--mute)}
pre{margin:4px 0 0;padding:8px 10px;background:var(--sunken);border-radius:6px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12.5px}
ol.evidence{list-style:none;padding:0}ol.evidence li{padding:8px 0;border-bottom:1px solid var(--line)}
.res-fail{color:var(--bad);font-weight:600}.res-pass{color:var(--ok);font-weight:600}.pre{white-space:pre-wrap}
@media(max-width:600px){body{padding:16px}dl{grid-template-columns:1fr}.toc{columns:1}}
@media print{body{padding:0;max-width:none;background:none}h2,h3{break-after:avoid}.appendix{break-before:page;margin-top:0;border-top:0}a{color:inherit;text-decoration:none}}
</style></head><body>
<h1>${esc(r.title)}</h1>
<p class="mute">${[r.scope.application ? esc(r.scope.application) : "", esc(scopeText(r)), `Generated ${esc(when(r.generatedAt))}`].filter(Boolean).join(" · ")}</p>
<section id="summary" class="summary v-${r.summary.verdict}"><p class="lead">${esc(r.summary.headline)}</p>${list(r.summary.claims)}</section>
${problems.length ? part("findings", `Problems (${problems.length})`, problems.map(problem).join("\n")) : ""}
${consider.length ? part("consider", `To consider (${consider.length})`, consider.map(problem).join("\n")) : ""}
${lists.map(section).join("\n")}
${loose.length ? part("next", "What to do next", list(loose)) : ""}
${scope?.claims.length ? part(anchor(scope.id), scope.title, `${list(scope.claims)}${evidenceLine(evidenceOf(scope.claims))}`) : ""}
${limits.length ? part("limits", "What was not checked, and why", `${list(limits)}${more.length ? `<p class="mute"><a href="#limits-more">${more.length} more in the appendix</a></p>` : ""}${evidenceLine(evidenceOf(limits))}`) : ""}
<div class="appendix"><p class="top">Appendix</p>${appendix.length > 3 ? `<nav aria-label="Contents"><ol class="toc">${appendix.map(([id, t]) => `<li><a href="#${id}">${esc(t)}</a></li>`).join("")}</ol></nav>` : ""}
${appendix.map(([, , html]) => html).join("\n")}</div>
</body></html>
`;
}

/** The file name, without extension: "<agent>-report-<project>[-run-<n>]-<date>" (the API agent's name is what it was before). */
export function agentReportFileName(r: Pick<AgentReport, "agentId" | "scope">, at: Date): string {
    const slug = r.scope.projectName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "project";
    const run = r.scope.single && r.scope.runs[0] ? `-run-${r.scope.runs[0].number}` : "";
    return `${r.agentId}-report-${slug}${run}-${at.toISOString().slice(0, 10)}`;
}
