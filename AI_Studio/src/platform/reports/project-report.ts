/**
 * Shareable project report: one self-contained, print-friendly HTML page (and a PDF made from it) for people who
 * will not open the platform. Everything is computed from stored data when asked for; nothing is stored.
 *
 * Safety: every piece of text that came from the tested application, the AI or a user is HTML-escaped, no image is
 * embedded (screenshots stay in AI Studio until visual redaction exists), and no credentials, tokens or server file
 * paths are ever included.
 */
import { complianceReport } from "../../engine/compliance/map.js";
import { assessProjectQuality } from "../../engine/quality/rules.js";
import { assessSeverity, SEVERITIES, type Severity } from "../../engine/validation/severity.js";
import { cleanReason } from "../../cli/model.js";
import { withExpandedSpecs } from "../authoring/block-store.js";
import { evidenceExpiredMessage } from "../../engine/retention/format.js";
import { evidenceSentence } from "../runs/evidence-read.js";
import { projectSlowest } from "../quality/perf-store.js";
import { quarantineGate } from "../quality/quarantine-store.js";
import type { Repo } from "../repo.js";
import { projectCompat } from "../runs/variants-routes.js";
import type { ArtifactStore } from "../storage/storage.js";
import { passRate } from "../../engine/summary/pass-rate.js";
import { notCountedText } from "../../engine/quarantine/rules.js";
import { isReproduced, reproduction } from "../../engine/findings/classify.js";
import { rootCause, type RootCause } from "../../engine/findings/root-cause.js";
import type { FindingView } from "../../engine/findings/view.js";
import { FINDING_STATES, toReviewReason } from "../../engine/findings/lifecycle.js";
import { confidenceScore, label, severityOf } from "../../engine/findings/score.js";
import { CandidateFindingStore } from "../findings/candidate-finding-store.js";
import { fromCandidate } from "../findings/adapters.js";
import { dismissedTests } from "../findings/dismissed.js";
import { findingAnswers, findingAppUrl, findingRunFiles, VERIFY_BROWSER } from "../findings/report-facts.js";
import { latestExplanation } from "../findings/explanation-read.js";
import { buildFindingReport, NEVER_ATTACHED, REPORT_FIELD_LABEL, REPORT_FIELDS, RULE_SOURCE, type FindingReport } from "../issues/content.js";
import { cap, esc } from "./writing.js";


/**
 * Screenshots are never put into an exported report: a report leaves AI Studio, and a screenshot shows whatever the page showed (no visual
 * redaction exists yet). The report says a screenshot exists; people with access open it in AI Studio.
 */
const SCREENSHOT_LINE = "A screenshot of this failure is kept in AI Studio.";
/** Said once per report, above the findings: what the per-finding lines about kept files mean. */
const FILES_NOTE = `${NEVER_ATTACHED} People with access to the project open a kept screenshot or trace in AI Studio, on the test's or the finding's page.`;

interface Finding {
    key: string;
    title: string;
    area: string;
    severity: Severity;
    basis: string;
    reason: string;
    /** The latest failed run kept a screenshot (shown in AI Studio, never embedded in the report). */
    hasScreenshot?: boolean;
    /** One sentence on what the page did during the failed run (network calls, console), when it was recorded. */
    evidence?: string;
    /** The run's files expired under the retention policy: said in words instead of a missing picture. */
    expired?: string;
}

export interface ProjectReportData {
    projectName: string;
    application: string | null;
    generatedAt: string;
    total: number;
    counts: { validated: number; needsReview: number; failed: number; notRun: number };
    /** Passed tests as a percent of the tests that have a result (passed, finding or could not be validated); null when none has. */
    passRate: number | null;
    /** The tests that have a result: what the pass rate is a share of. */
    ran: number;
    bySeverity: Record<Severity, number>;
    findings: Finding[];
    /** Tests whose finding a person marked "not a bug": left out of findings and bySeverity, their status kept as it ran. */
    dismissed: number;
    /**
     * Confirmed bugs: one report per finding group (the 13 fields), most severe first; text masked as for an issue. Each names its test
     * and links to the run page in AI Studio that holds its evidence. Their tests are not listed again under What needs attention.
     */
    confirmed: Array<FindingReport & { testKey?: string; evidenceUrl?: string }>;
    failedTests: Array<{ key: string; title: string; area: string; reason: string; evidence?: string }>;
    /** Failed tests whose finding is not an application defect, or not verified yet: listed apart, not counted. */
    toReview: Array<{ key: string; title: string; area: string; why: string; reason: string }>;
    /** Tests held in quarantine, listed apart: in no count, finding or area above; absent when none is. */
    quarantined?: Array<{ key: string; title: string; area: string; status: string; reason: string }>;
    areas: Array<{ name: string; total: number; validated: number; attention: number }>;
    compliance: Array<{ framework: string; covered: number; attention: number; gap: number; total: number }>;
    weak: Array<{ key: string; title: string; reason: string }>;
    compat: Array<{ key: string; title: string; failing: string[] }>;
    slowest: Array<{ key: string; title: string; value: string; over: boolean }>;
    trend: Array<{ at: string; passRate: number }>;
    inventory: Array<{ key: string; title: string; area: string; status: string }>;
}

const STATUS_TEXT: Record<string, string> = { VALIDATED: "Passed", NEEDS_REVIEW: "Needs review", FAILED_VALIDATION: "Could not be validated", PENDING: "Not run yet", VALIDATING: "Running" };

function seconds(ms: number): string {
    return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

/** `base`: AI Studio's own address, for the link from each confirmed bug to its run page. */
export async function gatherReport(repo: Repo, store: ArtifactStore, projectId: string, now = new Date(), causeOf: (members: FindingView[]) => Promise<RootCause> = (members) => rootCause({ members }), accounts?: ReadonlyMap<string, string>, base?: string): Promise<ProjectReportData | undefined> {
    const project = repo.getProject(projectId);
    if (!project) return undefined;
    // Judged on the steps a test really has, reusable steps included.
    const tests = withExpandedSpecs(repo.db, projectId, repo.listTests(projectId));
    // A test in quarantine decides nothing, as on the dashboard and the release page.
    const gate = quarantineGate(repo.db, now.getTime(), projectId);
    const held = tests.filter((t) => gate.has(t.id));
    const statusOf = (t: (typeof tests)[number]) => STATUS_TEXT[t.validationStatus] ?? t.validationStatus;
    const quality = assessProjectQuality(tests);
    const compat = projectCompat(repo, projectId);

    const counts = { validated: 0, needsReview: 0, failed: 0, notRun: 0 };
    const bySeverity: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0 };
    const findings: Finding[] = [];
    const failedTests: ProjectReportData["failedTests"] = [];
    const toReview: ProjectReportData["toReview"] = [];
    const areas = new Map<string, { name: string; total: number; validated: number; attention: number }>();
    // A finding a person marked "not a bug" is no problem to list or count (as in the agent reports); the test's status stays as it ran.
    // When that still holds: findings/dismissed.ts.
    const all = await new CandidateFindingStore(repo.db.sql).inStates(projectId, FINDING_STATES);
    const notABug = dismissedTests(repo, projectId, tests);
    const findingsOf = new Map<string, typeof all>();
    for (const f of all) if (f.testId) findingsOf.set(f.testId, [...(findingsOf.get(f.testId) ?? []), f]);
    let dismissed = 0;

    // Confirmed bugs (Phase 5): candidate findings shown as "Confirmed" (score.ts label), one per group.
    const confirmed: Array<{ rank: number; report: ProjectReportData["confirmed"][number] }> = [];
    const seenGroups = new Set<string>();
    // The tests of the bugs listed here: their failing test is the same bug, so it is not listed again under What needs attention.
    const confirmedTests = new Set<string>();
    const app0 = repo.getLatestApplicationPublic(projectId);
    // Every confirmed finding, however old (list() keeps the newest 500 only); label() below still decides "Confirmed".
    for (const r of await new CandidateFindingStore(repo.db.sql).inStates(projectId, ["confirmed", "classified", "reported"])) {
        if (r.groupId && seenGroups.has(r.groupId)) {
            if (r.testId) confirmedTests.add(r.testId);
            continue;
        }
        const t = r.testId ? tests.find((x) => x.id === r.testId) : undefined;
        const viewOf = (m: typeof r) => {
            const mt = m.testId ? tests.find((x) => x.id === m.testId) : undefined;
            return fromCandidate(m, mt ? { id: mt.id, title: mt.title, spec: mt.spec, meta: mt.generationMeta, reason: mt.validationReason } : undefined);
        };
        const view = viewOf(r);
        // The group's other members (a site-wide problem seen on several pages): the report names their pages too.
        const mates = r.groupId ? all.filter((m) => m.groupId === r.groupId && m.id !== r.id && m.state !== "not_a_bug").map(viewOf) : [];
        const severity = severityOf(view).severity;
        const confidence = r.confidenceDetail?.confidence ?? confidenceScore(view).confidence;
        if (!label({ state: r.state, severity, confidence, security: false, reproduced: isReproduced(reproduction(view.attempts)) }).startsWith("Confirmed")) continue;
        if (r.groupId) seenGroups.add(r.groupId);
        if (r.testId) confirmedTests.add(r.testId);
        const runId = r.lastJobId ?? r.firstJobId;
        const evidenceUrl = base && runId ? `${base}/#/projects/${projectId}/runs/${runId}` : undefined;
        const report = buildFindingReport({
            members: [view, ...mates],
            spec: t?.spec,
            area: t?.suite,
            environment: { appUrl: findingAppUrl(repo.db, r) ?? (app0?.url as string | undefined), appVersion: r.appVersion, browser: t?.kind === "web" ? VERIFY_BROWSER : null },
            ...(evidenceUrl ? { evidenceUrl } : {}),
            rootCause: r.rootCause ?? (await causeOf([view])),
            answers: await findingAnswers(repo.db, store, r),
            // The finding's own run and the files it kept, never another run's files of the same test.
            ...(await findingRunFiles(repo.db.sql, r)),
            // The stored AI explanation of this finding, when there is one (shown as a reading of the evidence, not verified).
            ...(await latestExplanation(repo.db.sql, projectId, r.id).then((x) => (x ? { analysis: { text: x.explanation, next: x.next } } : {}))),
            ...(accounts ? { accounts } : {}),
            // The report says once, above its findings, that screenshots are never attached (FILES_NOTE).
            neverAttachedSaidOnce: true,
        });
        confirmed.push({ rank: SEVERITIES.indexOf(severity), report: { ...report, ...(t ? { testKey: t.testKey } : {}), ...(evidenceUrl ? { evidenceUrl } : {}) } });
    }
    confirmed.sort((a, b) => a.rank - b.rank);

    for (const t of tests) {
        if (gate.has(t.id)) continue;
        const a = areas.get(t.suite) ?? { name: t.suite, total: 0, validated: 0, attention: 0 };
        a.total++;
        const why = t.validationStatus === "NEEDS_REVIEW" ? toReviewReason(findingsOf.get(t.id) ?? []) : undefined;
        if (t.validationStatus === "VALIDATED") (counts.validated++, a.validated++);
        else if (t.validationStatus === "NEEDS_REVIEW") (counts.needsReview++, notABug.has(t.id) ? dismissed++ : why ? undefined : a.attention++);
        else if (t.validationStatus === "FAILED_VALIDATION") (counts.failed++, a.attention++);
        else counts.notRun++;
        areas.set(t.suite, a);

        if (why && !notABug.has(t.id) && !confirmedTests.has(t.id)) {
            toReview.push({ key: t.testKey, title: t.title, area: t.suite, why, reason: cleanReason(t.validationReason) ?? "" });
        } else if (t.validationStatus === "NEEDS_REVIEW" && !notABug.has(t.id) && !confirmedTests.has(t.id)) {
            const sev = assessSeverity(t.spec, t.validationStatus, t.validationReason) ?? { severity: "medium" as Severity, basis: "defect found" };
            bySeverity[sev.severity]++;
            // A stated rule's test is titled by the rule's id ("As stated: rule "R-…""): the rule's own words say what it checks.
            const rule = /^As stated: rule\b/i.test(t.title) ? t.spec.expectedResults[0]?.replace(RULE_SOURCE, "") : undefined;
            findings.push({ key: t.testKey, title: rule || t.title, area: t.suite, severity: sev.severity, basis: sev.basis, reason: cleanReason(t.validationReason) ?? "" });
        } else if (t.validationStatus === "FAILED_VALIDATION") {
            failedTests.push({ key: t.testKey, title: t.title, area: t.suite, reason: cleanReason(t.validationReason) ?? "" });
        }
    }
    findings.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || a.key.localeCompare(b.key));

    // Whether the most serious findings' latest run kept a screenshot: only that it exists, never its picture (see SCREENSHOT_LINE).
    // Files that expired under the retention policy are said in words instead.
    for (const f of findings.slice(0, 15)) {
        const test = tests.find((t) => t.testKey === f.key)!;
        const latest = repo.listExecutions(test.id)[0] as { artifacts: Array<{ kind: string; path: string; pruned_at?: string | null }> } | undefined;
        const gone = latest?.artifacts.find((x) => x.pruned_at);
        const left = latest?.artifacts.filter((x) => !x.pruned_at && x.kind !== "baseline") ?? [];
        // "Expired" only when no evidence file of the run is left: a run that lost its trace to the size limit but kept its screenshot
        // says it kept a screenshot, never both.
        if (gone && !left.length) f.expired = evidenceExpiredMessage(String(gone.pruned_at));
        const shot = left.find((x) => x.kind === "visual-diff") ?? left.find((x) => x.kind === "screenshot");
        if (!shot) continue;
        try {
            if (await store.head(shot.path)) f.hasScreenshot = true;
        } catch {
            /* evidence vanished: report without the line */
        }
    }

    // What the page did when it failed (the summary only; the tables stay on the test page).
    for (const f of findings.slice(0, 15)) f.evidence = await evidenceSentence(repo, store, tests.find((t) => t.testKey === f.key)!.id);
    for (const f of failedTests.slice(0, 15)) f.evidence = await evidenceSentence(repo, store, tests.find((t) => t.testKey === f.key)!.id);

    const mapped = complianceReport(tests.map((t) => ({ id: t.id, testKey: t.testKey, spec: t.spec, validationStatus: t.validationStatus })));
    const slowest = (await projectSlowest(repo.db.sql, projectId)).map((r) => ({
        key: r.testKey,
        title: r.title,
        value: r.unit === "ms" ? seconds(r.value) : String(r.value),
        over: r.budget !== null && r.value > r.budget,
    }));
    const trend = repo.db
        .all<{ finished_at: string; pass_rate: number }>("SELECT finished_at, pass_rate FROM run_summaries WHERE project_id = ? AND pass_rate IS NOT NULL ORDER BY finished_at DESC LIMIT 12", projectId)
        .reverse()
        .map((r) => ({ at: r.finished_at, passRate: r.pass_rate }));

    const run = counts.validated + counts.needsReview + counts.failed;
    const app = repo.getLatestApplicationPublic(projectId);
    return {
        projectName: String(project.name),
        application: app ? String(app.url).replace(/^android-app:\/\//, "Android app: ").replace(/^windows-app:\/\/desktop$/, "Windows desktop application") : null,
        generatedAt: now.toISOString(),
        total: tests.length - held.length,
        counts,
        // passRate() keeps one decimal: rounding again would show 99.6 as "100% passed" beside a finding.
        passRate: passRate(counts.validated, run),
        ran: run,
        bySeverity,
        findings,
        dismissed,
        confirmed: confirmed.map((c) => c.report),
        failedTests,
        toReview,
        ...(held.length ? { quarantined: held.map((t) => ({ key: t.testKey, title: t.title, area: t.suite, status: statusOf(t), reason: gate.get(t.id)!.reason })) } : {}),
        areas: [...areas.values()].sort((a, b) => b.attention - a.attention || a.name.localeCompare(b.name)),
        compliance: mapped.map((f) => ({ framework: f.framework, ...f.summary })),
        weak: tests.filter((t) => quality.get(t.id)?.level === "weak").map((t) => ({ key: t.testKey, title: t.title, reason: quality.get(t.id)!.reasons[0] ?? "" })),
        compat: tests.flatMap((t) => {
            const c = compat(t.id);
            return c?.failing.length ? [{ key: t.testKey, title: t.title, failing: c.failing }] : [];
        }),
        slowest,
        trend,
        inventory: tests.map((t) => ({ key: t.testKey, title: t.title, area: t.suite, status: `${statusOf(t)}${gate.has(t.id) ? " (in quarantine)" : ""}` })),
    };
}

function trendSvg(points: ProjectReportData["trend"]): string {
    if (points.length < 2) return "";
    const w = 360;
    const h = 70;
    const xy = points.map((p, i) => `${(6 + (i / (points.length - 1)) * (w - 12)).toFixed(1)},${(h - 6 - (p.passRate / 100) * (h - 12)).toFixed(1)}`).join(" ");
    return `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="Pass rate over the last ${points.length} runs, from ${points[0]!.passRate}% to ${points.at(-1)!.passRate}%"><polyline points="${xy}" fill="none" stroke="currentColor" stroke-width="2"/></svg>`;
}

export function renderReportHtml(d: ProjectReportData): string {
    const sev = SEVERITIES.filter((s) => d.bySeverity[s] > 0).map((s) => `${d.bySeverity[s]} ${s}`).join(", ");
    const tests = (n: number) => `${n} test${n === 1 ? " is" : "s are"}`;
    // Tests listed apart from the findings, said after them: to review, then could not be validated.
    const apart = [d.toReview.length ? `${tests(d.toReview.length)} to review` : "", d.counts.failed ? `${d.counts.failed} test${d.counts.failed === 1 ? "" : "s"} could not be validated` : ""].filter(Boolean);
    const andAlso = (parts: string[]) => (parts.length ? `, ${parts.length === 2 ? `${parts[0]}, and ${parts[1]}` : `and ${parts[0]}`}` : "");
    // Open confirmed bugs lead: a test linked to a bug that is still there passes ("failed as expected"), so "all passed" alone would hide it.
    const bugs = d.confirmed.length ? `${d.confirmed.length} confirmed bug${d.confirmed.length === 1 ? " is" : "s are"} open; ` : "";
    const rest =
        d.total === 0
            ? d.quarantined ? `${cap(notCountedText(d.quarantined.length))}, and there is no other test.` : "There are no tests yet."
            : d.ran === 0
              ? `${d.total === 1 ? "The test has not" : `None of the ${d.total} tests has`} run yet.`
              : d.counts.needsReview + d.counts.failed === 0
                ? d.counts.validated === 1 ? "The 1 test that ran passed." : `All ${d.counts.validated} tests that ran passed.`
                : `${d.findings.length ? `${d.findings.length} ${bugs ? "other " : ""}finding${d.findings.length === 1 ? "" : "s"}${sev ? ` (${sev})` : ""} need${d.findings.length === 1 ? "s" : ""}` : `no ${bugs ? "other " : ""}finding needs`} attention${andAlso(apart)}.${d.dismissed ? ` ${d.dismissed} ${d.dismissed === 1 ? "was" : "were"} marked not a bug by a person.` : ""}`;
    const headline = bugs ? `${bugs}${rest.charAt(0).toLowerCase()}${rest.slice(1)}` : cap(rest);
    const list = (items: string[]) => (items.length ? `<ul>${items.join("")}</ul>` : "");
    const table = (head: string[], rows: string[][]) =>
        `<table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;

    const findings = d.findings
        .slice(0, 15)
        .map(
            (f) => `<article class="card"><header><span class="sev sev-${f.severity}">${esc(cap(f.severity))}</span> <strong>${esc(f.title)}</strong> <span class="meta">${esc(f.key)} · ${esc(f.area)}</span></header>
<p class="meta">${esc(f.basis)}</p><p class="reason">${esc(f.reason)}</p>${f.evidence ? `<p class="meta">What the page did: ${esc(f.evidence)}</p>` : ""}${f.expired ? `<p class="meta">${esc(f.expired)}</p>` : ""}${f.hasScreenshot ? `<p class="meta">${esc(SCREENSHOT_LINE)}</p>` : ""}</article>`,
        )
        .join("");

    // A line every shown bug has in the same field (one run, no code source connected, the same next step) is said once, above the cards;
    // each card's field then points there. With fewer than 3 bugs every card says its own.
    const shownBugs = d.confirmed.slice(0, 15);
    const fields = REPORT_FIELDS.filter((k) => k !== "title");
    const common = new Map(
        shownBugs.length < 3 ? [] : fields.map((k) => [k, shownBugs[0]![k].filter((x) => x.trim() && shownBugs.every((r) => r[k].includes(x)))] as const).filter(([, l]) => l.length),
    );
    const dd = (lines: string[]) => (lines.length > 1 ? `<ul>${lines.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : esc(lines[0] ?? ""));
    const commonCard = common.size
        ? `<article class="card"><header><strong>Common to every confirmed bug below</strong></header><dl>${[...common].map(([k, l]) => `<dt>${esc(REPORT_FIELD_LABEL[k])}</dt><dd>${dd(l)}</dd>`).join("")}</dl></article>`
        : "";
    const confirmedCards =
        commonCard +
        shownBugs
            .map((r) => {
                const own = (k: (typeof fields)[number]) => {
                    const lines = r[k].filter((x) => !common.get(k)?.includes(x));
                    return lines.length || !common.has(k) ? dd(lines) : `<span class="meta">common to all, see above</span>`;
                };
                const link = r.evidenceUrl ? `<p class="meta"><a href="${esc(r.evidenceUrl)}">Open the evidence in AI Studio</a></p>` : "";
                return `<article class="card"><header><strong>${esc(r.title[0])}</strong>${r.testKey ? ` <span class="meta">${esc(r.testKey)}</span>` : ""}</header><dl>${fields.map((k) => `<dt>${esc(REPORT_FIELD_LABEL[k])}</dt><dd>${own(k)}</dd>`).join("")}</dl>${link}</article>`;
            })
            .join("");

    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(d.projectName)} — test report</title>
<style>
:root{--fg:#17130f;--mute:#625950;--line:#e4dfd9;--card:#f1ede8;--ok:#1f6b3a;--bad:#a8321f;--warn:#8a5200}
*{box-sizing:border-box}body{font:14.5px/1.55 "Instrument Sans",system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--fg);margin:0 auto;padding:28px;max-width:900px;background:#faf8f5}
h1{font-size:24px;font-weight:600;margin:0 0 2px}h2{font-size:17px;font-weight:600;margin:30px 0 10px;padding-bottom:4px;border-bottom:1px solid var(--line)}
.meta,.mute{color:var(--mute);font-size:13px}.lead{font-size:16px;font-weight:600;margin:12px 0}
.stats{display:flex;gap:10px;flex-wrap:wrap;margin:10px 0}.stat{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:8px 14px;min-width:96px}.stat b{display:block;font-size:22px}
.card{border:1px solid var(--line);background:var(--card);border-radius:10px;padding:12px 16px;margin:10px 0;break-inside:avoid}
.sev{display:inline-block;font-size:12px;font-weight:600;border-radius:6px;padding:1px 8px;border:1px solid currentColor}.sev-critical,.sev-high{color:var(--bad)}.sev-medium{color:var(--warn)}.sev-low{color:var(--mute)}
.reason{white-space:pre-wrap;word-break:break-word;margin:6px 0}figure{margin:8px 0}figure img{max-width:100%;max-height:300px;border:1px solid var(--line);border-radius:6px}
table{border-collapse:collapse;width:100%;font-size:13.5px}th,td{text-align:left;padding:6px 10px;border-bottom:1px solid var(--line);vertical-align:top}tr{break-inside:avoid}
ul{margin:6px 0;padding-left:20px}dl{margin:6px 0;display:grid;grid-template-columns:max-content 1fr;gap:2px 12px}dt{color:var(--mute);font-size:13px}dd{margin:0;word-break:break-word}svg{color:var(--ok);max-width:100%;height:auto}
@media(max-width:600px){body{padding:14px}}
@media print{body{padding:0;max-width:none}h2{break-after:avoid}}
</style></head><body>
<h1>${esc(d.projectName)}</h1>
<p class="meta">Test report${d.application ? ` · ${esc(d.application)}` : ""} · ${esc(d.generatedAt.slice(0, 10))}</p>
<p class="lead">${esc(headline)}</p>
<div class="stats">
<div class="stat"><b>${d.total}</b>tests</div>
<div class="stat"><b>${d.passRate === null ? "–" : `${d.passRate}%`}</b>passed, of the ${d.ran} ${d.ran === 1 ? "test" : "tests"} with a result</div>
<div class="stat"><b>${d.findings.length}</b>findings</div>
<div class="stat"><b>${d.counts.failed}</b>not validated</div>
<div class="stat"><b>${d.counts.notRun}</b>not run yet</div>
</div>
${d.counts.notRun ? `<p class="meta">The pass rate counts only tests that have a result (passed, found a problem, or could not be validated). ${d.counts.notRun} ${d.counts.notRun === 1 ? "test has" : "tests have"} not been run yet and ${d.counts.notRun === 1 ? "is" : "are"} left out.</p>` : ""}
${d.trend.length > 1 ? `<h2>Pass rate over recent runs</h2>${trendSvg(d.trend)}` : ""}
${d.confirmed.length || d.findings.slice(0, 15).some((f) => f.hasScreenshot) ? `<p class="meta">${esc(FILES_NOTE)}</p>` : ""}
${d.confirmed.length ? `<h2>Confirmed bugs (${d.confirmed.length}${d.confirmed.length > 15 ? ", most serious 15 shown" : ""})</h2>${confirmedCards}` : ""}
${d.findings.length ? `<h2>What needs attention (${d.findings.length}${d.findings.length > 15 ? ", most serious 15 shown" : ""})</h2>${findings}` : ""}
${d.toReview.length ? `<h2>To review (${d.toReview.length}${d.toReview.length > 15 ? ", first 15 shown" : ""})</h2><p class="meta">Failed tests that are not counted as findings: verification has not shown them to be a defect of the application. Check each against the requirement.</p>${list(d.toReview.slice(0, 15).map((t) => `<li><strong>${esc(t.title)}</strong> <span class="meta">${esc(t.key)} · ${esc(t.area)}</span><br>${esc(t.why)}<br><span class="reason">${esc(t.reason)}</span></li>`))}` : ""}
${d.failedTests.length ? `<h2>Tests that could not be validated (${d.failedTests.length}${d.failedTests.length > 15 ? ", first 15 shown" : ""})</h2>${list(d.failedTests.slice(0, 15).map((t) => `<li><strong>${esc(t.title)}</strong> <span class="meta">${esc(t.key)} · ${esc(t.area)}</span><br><span class="reason">${esc(t.reason)}</span>${t.evidence ? `<br><span class="meta">What the page did: ${esc(t.evidence)}</span>` : ""}</li>`))}` : ""}
${d.quarantined ? `<h2>In quarantine (${d.quarantined.length}${d.quarantined.length > 20 ? ", first 20 shown" : ""})</h2><p class="meta">${esc(notCountedText(d.quarantined.length))} in the results above.</p>${list(d.quarantined.slice(0, 20).map((t) => `<li><strong>${esc(t.title)}</strong> <span class="meta">${esc(t.key)} · ${esc(t.area)} · ${esc(t.status)}</span><br>${esc(t.reason)}</li>`))}` : ""}
${d.areas.length ? `<h2>Coverage by area</h2>${table(["Area", "Tests", "Passed", "Need attention"], d.areas.map((a) => [esc(a.name), String(a.total), String(a.validated), String(a.attention)]))}` : ""}
${d.compliance.length && d.total ? `<h2>Security control coverage</h2><p class="meta">An indicative mapping of tests to control topics, not a compliance assessment.</p>${table(["Framework", "Covered", "Need attention", "No tests yet"], d.compliance.map((c) => [esc(c.framework), `${c.covered} of ${c.total}`, String(c.attention), String(c.gap)]))}` : ""}
${d.compat.length ? `<h2>Browser and screen-size differences (${d.compat.length})</h2>${list(d.compat.map((c) => `<li>${esc(c.title)} <span class="meta">${esc(c.key)}</span> — fails on ${esc(c.failing.join(", "))}</li>`))}` : ""}
${d.slowest.length ? `<h2>Slowest pages</h2>${list(d.slowest.map((s) => `<li>${esc(s.title)} — main content after <strong>${esc(s.value)}</strong>${s.over ? " (over budget)" : ""}</li>`))}` : ""}
${d.weak.length ? `<h2>Tests that check very little (${d.weak.length}${d.weak.length > 20 ? ", first 20 shown" : ""})</h2><p class="meta">These pass even if the feature breaks; they need a stronger check.</p>${list(d.weak.slice(0, 20).map((w) => `<li>${esc(w.title)} <span class="meta">${esc(w.key)}</span> — ${esc(w.reason)}</li>`))}` : ""}
${d.inventory.length ? `<h2>All tests (${d.inventory.length})</h2>${table(["ID", "Test", "Area", "Result"], d.inventory.map((t) => [esc(t.key), esc(t.title), esc(t.area), esc(t.status)]))}` : ""}
<p class="mute">Generated by the AI Testing Platform on ${esc(d.generatedAt.slice(0, 19).replace("T", " "))} UTC.</p>
</body></html>
`;
}
