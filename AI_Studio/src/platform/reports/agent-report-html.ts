/**
 * One testing agent's report (reports/agent-report.ts AgentReport) as one self-contained HTML file, and through pdf.ts the same page as a
 * PDF. The order a reader needs: title and scope, the summary with the verdict and key numbers, the key findings, what to do next, then the
 * agent's own sections, the limitations and missing evidence, the evidence list and the glossary, with a contents list for long reports.
 *
 * Safety: every text is HTML-escaped (it comes from the tested application, the AI or a person); no script, no external file, and no
 * screenshot is ever embedded: the report names the evidence (label and run) and says the file is kept in AI Studio.
 * Colours and type follow the Crowd4Test tokens (web/src/styles/tokens.css values, copied: the file must stand alone).
 */
import type { AgentReport, Claim, EvidenceRef, ReportFinding, ReportSection, ReportTable } from "./agent-report.js";

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const when = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** An anchor id from a section id: letters, digits and dashes only. */
const anchor = (id: string) => `s-${id.replace(/[^a-zA-Z0-9-]+/g, "-")}`;

export const VERDICT_WORD: Record<AgentReport["summary"]["verdict"], string> = {
    "problems-found": "Problems found",
    "no-problems-found": "No problems found",
    incomplete: "Incomplete",
    "not-run": "Not run",
};
export const CLAIM_WORD: Record<Claim["kind"], string> = { fact: "Fact", observation: "Observed", hypothesis: "Likely", recommendation: "Next step" };
const SCREENSHOT_KINDS = new Set<EvidenceRef["kind"]>(["screenshot", "visual-diff", "baseline", "video", "trace"]);
/** "tests" → "Tests", "notRun" → "Not run", "pages_checked" → "Pages checked". */
export const metricLabel = (k: string) => cap(k.replace(/[_-]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase());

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

export interface AgentReportHtmlOptions {
    /** Extra trusted HTML (already escaped by its renderer) placed as the last section, e.g. the API agent's full test table. */
    appendix?: { title: string; html: string };
}

export function renderAgentReportHtml(r: AgentReport, opts: AgentReportHtmlOptions = {}): string {
    const ev = new Map(r.evidence.map((e) => [e.id, e]));
    const runNo = new Map(r.scope.runs.map((x) => [x.jobId, x.number]));
    // Evidence is numbered in the order it is listed; a claim cites [E3].
    const evNo = new Map(r.evidence.map((e, i) => [e.id, i + 1]));
    const cites = (ids: string[]) => {
        const known = ids.filter((id) => evNo.has(id));
        return known.length ? ` <span class="cite">${known.map((id) => `<a href="#e-${evNo.get(id)}">E${evNo.get(id)}</a>`).join(" ")}</span>` : "";
    };
    const claimLi = (c: Claim) =>
        `<li><span class="kind kind-${c.kind}">${CLAIM_WORD[c.kind]}</span> ${esc(c.text)}${c.author === "ai" ? ' <span class="by">AI</span>' : ""}${cites(c.evidence)}${c.basis ? `<br><span class="mute">${esc(c.basis)}</span>` : ""}</li>`;
    const claims = (cs: Claim[]) => (cs.length ? `<ul class="claims">${cs.map(claimLi).join("")}</ul>` : "");
    const findingsById = new Map(r.findings.map((f) => [f.id, f]));

    const table = (t: ReportTable) =>
        `<div class="tw"><table><thead><tr>${t.columns.map((c) => `<th${c.align === "right" ? ' class="num"' : ""}>${esc(c.label)}</th>`).join("")}</tr></thead><tbody>${t.rows
            .map(
                (row) =>
                    `<tr${row.tone ? ` class="tone-${row.tone}"` : ""}>${t.columns.map((c, i) => `<td${c.align === "right" ? ' class="num"' : ""}>${esc(row.cells[c.key] ?? "—")}${i === t.columns.length - 1 && row.evidence ? cites(row.evidence) : ""}</td>`).join("")}</tr>`,
            )
            .join("")}</tbody></table></div>${t.note ? `<p class="mute">${esc(t.note)}</p>` : ""}`;

    const nextFor = (f: ReportFinding) => findingNext(r, f);
    // A next step listed under What to do next is said there once; each finding it covers links to it by number.
    const nextNo = new Map(r.recommendations.map((c, i) => [c, i + 1]));
    const finding = (f: ReportFinding, n: number) => {
        // A rule-based fact needs no replay: never "Not verified" (as the web's AgentReportView).
        const meta = [f.stateLabel, f.verified ? "Verified" : f.ruleBased ? "Rule-based fact, needs no replay" : "Not verified", f.confidence ? `${cap(f.confidence)} confidence` : null].filter(Boolean).join(" · ");
        const dl: string[] = [];
        if (f.affected.length) dl.push(`<dt>Affected</dt><dd>${f.affected.map((a) => `<span class="mono">${esc(a)}</span>`).join(", ")}</dd>`);
        if (f.impact) dl.push(`<dt>Impact</dt><dd>${esc(f.impact.text)}${cites(f.impact.evidence)}</dd>`);
        if (f.severityBasis) dl.push(`<dt>Severity basis</dt><dd>${esc(f.severityBasis)}</dd>`);
        // A confidence basis that only restates the replay count ("Confirmed: 3 of 3 attempts failed the same way") is the Repeated line
        // below plus the state above: said once.
        const restates = f.reproduction?.of && f.confidenceBasis?.includes(`${f.reproduction.same} of ${f.reproduction.of}`);
        if (f.confidenceBasis && !restates) dl.push(`<dt>Confidence basis</dt><dd>${esc(f.confidenceBasis)}</dd>`);
        if (f.reproduction?.of) dl.push(`<dt>Repeated</dt><dd>Failed the same way ${f.reproduction.same} of ${f.reproduction.of} times</dd>`);
        return `<article class="finding" id="f-${n}"><header><span class="sev sev-${f.severity ?? "none"}">${esc(f.severity ? cap(f.severityLabel ?? f.severity) : "No severity")}</span> <strong>${esc(f.title)}</strong></header>
<p class="mute">${esc(meta)}</p>${dl.length ? `<dl>${dl.join("")}</dl>` : ""}${claims(f.claims)}${f.steps.length ? `<p class="h4">Steps to reproduce</p><ol>${f.steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol>` : ""}${nextFor(f).map((c) => (nextNo.has(c) ? `<dl class="next"><dt>What to do</dt><dd><a href="#n-${nextNo.get(c)}">Next step ${nextNo.get(c)}</a></dd></dl>` : `<p class="next"><strong>What to do:</strong> ${esc(c.text)}${cites(c.evidence)}</p>`)).join("")}${f.evidence.length ? `<p class="mute">Evidence:${cites(f.evidence)}</p>` : ""}</article>`;
    };
    const findingNo = new Map(r.findings.map((f, i) => [f.id, i + 1]));

    const section = (s: ReportSection) => {
        const refs = (s.findings ?? []).filter((id) => findingsById.has(id));
        const objective = s.id === "scope" && r.scope.objective ? `<p><strong>Objective:</strong> ${esc(r.scope.objective)}</p>` : "";
        return `<section id="${anchor(s.id)}"><h2>${esc(s.title)}</h2>${objective}${claims(s.claims)}${s.table ? table(s.table) : ""}${refs.length ? `<ul class="refs">${refs.map((id) => `<li><a href="#f-${findingNo.get(id)}">${esc(findingsById.get(id)!.title)}</a></li>`).join("")}</ul>` : ""}</section>`;
    };

    // A findings section that only lists findings repeats Key findings above: left out. Every other section is shown in the composer's order.
    const shown = r.sections.filter((s) => !(s.kind === "findings" && !s.claims.length && !s.table));
    // The contents list: the fixed parts that have something to say, with the agent's own sections in their order.
    const toc: Array<[string, string]> = [["summary", "Summary"]];
    if (r.findings.length) toc.push(["findings", `Key findings (${r.findings.length})`]);
    if (r.recommendations.length) toc.push(["next", "What to do next"]);
    for (const s of shown) toc.push([anchor(s.id), s.title]);
    if (r.limitations.length || r.missingEvidence.length) toc.push(["limits", "Limitations"]);
    if (opts.appendix) toc.push(["appendix", opts.appendix.title]);
    if (r.evidence.length) toc.push(["evidence", `Evidence (${r.evidence.length})`]);
    if (r.glossary.length) toc.push(["glossary", "Terms used"]);

    const metrics = Object.entries(r.metrics);
    const evidenceLi = (e: EvidenceRef, i: number) => {
        const run = e.jobId && runNo.has(e.jobId) ? `Run ${runNo.get(e.jobId)}` : e.jobId ? "" : "Project";
        const kept = e.artifactId && SCREENSHOT_KINDS.has(e.kind) ? `<br><span class="mute">The file is kept in AI Studio; people with access to the project open it there.</span>` : "";
        return `<li id="e-${i + 1}"><span class="mono">E${i + 1}</span> ${esc(e.label)} <span class="mute">${esc(e.kind)}${run ? ` · ${esc(run)}` : ""}</span>${e.excerpt ? `<pre>${esc(e.excerpt)}</pre>` : ""}${kept}</li>`;
    };

    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(r.title)}</title>
<style>
:root{--fg:#17130f;--fg2:#4a423b;--mute:#625950;--line:#e4dfd9;--sunken:#f1ede8;--bg:#faf8f5;--brand:#086055;--brand-bg:#eaf6f3;--ok:#1f6b3a;--ok-bg:#e3f0e6;--bad:#a8321f;--bad-bg:#f9e3dd;--warn:#8a5200;--warn-bg:#f8ebd0;--info:#1f5f7a;--info-bg:#e0edf2}
*{box-sizing:border-box}body{font:15px/1.6 "Instrument Sans",system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--fg);background:var(--bg);margin:0 auto;padding:32px 28px;max-width:960px}
h1{font-size:26px;line-height:1.25;font-weight:600;margin:0 0 6px}h2{font-size:18px;font-weight:600;margin:36px 0 12px;padding-bottom:6px;border-bottom:1px solid var(--line)}.h4{font-weight:600;margin:10px 0 4px}
a{color:var(--brand)}.mute{color:var(--mute);font-size:13px}.mono,pre,.kind,.by,.cite,.verdict{font-family:"JetBrains Mono",ui-monospace,Menlo,Consolas,monospace}
.eyebrow{font:600 12px/1 "JetBrains Mono",ui-monospace,monospace;letter-spacing:.1em;text-transform:uppercase;color:var(--brand);margin:0 0 10px}
.lead{font-size:18px;line-height:1.45;font-weight:600;margin:6px 0 12px}
.verdict{display:inline-block;font-size:12px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;border-radius:999px;padding:3px 10px;background:var(--sunken);color:var(--fg2)}
.v-problems-found{background:var(--bad-bg);color:var(--bad)}.v-no-problems-found{background:var(--ok-bg);color:var(--ok)}.v-incomplete{background:var(--warn-bg);color:var(--warn)}
.panel{border:1px solid var(--line);border-radius:14px;padding:18px 22px;margin:16px 0}
.stats{display:flex;flex-wrap:wrap;border:1px solid var(--line);border-radius:10px;overflow:hidden;margin:14px 0}.stat{flex:1 1 130px;padding:10px 14px;outline:1px solid var(--line)}.stat b{display:block;font-size:22px;font-weight:600;font-variant-numeric:tabular-nums}
.toc{columns:2 220px;margin:0;padding-left:20px}.toc li{break-inside:avoid}
ul.claims{list-style:none;padding:0;margin:8px 0}ul.claims li{margin:6px 0;padding-left:0}
.kind{display:inline-block;font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;border-radius:999px;padding:1px 8px;background:var(--sunken);color:var(--fg2);margin-right:4px}.kind-hypothesis{background:var(--info-bg);color:var(--info)}.kind-recommendation{background:var(--brand-bg);color:var(--brand)}
.by{font-size:11px;color:var(--info)}.cite{font-size:11.5px;white-space:nowrap}.cite a{text-decoration:none}
.finding{border:1px solid var(--line);border-radius:10px;padding:14px 18px;margin:12px 0;break-inside:avoid}.finding header{font-size:16px}.finding p{margin:6px 0}.finding ol{margin:4px 0;padding-left:22px}
.sev{display:inline-block;font:600 11px/1.8 "JetBrains Mono",ui-monospace,monospace;letter-spacing:.06em;text-transform:uppercase;border-radius:999px;padding:0 8px;background:var(--sunken);color:var(--fg2)}.sev-critical,.sev-high{background:var(--bad-bg);color:var(--bad)}.sev-medium{background:var(--warn-bg);color:var(--warn)}
.next{background:var(--brand-bg);border-radius:6px;padding:8px 12px}
dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 16px;margin:8px 0}dt{color:var(--mute)}dd{margin:0;overflow-wrap:anywhere}
.tw{overflow-x:auto}.tw>table{min-width:520px}table{border-collapse:collapse;width:100%;font-size:14px}th,td{text-align:left;padding:7px 10px;border-bottom:1px solid var(--line);vertical-align:top;overflow-wrap:break-word}th{font-weight:600;color:var(--fg2);background:var(--sunken)}.num{text-align:right;font-variant-numeric:tabular-nums}tr{break-inside:avoid}
.tone-bad td:first-child{box-shadow:inset 3px 0 var(--bad)}.tone-warn td:first-child{box-shadow:inset 3px 0 var(--warn)}.tone-ok td:first-child{box-shadow:inset 3px 0 var(--ok)}.tone-mute td{color:var(--mute)}
pre{margin:4px 0 0;padding:8px 10px;background:var(--sunken);border-radius:6px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12.5px}
ol.evidence{list-style:none;padding:0}ol.evidence li{padding:8px 0;border-bottom:1px solid var(--line)}
.res-fail{color:var(--bad);font-weight:600}.res-pass{color:var(--ok);font-weight:600}.box{border:1px solid var(--line);border-radius:6px;padding:10px 16px;margin:10px 0;break-inside:avoid}.box p{margin:0 0 6px}.pre{white-space:pre-wrap}
@media(max-width:600px){body{padding:16px}dl{grid-template-columns:1fr}.toc{columns:1}}
@media print{body{padding:0;max-width:none;background:none}h2{break-after:avoid}.panel{break-inside:avoid}a{color:inherit;text-decoration:none}}
</style></head><body>
<p class="eyebrow">${esc(r.scope.projectName)}</p>
<h1>${esc(r.title)}</h1>
<p class="mute">${[r.scope.application ? esc(r.scope.application) : "", esc(scopeText(r)), `Generated ${esc(when(r.generatedAt))}`].filter(Boolean).join(" · ")}</p>
<section id="summary" class="panel">
<span class="verdict v-${r.summary.verdict}">${VERDICT_WORD[r.summary.verdict]}</span>
<p class="lead">${esc(r.summary.headline)}</p>
${claims(r.summary.claims)}
${metrics.length ? `<div class="stats">${metrics.map(([k, v]) => `<div class="stat"><b>${esc(v)}</b><span class="mute">${esc(metricLabel(k))}</span></div>`).join("")}</div>` : ""}
<p class="mute">${r.summary.author === "ai" ? "The summary was written by AI and checked against the evidence it cites." : "Every sentence was written from the stored results, without AI."}</p>
</section>
${toc.length > 3 ? `<nav aria-label="Contents"><h2>Contents</h2><ol class="toc">${toc.map(([id, t]) => `<li><a href="#${id}">${esc(t)}</a></li>`).join("")}</ol></nav>` : ""}
${r.findings.length ? `<section id="findings"><h2>Key findings</h2>${r.findings.map((f, i) => finding(f, i + 1)).join("\n")}</section>` : ""}
${r.recommendations.length ? `<section id="next"><h2>What to do next</h2><ol>${r.recommendations.map((c, i) => `<li id="n-${i + 1}">${esc(c.text)}${c.author === "ai" ? ' <span class="by">AI</span>' : ""}${cites(c.evidence)}</li>`).join("")}</ol></section>` : ""}
${shown.map(section).join("\n")}
${r.limitations.length || r.missingEvidence.length ? `<section id="limits"><h2>Limitations</h2>${claims(r.limitations)}${r.missingEvidence.length ? `<p class="h4">Evidence that is missing</p><ul>${r.missingEvidence.map((m) => `<li>${esc(m.what)} <span class="mute">${esc(m.why)}</span></li>`).join("")}</ul>` : ""}</section>` : ""}
${opts.appendix ? `<section id="appendix"><h2>${esc(opts.appendix.title)}</h2>${opts.appendix.html}</section>` : ""}
${r.evidence.length ? `<section id="evidence"><h2>Evidence</h2><p class="mute">Screenshots and other files are never put into this file; they stay in AI Studio.</p><ol class="evidence">${r.evidence.map(evidenceLi).join("")}</ol></section>` : ""}
${r.glossary.length ? `<section id="glossary"><h2>Terms used</h2><dl>${r.glossary.map((g) => `<dt>${esc(g.term)}</dt><dd>${esc(g.meaning)}</dd>`).join("")}</dl></section>` : ""}
<p class="mute">Generated by Crowd4Test AI Studio on ${esc(when(r.generatedAt))}.</p>
</body></html>
`;
}

/** The file name, without extension: "<agent>-report-<project>[-run-<n>]-<date>" (the API agent's name is what it was before). */
export function agentReportFileName(r: Pick<AgentReport, "agentId" | "scope">, at: Date): string {
    const slug = r.scope.projectName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "project";
    const run = r.scope.single && r.scope.runs[0] ? `-run-${r.scope.runs[0].number}` : "";
    return `${r.agentId}-report-${slug}${run}-${at.toISOString().slice(0, 10)}`;
}
