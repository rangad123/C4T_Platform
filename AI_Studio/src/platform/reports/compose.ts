/**
 * The agent report composer (report-quality CONTRACT.md §4, RQ-C): one testing agent's report, from that agent's own outcome and runs.
 *
 *   outcome module (agent-outcomes/<agent>.ts) → section builder (reports/sections/<agent>.ts) over the evidence index (reports/evidence.ts)
 *   → analysis (reports/analysis.ts) → writing guards (writing.ts)
 *   → traceability (evidence.ts assertTraceable, plus this file's own check) → AgentReport.
 *
 * The parts come in through `ComposeParts` (reports/compose-parts.ts wires the real ones), so each lane's module plugs in without this
 * file importing it, and tests pass scripted parts. The composer owns what every report has whatever the agent: the title, the scope,
 * the rules' executive summary, the run-level limitations, the ordering, the dedupe and the glossary.
 *
 * Honesty: a fact or observation without evidence is dropped and listed under missingEvidence, never kept bare. Verification, severity
 * and confidence are read, never raised.
 */
import { DETAILS_EXPIRED } from "../../engine/retention/rules.js";
import { isPreflightBlocked, preflightWhy as notStartedWhy, type PreflightResult } from "../../engine/preflight/types.js";
import type { JobRow } from "../repo.js";
import { agentById, type AgentId } from "../testing-agents/agents.js";
import { completedWithProblems } from "../testing-agents/rule-based.js";
import { AGENT_OUTCOMES } from "../agent-outcomes/index.js";
import type { AgentOutcomeCtx, AgentOutcomeModule } from "../agent-outcomes/types.js";
import { AGENT_REPORT_VERSION, claim, evidenceIds, SEV_RANK, type AgentReport, type Claim, type EvidenceRef, type ReportFinding, type ReportSection, type Verdict } from "./agent-report.js";
import { checkedItems, fallbackFindings } from "./fallback.js";
import { counted, dedupeAcross, plainWords, dedupeClaims, dedupeFindings, fillerProblems, glossaryFor, listWords, normalise, sentence } from "./writing.js";

/** What the composer needs from the evidence index (RQ-B's EvidenceIndex has these and more). */
export interface EvidenceSource {
    refs(): EvidenceRef[];
    get(id: string): EvidenceRef | undefined;
}

/** RQ-D's AgentSectionBuilder (CONTRACT.md §4), over any evidence source. */
export interface SectionBuilder<T, I extends EvidenceSource = EvidenceSource> {
    objective(o: T, scope: AgentReport["scope"]): string;
    sections(o: T, ev: I): ReportSection[];
    findings(o: T, ev: I): ReportFinding[];
    limitations(o: T, ev: I): Claim[];
    metrics(o: T): Record<string, number>;
    verdict(o: T): Verdict;
    /** Its findings are already one per problem: no patterns are looked for among them. */
    grouped?: boolean;
}

export interface Analysis {
    sections: ReportSection[];
    recommendations: Claim[];
    findingImpact: Record<string, Claim>;
}

export interface ComposeParts<I extends EvidenceSource = EvidenceSource> {
    evidenceIndex(p: AgentOutcomeCtx["p"], projectId: string, agentId: AgentId, runIds: readonly string[]): Promise<I>;
    sections: Partial<Record<AgentId, SectionBuilder<any, I> | null>>;
    /** The outcome modules; AGENT_OUTCOMES when left out (tests pass scripted ones). */
    outcomes?: Partial<Record<AgentId, AgentOutcomeModule<any> | null>>;
    analyse?(r: AgentReport): Analysis;
    /** Problems ("<id>: <reason>"), empty when clean. */
    assertTraceable?(r: AgentReport): string[];
}

export interface ComposeOptions {
    /** One run's report (`?run=`); the agent's whole outcome when left out. */
    jobId?: string;
    now?: Date;
    /** Tests: throw on a traceability or filler problem instead of dropping the claim. */
    strict?: boolean;
}

const CONF_RANK = { high: 0, medium: 1, low: 2 } as const;
const FINISHED_WELL = new Set(["COMPLETED"]);
/** Ended without finishing well (a stopped run ends as one of these too). */
const ENDED = new Set(["FAILED", "PARTIALLY_COMPLETED"]);
const STATUS_WORDS: Record<string, string> = {
    COMPLETED: "completed",
    PARTIALLY_COMPLETED: "partly completed",
    FAILED: "failed",
    QUEUED: "waiting to start",
};
const statusWord = (j: Pick<JobRow, "status" | "error">) => (completedWithProblems(j) ? "completed, found problems" : (STATUS_WORDS[j.status] ?? "still running"));
const runWord = (j: Pick<JobRow, "status" | "error" | "cancelRequested">) => (j.cancelRequested && j.status !== "COMPLETED" ? "stopped" : statusWord(j));
/** Sections whose content lives in the report's own fields: a builder's copy is folded in, never shown twice. */
const TOP_LEVEL_KINDS = new Set(["summary", "recommendations", "limitations", "glossary"]);
/** Where a kind goes in the report, so every agent's report reads in the same order while its sections differ. */
const KIND_ORDER: Record<string, number> = { scope: 0, method: 1, coverage: 2, results: 3, findings: 4, analysis: 5, custom: 6, appendix: 9 };

/** "API Testing Agent" → "API testing"; "Test Case Generation Agent" → "Test case generation". */
export function agentReportName(agentId: AgentId): string {
    const name = (agentById(agentId)?.name ?? agentId).replace(/\s+Agent$/, "");
    return name
        .split(" ")
        .map((w, i) => (i === 0 || /^[A-Z]{2,}$/.test(w) ? w : w.toLowerCase()))
        .join(" ");
}

/** A finding's priority: a problem before one only to consider, then severity, then verified before unverified, then confidence, then how often it reproduced. */
export function byPriority(a: ReportFinding, b: ReportFinding): number {
    const sev = (f: ReportFinding) => (f.severity ? SEV_RANK[f.severity] : 4);
    const conf = (f: ReportFinding) => (f.confidence ? CONF_RANK[f.confidence] : 3);
    const rep = (f: ReportFinding) => (f.reproduction?.of ? f.reproduction.same / f.reproduction.of : 0);
    return Number(a.toConsider ?? false) - Number(b.toConsider ?? false) || sev(a) - sev(b) || Number(b.verified) - Number(a.verified) || conf(a) - conf(b) || rep(b) - rep(a) || a.title.localeCompare(b.title);
}

/**
 * The report of one agent, over its own runs (ctx.runs) or one of them (opts.jobId). Undefined when the agent has no outcome yet or the
 * run is not one of this agent's (the route answers 404).
 */
export async function composeAgentReport<I extends EvidenceSource>(ctx: AgentOutcomeCtx, opts: ComposeOptions, parts: ComposeParts<I>): Promise<AgentReport | undefined> {
    const module = (parts.outcomes ?? AGENT_OUTCOMES)[ctx.agentId];
    if (!module) return undefined;
    const at = opts.jobId ? ctx.runs.findIndex((j) => j.id === opts.jobId) : -1;
    if (opts.jobId && at < 0) return undefined;
    // Runs that did not start (preflight) tested nothing: when none of the covered runs started, the report says why and lists no findings.
    const asked = opts.jobId ? [ctx.runs[at]!] : ctx.runs;
    if (asked.length && asked.every((j) => isPreflightBlocked(j.error))) return notStartedReport(ctx, asked[0]!, ctx.runs.length - ctx.runs.indexOf(asked[0]!), opts.now ?? new Date(), Boolean(opts.jobId));
    const outcome = opts.jobId ? await module.runOutcome(ctx, opts.jobId) : await module.outcome(ctx);
    if (outcome === undefined) return undefined;

    const covered: Array<{ job: JobRow; number: number }> = (opts.jobId ? [ctx.runs[at]!] : ctx.runs).map((job) => ({ job, number: ctx.runs.length - ctx.runs.indexOf(job) }));
    const scope: AgentReport["scope"] = {
        projectName: projectNameOf(ctx),
        application: applicationOf(ctx),
        runs: covered.map(({ job, number }) => ({ jobId: job.id, number, status: job.status, startedAt: job.startedAt ?? job.createdAt })),
        single: Boolean(opts.jobId),
        objective: "",
    };
    const ev = await parts.evidenceIndex(ctx.p, ctx.projectId, ctx.agentId, scope.runs.map((r) => r.jobId));
    const builder = parts.sections[ctx.agentId] ?? null;

    // The runs themselves are evidence for what the report says about them (what ran, what stopped).
    const runRefs: EvidenceRef[] = covered.map(({ job, number }) => ({
        id: `run:${job.id}`,
        kind: "run",
        jobId: job.id,
        agentId: ctx.agentId,
        label: `Run ${number} (${runWord(job)}${job.startedAt ? `, started ${job.startedAt.slice(0, 16).replace("T", " ")} UTC` : ""})`,
        href: `#/projects/${ctx.projectId}/agents/${ctx.agentId}/runs/${job.id}`,
    }));
    const runIds = runRefs.map((r) => r.id);

    const headlineLine = module.headline(outcome);
    const metrics = builder?.metrics(outcome) ?? {};
    // The problems the outcome itself holds: the floor of what the report lists, whatever the builder does (RQ-F: completeness).
    const numberOf = (jobId: string) => covered.find((c) => c.job.id === jobId)?.number;
    const floor = fallbackFindings(ctx.agentId, outcome, scope.runs.map((r) => r.jobId), numberOf);
    const built = builder?.findings(outcome, ev) ?? [];
    const keys = (f: ReportFinding) => [f.id, f.findingId && `f:${f.findingId}`, ...[f.testId, ...(f.testIds ?? [])].map((t) => t && `t:${t}`)].filter(Boolean) as string[];
    const builtKeys = new Set(built.flatMap(keys));
    const missed = floor.findings.filter((f) => !keys(f).some((k) => builtKeys.has(k)));
    const { findings: deduped } = dedupeFindings([...built, ...missed].sort(byPriority));
    const findings = deduped.sort(byPriority);
    const verdict = verdictOf(builder?.verdict(outcome), findings, covered, floor.findings.filter((f) => !f.toConsider).length);
    scope.objective = (builder?.objective(outcome, scope) ?? "").trim() || defaultObjective(ctx.agentId);

    const builderSections = builder?.sections(outcome, ev) ?? [];
    const folded = foldTopLevel(builderSections);
    const checked = checkedItems(ctx.agentId, outcome);
    const agentLimits = builder?.limitations(outcome, ev) ?? [];
    // Every run ended before anything had a result: the report says that and why, without a scope, tables or the agent's general notes.
    const nothing = covered.length > 0 && !findings.length && nothingTested(checked) && covered.every(({ job }) => ENDED.has(job.status));
    const limitations = [...runLimitations(covered, runRefs, scope.single, ctx.runs.length, checked, agentLimits), ...reducedCoverage(covered, runRefs), ...signInFailures(covered, runRefs), ...agentLimits, ...folded.limitations];

    const draft: AgentReport = {
        version: AGENT_REPORT_VERSION,
        agentId: ctx.agentId,
        title: titleOf(scope, ctx.agentId),
        generatedAt: (opts.now ?? new Date()).toISOString(),
        scope,
        summary: { headline: "", verdict, claims: [], author: "rules" },
        metrics,
        sections: nothing ? [] : [scopeSection(scope, covered[0]?.job, runIds, checked), ...folded.sections],
        findings,
        recommendations: [...folded.recommendations, ...findingRecommendations(findings)],
        limitations,
        missingEvidence: [],
        // The index may hold the same run refs (ev.run): one copy of each id.
        evidence: [...new Map([...runRefs, ...floor.refs, ...ev.refs()].map((e) => [e.id, e])).values()],
        glossary: [],
    };
    if (!builder && !nothing) draft.sections.push(resultsFallback(headlineLine, runIds));

    // Analysis (patterns, causes, priorities): its sections join, its recommendations lead, its impact fills the findings that lack one.
    const analysis = builder?.grouped ? undefined : parts.analyse?.(draft);
    if (analysis) {
        draft.sections.push(...analysis.sections.filter((s) => !TOP_LEVEL_KINDS.has(s.kind)));
        // A finding's own next step is the more exact one: a second for that finding alone says the same in other words.
        const own = new Set(draft.recommendations.flatMap((c) => c.findingIds ?? []));
        draft.recommendations = [...analysis.recommendations.filter((c) => !(c.findingIds?.length === 1 && own.has(c.findingIds[0]!))), ...draft.recommendations];
        for (const f of draft.findings) f.impact ??= analysis.findingImpact[f.id] ?? null;
    }

    draft.limitations.push(...emptyRunLimitation(draft, covered, runRefs));
    draft.summary = rulesSummary(draft, headlineLine, runIds, checked);

    tidy(draft);
    const problems = [...traceProblems(draft), ...(parts.assertTraceable?.(draft) ?? [])];
    const filler = opts.strict ? rulesFiller(draft) : [];
    if (opts.strict && (problems.length || filler.length)) throw new Error(`Report not traceable or not plain: ${[...problems, ...filler].join("; ")}`);
    if (problems.length) dropUntraceable(draft, problems);
    draft.evidence = keepCited(draft);
    draft.glossary = glossaryFor(textsOf(draft));
    return draft;
}

// ── the parts every report has ─────────────────────────────────────────────────────────────────────────────────────────────────

function projectNameOf(ctx: AgentOutcomeCtx): string {
    const p = ctx.p.repo.getProject(ctx.projectId) as { name?: unknown } | undefined;
    return String(p?.name ?? "Project");
}
function applicationOf(ctx: AgentOutcomeCtx): string | null {
    const app = ctx.p.repo.getLatestApplicationPublic(ctx.projectId) as { url?: unknown } | undefined;
    if (!app?.url) return null;
    return String(app.url)
        .replace(/^android-app:\/\//, "Android app: ")
        .replace(/^windows-app:\/\/desktop$/, "Windows desktop application");
}

export function titleOf(scope: AgentReport["scope"], agentId: AgentId): string {
    const run = scope.single && scope.runs[0] ? `, run ${scope.runs[0].number}` : scope.runs.length > 1 ? `, ${scope.runs.length} runs` : "";
    return `${scope.projectName}: ${agentReportName(agentId)} report${run}`;
}

function defaultObjective(agentId: AgentId): string {
    const a = agentById(agentId);
    return a ? a.summary : "Check the application with this testing agent.";
}

/**
 * The verdict. Hard rules over whatever a builder says: a report whose outcome holds a problem (`defects`, counted from the outcome
 * itself) or that lists a finding is never "no problems found", and a run that did not finish is never a clean result.
 */
export function verdictOf(said: Verdict | undefined, findings: readonly ReportFinding[], covered: ReadonlyArray<{ job: Pick<JobRow, "status" | "error"> }>, defects = 0): Verdict {
    // A finding below the level that fails its check is one to consider, not a problem.
    const problems = defects > 0 || findings.some((f) => !f.toConsider);
    const unfinished = covered.some(({ job }) => !FINISHED_WELL.has(job.status) && !completedWithProblems(job));
    if (!covered.length) return problems ? "problems-found" : "not-run";
    let v: Verdict = said ?? (problems ? "problems-found" : unfinished ? "incomplete" : "no-problems-found");
    // It ran, so "has not run yet" would be false: a run that left nothing to report is an incomplete result.
    if (v === "not-run") v = problems ? "problems-found" : "incomplete";
    if (problems && v === "no-problems-found") v = "problems-found";
    if (v === "no-problems-found" && unfinished) v = "incomplete";
    return v;
}

const SCOPE_TITLE = "What was checked";
/**
 * Scope, said once and specifically: which run(s), when, the application, and what was looked at by name ("Run 3 (completed, started
 * 2026-11-26) checked 4 pages on http://shop.test: /, /cart, /login and /orders."). The objective is scope.objective.
 */
function scopeSection(scope: AgentReport["scope"], first: JobRow | undefined, runIds: string[], checked: ReturnType<typeof checkedItems>): ReportSection {
    const claims: Claim[] = [];
    const runs = scope.runs;
    if (runs.length) {
        const who = scope.single || runs.length === 1
            ? `Run ${runs[0]!.number} (${runWord(first!)}, started ${runs[0]!.startedAt.slice(0, 10)})`
            : `Runs ${runs.at(-1)!.number} to ${runs[0]!.number} (${runs.at(-1)!.startedAt.slice(0, 10)} to ${runs[0]!.startedAt.slice(0, 10)}; each item shows its newest result)`;
        const on = scope.application ? ` on ${scope.application}` : "";
        // A check is run, not checked; its name is a sentence, so a few are enough here.
        const named = checked.noun === "check" ? { verb: "ran", max: 3 } : { verb: "checked", max: 8 };
        const what = checked.items.length ? ` ${named.verb} ${counted(checked.items.length, checked.noun, checked.plural)}${checked.extra ? ` ${checked.extra}` : ""}${on}: ${listWords(checked.items, named.max)}` : `${on ? ` tested${on}` : ""}`;
        claims.push(claim("fact", `${who}${what}.`, runIds, "rules"));
    }
    return { id: "scope", kind: "scope", title: SCOPE_TITLE, claims };
}

/**
 * The next steps, each said once: findings that share the same advice get one recommendation that lists them in
 * `findingIds` and cites their evidence. The finding keeps no copy (its next step is this one).
 */
function findingRecommendations(findings: ReportFinding[]): Claim[] {
    const by = new Map<string, { rec: Claim; ids: string[]; evidence: string[] }>();
    for (const f of findings) {
        if (!f.recommendation) continue;
        const k = normalise(f.recommendation.text);
        const g = by.get(k) ?? { rec: f.recommendation, ids: [], evidence: [] };
        g.ids.push(f.id);
        for (const e of f.recommendation.evidence.length ? f.recommendation.evidence : f.evidence) if (!g.evidence.includes(e)) g.evidence.push(e);
        by.set(k, g);
        f.recommendation = null;
    }
    return [...by.values()].map(({ rec, ids, evidence }) => ({ ...claim("recommendation", sentence(rec.text), evidence, rec.author, rec.basis), findingIds: ids }));
}

/** A builder's summary/recommendation/limitation/glossary section goes into the report's own fields instead of a second copy. */
function foldTopLevel(sections: ReportSection[]): { sections: ReportSection[]; limitations: Claim[]; recommendations: Claim[] } {
    const out = { sections: [] as ReportSection[], limitations: [] as Claim[], recommendations: [] as Claim[] };
    for (const s of sections) {
        if (s.kind === "limitations") out.limitations.push(...s.claims);
        else if (s.kind === "recommendations") out.recommendations.push(...s.claims);
        else if (!TOP_LEVEL_KINDS.has(s.kind)) out.sections.push(s);
    }
    return out;
}

/**
 * A run that finished well but left nothing to report (no finding, no limitation): one limitation that names it, so the summary's
 * "see the limitations" points to something and the reader knows nothing was tested.
 */
function emptyRunLimitation(r: AgentReport, covered: Array<{ job: JobRow; number: number }>, runRefs: EvidenceRef[]): Claim[] {
    if (r.summary.verdict !== "incomplete" || r.findings.length || r.limitations.length || !covered.length) return [];
    if (!covered.every(({ job }) => FINISHED_WELL.has(job.status))) return [];
    return [claim("fact", `${runsLabel(covered.map((c) => c.number))} finished but stored no results for this agent, so nothing was tested and the report says nothing either way. Check the application's address and the run's log, then run the agent again.`, runRefs.map((x) => x.id), "rules")];
}

/** "Run 2" or "Runs 1, 3 and 4", in number order. */
const runsLabel = (numbers: readonly number[]) => `${numbers.length > 1 ? "Runs" : "Run"} ${listWords([...numbers].sort((a, b) => a - b).map(String), 6)}`;

function resultsFallback(headline: string | null, runIds: string[]): ReportSection {
    return {
        id: "results",
        kind: "results",
        title: "Results",
        claims: headline && runIds.length ? [claim("fact", `${headline}.`, runIds, "rules")] : [],
    };
}

/**
 * What the runs themselves limit: a run that stopped, failed or is still going, one run of several, no run at all. Runs that ended the
 * same way with the same message are said in one sentence ("Runs 1 and 2 failed before they finished; they reported: …").
 */
function runLimitations(covered: Array<{ job: JobRow; number: number }>, runRefs: EvidenceRef[], single: boolean, allRuns: number, checked: Checked, agentLimits: readonly Claim[] = []): Claim[] {
    if (!covered.length) return [claim("recommendation", "Nothing has been checked yet: run this agent to get results.", [], "rules")];
    const groups = new Map<string, { how: string; error: string | null; numbers: number[]; refs: string[] }>();
    covered.forEach(({ job, number }, i) => {
        // A run that completed and found problems is no limitation: its problems are the findings.
        if (FINISHED_WELL.has(job.status) || completedWithProblems(job)) return;
        const how = job.cancelRequested ? "stopped" : isPreflightBlocked(job.error) ? "not-started" : job.status === "PARTIALLY_COMPLETED" ? "partial" : job.status === "FAILED" ? "failed" : "running";
        // "Cancelled" is the stop's own marker (repo.ts), not something the run reported.
        // What the agent's own limitations already say in full (a Localization run's note is its Outcome's note) is not said twice.
        const toldThere = !!job.error && agentLimits.some((c) => c.text.startsWith(job.error!));
        const error = job.error && !toldThere && !(how === "stopped" && job.error === "Cancelled") ? oneLine(how === "not-started" ? notStartedWhy(job.error) : job.error) : null;
        const k = `${how}|${error ?? ""}`;
        const g = groups.get(k) ?? { how, error, numbers: [], refs: [] };
        g.numbers.push(number);
        g.refs.push(runRefs[i]!.id);
        groups.set(k, g);
    });
    const out: Claim[] = [];
    const none = nothingTested(checked);
    for (const g of groups.values()) {
        const many = g.numbers.length > 1;
        const they = many ? "they" : "it";
        const runs = runsLabel(g.numbers);
        const said = g.error === DETAILS_EXPIRED ? " Why is no longer known: the details of old runs are deleted. Run the agent again for a new result." : g.error ? ` ${many ? "They" : "It"} reported: ${g.error}` : "";
        // A partly completed run usually only had tests that failed or need review: "no result" is said only when a planned check has none.
        if (g.how === "partial" && checked.missing === 0 && !said) continue;
        const text =
            g.how === "stopped"
                ? none
                    ? `${runs} ${many ? "were" : "was"} stopped before any ${checked.noun} had a result.${said}`
                    : `${runs} ${many ? "were" : "was"} stopped before ${they} finished; what ${they} had not reached is not checked.${said}`
                : g.how === "not-started"
                  ? `${runs} did not start: a check before the run found something missing, so nothing was tested and no AI was used.${g.error ? ` ${g.error}` : ""}`
                  : g.how === "partial"
                  ? `${runs} only partly completed${checked.missing ? `, so ${counted(checked.missing, `planned ${checked.noun}`, `planned ${checked.plural}`)} ${checked.missing === 1 ? "has" : "have"} no result` : ""}.${said}`
                  : g.how === "failed"
                    ? none
                        ? `${runs} failed before any ${checked.noun} had a result.${said}`
                        : `${runs} failed before ${they} finished; the results cover only what ${they} checked first.${said}`
                    : `${runs} ${many ? "are" : "is"} still running; this report shows what has been saved so far.`;
        out.push(claim("fact", text, g.refs, "rules"));
    }
    if (single && allRuns > 1) out.push(claim("fact", `This is one run of ${allRuns}; items checked only in other runs are not in this report.`, [runRefs[0]!.id], "rules"));
    return out;
}
type Checked = ReturnType<typeof checkedItems>;
/** Nothing has a result: the outcome names nothing it checked, and it is an outcome that says what it planned (`missing` known). */
const nothingTested = (c: Checked) => c.missing !== undefined && c.items.length === 0;

/** What the runs could not cover because an optional requirement was missing (preflight "degraded"): one sentence per run and coverage. */
function reducedCoverage(covered: Array<{ job: JobRow; number: number }>, runRefs: EvidenceRef[]): Claim[] {
    return covered.flatMap(({ job, number }, i) => {
        const pf = (job.progress as { preflight?: PreflightResult } | undefined)?.preflight;
        if (pf?.readiness !== "degraded") return [];
        return pf.reducedCoverage.map((c) => claim("fact", `Not covered in run ${number}: ${c.replace(/[.\s]+$/, "")}. Something it needs was missing before the run started.`, [runRefs[i]!.id], "rules"));
    });
}

/** A run whose sign-in failed explored only what a visitor sees (repo-sink.ts saveModel keeps the failure on the job). */
function signInFailures(covered: Array<{ job: JobRow; number: number }>, runRefs: EvidenceRef[]): Claim[] {
    return covered.flatMap(({ job, number }, i) => {
        const why = (job.progress as { signInFailed?: string } | undefined)?.signInFailed;
        return why ? [claim("fact", `Run ${number} could not sign in (${oneLine(why).replace(/[.\s]+$/, "")}), so only pages a visitor sees were checked.`, [runRefs[i]!.id], "rules")] : [];
    });
}

/**
 * Why a run did not start, whose problem it is and what to do: from the stored preflight's first failing required item when there is one,
 * else from the run's error. Never an application problem.
 */
function notStartedLimitation(job: JobRow, number: number, why: string): string {
    const pf = (job.progress as { preflight?: PreflightResult } | undefined)?.preflight;
    const first = pf?.items?.find((i) => i.level !== "optional" && !["ready", "not-needed", "skipped"].includes(i.result));
    const owner = (pf?.blockedBy ?? first?.owner) === "user" ? "A setting or input is missing" : "The computer that runs the agent is not ready";
    const reason = (first?.reason ?? why).replace(/[.\s]+$/, "");
    const fix = first?.remediation && !why.includes(first.remediation) ? ` To fix it: ${first.remediation.replace(/[.\s]+$/, "")}.` : "";
    return `Run ${number} did not start: a check before the run found the computer or settings that run this agent missing something. ${owner}: ${reason}.${fix} Nothing was tested and no AI was used. This is not a problem in the application.`;
}

/** The report of one run that did not start: what was missing and what to do, no findings, nothing tested. */
function notStartedReport(ctx: AgentOutcomeCtx, job: JobRow, number: number, now: Date, single: boolean): AgentReport {
    const ref: EvidenceRef = { id: `run:${job.id}`, kind: "run", jobId: job.id, agentId: ctx.agentId, label: `Run ${number} (did not start)`, href: `#/projects/${ctx.projectId}/agents/${ctx.agentId}/runs/${job.id}` };
    const why = oneLine(notStartedWhy(job.error ?? ""));
    const scope: AgentReport["scope"] = { projectName: projectNameOf(ctx), application: applicationOf(ctx), runs: [{ jobId: job.id, number, status: job.status, startedAt: job.startedAt ?? job.createdAt }], single, objective: defaultObjective(ctx.agentId) };
    const notTested = claim("fact", `Not tested: ${why}`, [ref.id], "rules");
    return {
        version: AGENT_REPORT_VERSION,
        agentId: ctx.agentId,
        title: titleOf(scope, ctx.agentId),
        generatedAt: now.toISOString(),
        scope,
        summary: { headline: `Not tested: ${why}`, verdict: "not-run", claims: [notTested], author: "rules" },
        metrics: {},
        sections: [],
        findings: [],
        recommendations: [],
        limitations: [claim("fact", notStartedLimitation(job, number, why), [ref.id], "rules")],
        missingEvidence: [],
        evidence: [ref],
        glossary: [],
    };
}

const oneLine = (s: string) => {
    const t = s.replace(/\s+/g, " ").trim();
    return t.length > 200 ? `${t.slice(0, 199)}…` : /[.!?]$/.test(t) ? t : `${t}.`;
};

/**
 * The executive summary from the rules: one sentence with the result, then at most one line the problem list cannot say itself. The
 * problems are never named here: they follow at once, worst first.
 */
export function rulesSummary(r: AgentReport, headline: string | null, runIds: string[], checked: Checked): AgentReport["summary"] {
    const f = r.findings;
    // The problems: a finding below the level that fails its check is only one to consider.
    const p = f.filter((x) => !x.toConsider);
    const claims: Claim[] = [];
    // Its page lists what rests on the accounts' state apart until a repeat confirms it, so the count does too.
    const unsure = r.agentId === "security" ? p.filter((x) => !x.verified && !x.ruleBased) : [];
    const sure = p.filter((x) => !unsure.includes(x));
    // Failed checks a section lists apart, to review: never counted as problems, but said in the headline.
    const review = r.sections.filter((s) => s.id.endsWith("to-review")).reduce((n, s) => n + (s.table?.rows.length ?? 0), 0);
    const reviewWords = review ? `${counted(review, "failed test")} ${review === 1 ? "is" : "are"} listed under To review.` : "";
    let line: string;
    switch (r.summary.verdict) {
        case "not-run":
            line = `The ${lowerFirst(agentReportName(r.agentId))} agent has not run yet, so there are no results to act on.`;
            break;
        case "problems-found":
            line = sure.length
                ? `${counted(sure.length, "problem")} ${sure.length === 1 ? "needs" : "need"} attention${severityMix(sure)}.${unsure.length ? ` ${unsure.length} more still to be confirmed.` : ""}${reviewWords ? ` ${reviewWords}` : ""}`
                : unsure.length
                  ? `${counted(unsure.length, "possible problem")} still to be confirmed.`
                : // Nothing is a problem by itself (Test Case Generation's incomplete cases, MM-LIVE B10): never "the checks found problems".
                  "Part of the result needs a look.";
            break;
        case "incomplete":
            line = p.length
                ? `${counted(p.length, "problem")} found so far, but the run did not finish, so the result is partial.`
                : r.scope.runs.every((x) => FINISHED_WELL.has(x.status))
                  ? review
                      ? `No problem was found; ${reviewWords.charAt(0).toLowerCase()}${reviewWords.slice(1)}`
                      : checked.items.length
                        ? "No problem was found, but part of the result could not be judged."
                        : "The run finished but left nothing to report, so this is not a clean result."
                  : unfinishedHeadline(r.scope.runs, nothingTested(checked));
            break;
        default:
            line = f.length ? `${toConsider(f)}.` : "No problems found in what was checked.";
    }
    if (p.length) {
        // Said only when it changes how the count reads: a fixed rule's result needs no repeat.
        const open = unsure.length ? [] : p.filter((x) => !x.verified && !x.ruleBased);
        const ev = [...new Set(open.flatMap((x) => x.evidence))];
        const unconfirmed = open.length < p.length ? `${open.length} of them ${open.length === 1 ? "has" : "have"} not been confirmed by a repeat yet.` : p.length === 1 ? "It has not been confirmed by a repeat yet." : "None of them has been confirmed by a repeat yet.";
        if (ev.length) claims.push(claim("fact", unconfirmed, ev, "rules"));
    } else if (headline && runIds.length && !(r.sections.length === 0 && r.summary.verdict === "incomplete")) {
        // The outcome's own count line; with problems the report's own count above is the only one, so two numbers never disagree.
        claims.push(claim("fact", `${capital(headline)}.`, runIds, "rules"));
    }
    return { headline: line, verdict: r.summary.verdict, claims, author: "rules" };
}
/** A finding's severity inside a sentence, in the agent's own word. */
const levelWord = (f: ReportFinding) => (f.severityLabel ?? f.severity ?? "").toLowerCase();

/**
 * How serious the problems are, by the agent's own severity names, worst first: " (3 critical and 2 serious)"; empty when none is rated.
 */
/** "1 moderate issue to consider", "1 moderate and 2 minor issues to consider": findings below the level that fails their check, by their own severity word. */
function toConsider(f: readonly ReportFinding[]): string {
    const by = new Map<string, number>();
    for (const x of f) by.set(levelWord(x), (by.get(levelWord(x)) ?? 0) + 1);
    return `${listWords([...by].map(([word, n]) => `${n}${word ? ` ${word}` : ""}`))} ${f.length === 1 ? "issue" : "issues"} to consider`;
}

function severityMix(f: readonly ReportFinding[]): string {
    const by = new Map<string, number>();
    for (const x of [...f].sort((a, b) => (a.severity ? SEV_RANK[a.severity] : 4) - (b.severity ? SEV_RANK[b.severity] : 4)))
        if (x.severity) by.set(levelWord(x), (by.get(levelWord(x)) ?? 0) + 1);
    const rated = [...by.values()].reduce((n, k) => n + k, 0);
    if (!rated) return "";
    const unrated = f.length - rated;
    return ` (${listWords([...[...by].map(([label, n]) => `${n} ${label}`), ...(unrated ? [`${unrated} not rated`] : [])])})`;
}

/**
 * A run that did not finish and found nothing: lead with that, never with "No problems found" (RQ-FIX1). When nothing has a result
 * (`nothing`), say that nothing was tested, never "no problem was found". What the run reported is the first thing under it.
 */
function unfinishedHeadline(runs: AgentReport["scope"]["runs"], nothing: boolean): string {
    const open = runs.filter((x) => !FINISHED_WELL.has(x.status)).map((x) => x.number);
    const many = open.length > 1;
    const who = open.length ? runsLabel(open) : "The run";
    // Still going (a report opened mid-run, MM-LIVE B10): it has not failed to finish, it has not finished yet.
    if (runs.every((x) => FINISHED_WELL.has(x.status) || !ENDED.has(x.status))) return `${who} ${many ? "are" : "is"} still running: this report shows what has been saved so far.`;
    if (nothing && runs.every((x) => FINISHED_WELL.has(x.status) || ENDED.has(x.status))) return "Nothing was tested, so this report says nothing about the application.";
    return `${who} did not finish, so this is not a clean result. No problem was found before ${many ? "they" : "it"} stopped.`;
}
/** "Accessibility testing" → "accessibility testing"; "API testing" stays (an acronym). */
const lowerFirst = (s: string) => (/^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// ── guards ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The composer's own traceability check (RQ-B's assertTraceable adds its own): ids exist, refs are this agent's and these runs'. */
export function traceProblems(r: AgentReport): string[] {
    const refs = new Map(r.evidence.map((e) => [e.id, e]));
    const runs = new Set(r.scope.runs.map((x) => x.jobId));
    const out: string[] = [];
    for (const e of r.evidence) {
        if (e.jobId !== null && !runs.has(e.jobId)) out.push(`${e.id}: evidence from a run this report does not cover`);
        if (e.agentId !== null && e.agentId !== r.agentId) out.push(`${e.id}: evidence of another agent`);
    }
    const check = (c: Claim) => {
        if ((c.kind === "fact" || c.kind === "observation") && !c.evidence.length) out.push(`${c.id}: a ${c.kind} without evidence`);
        for (const e of c.evidence) if (!refs.has(e)) out.push(`${c.id}: cites ${e}, which the report does not hold`);
    };
    allClaims(r).forEach(check);
    for (const f of r.findings) for (const e of f.evidence) if (!refs.has(e)) out.push(`${f.id}: cites ${e}, which the report does not hold`);
    return out;
}

function allClaims(r: AgentReport): Claim[] {
    return [...r.summary.claims, ...r.sections.flatMap((s) => s.claims), ...r.findings.flatMap((f) => [...f.claims, ...(f.impact ? [f.impact] : []), ...(f.recommendation ? [f.recommendation] : [])]), ...r.recommendations, ...r.limitations];
}

/** Every rules-written sentence that holds stock filler ("<id>: filler: …"). */
export function rulesFiller(r: AgentReport): string[] {
    return allClaims(r)
        .filter((c) => c.author === "rules")
        .flatMap((c) => {
            const f = fillerProblems(c.text);
            return f.length ? [`${c.id}: filler: ${f.join(", ")}`] : [];
        });
}

/**
 * Drops what a problem names: a claim, a finding's evidence id, or a ref outside the scope (and then every claim citing it). Each dropped
 * claim is listed under missingEvidence with the reason, so the reader sees what could not be backed.
 */
function dropUntraceable(r: AgentReport, problems: string[]): void {
    // "<id>: <reason>": ids hold colons themselves ("req:t1:1"), so the id ends at the first ": ".
    const idOf = (p: string) => (p.includes(": ") ? p.slice(0, p.indexOf(": ")) : p).trim();
    const bad = new Set(problems.map(idOf));
    const badRefs = new Set(r.evidence.filter((e) => bad.has(e.id)).map((e) => e.id));
    r.evidence = r.evidence.filter((e) => !badRefs.has(e.id));
    const have = new Set(r.evidence.map((e) => e.id));
    const why = new Map(problems.map((p) => [idOf(p), p.slice(idOf(p).length).replace(/^\s*:\s*/, "")]));
    const keep = (c: Claim): boolean => {
        c.evidence = c.evidence.filter((e) => have.has(e));
        const ok = !bad.has(c.id) && !((c.kind === "fact" || c.kind === "observation") && !c.evidence.length);
        if (!ok) r.missingEvidence.push({ what: c.text, why: why.get(c.id) ?? "its evidence is not in this report's runs", claimIds: [c.id] });
        return ok;
    };
    r.summary.claims = r.summary.claims.filter(keep);
    for (const s of r.sections) s.claims = s.claims.filter(keep);
    r.recommendations = r.recommendations.filter(keep);
    r.limitations = r.limitations.filter(keep);
    for (const f of r.findings) {
        f.evidence = f.evidence.filter((e) => have.has(e));
        f.claims = f.claims.filter(keep);
        if (f.impact && !keep(f.impact)) f.impact = null;
        if (f.recommendation && !keep(f.recommendation)) f.recommendation = null;
    }
}

/** Dedupe and order: one copy of each claim (report-wide for recommendations and limitations), sections in reading order, ids unique. */
function tidy(r: AgentReport): void {
    // Test-runner text in a rules sentence ("Error: expect(received).toBe(expected)", "Timeout 10000ms exceeded", the repair note) is said
    // in plain words. AI and person sentences are theirs; evidence excerpts stay as recorded.
    // A shortened reason ends in "…": the sentence around it does not add a full stop after it ("…." reads as a doubled ellipsis).
    for (const c of allClaims(r)) if (c.author === "rules") c.text = notKept(plainWords(c.text, 2000)).replace(/…\.(?=\s|$)/g, "…");
    // The severity a check writes in front of its line is the finding's own: shown once, as its badge.
    for (const f of r.findings) for (const c of f.claims) if (f.severity && c.text.startsWith(`[${f.severity}] `)) c.text = c.text.slice(f.severity.length + 3);
    const seenIds = new Set<string>();
    r.sections = r.sections
        .filter((s) => !seenIds.has(s.id) && (seenIds.add(s.id), true))
        .map((s, i) => ({ s, i }))
        .sort((a, b) => (KIND_ORDER[a.s.kind] ?? 6) - (KIND_ORDER[b.s.kind] ?? 6) || a.i - b.i)
        .map(({ s }) => ({ ...s, ...(s.findings ? { findings: s.findings.filter((id) => r.findings.some((f) => f.id === id)) } : {}) }));
    // One copy of each sentence in the report's prose. The summary keeps its own (it is read alone); after it, the first place a
    // sentence comes in reading order (sections, limitations, recommendations) keeps it, and later copies are dropped. A finding's own
    // facts are deduped within that finding only: two findings can rest on the same words ("/basics: 1 element, first html") and each
    // must keep its own evidence.
    const groups = dedupeAcross([r.summary.claims, ...r.sections.map((s) => s.claims), r.limitations, r.recommendations]);
    r.summary.claims = groups[0]!;
    r.sections.forEach((s, i) => (s.claims = groups[1 + i]!));
    for (const f of r.findings) f.claims = dedupeClaims(f.claims);
    r.limitations = groups.at(-2)!;
    const recs = groups.at(-1)!;
    r.recommendations = recs.slice(0, 10);
    // A next step cut from the list goes back onto the findings it was for, so no finding is left without one.
    for (const { findingIds, ...rec } of recs.slice(10))
        for (const f of r.findings) if (findingIds?.includes(f.id) && !f.recommendation && !r.recommendations.some((c) => c.findingIds?.includes(f.id))) f.recommendation = rec;
    // A finding is listed in one section: the first that names it.
    const listed = new Set<string>();
    for (const s of r.sections) if (s.findings) s.findings = s.findings.filter((id) => !listed.has(id) && (listed.add(id), true));
    // A table with no rows (a clean run's "problems by kind") is only its headers: left out, the section's sentence says it.
    for (const s of r.sections) if (s.table && !s.table.rows.length) delete s.table;
    // A problem several runs saw is one row: rows that read the same are one, with the evidence of each.
    for (const s of r.sections) if (s.kind === "findings" && s.table) s.table = { ...s.table, rows: sameRowsOnce(s.table.rows) };
    for (const s of r.sections) if (s.kind !== "scope" && s.title === SCOPE_TITLE) s.title = `${SCOPE_TITLE}, in detail`;
    r.sections = r.sections.filter((s) => s.claims.length || s.table || s.findings?.length);
    // Every finding is in some section: one the builder left unplaced goes into a "Findings" section.
    const placed = new Set(r.sections.flatMap((s) => s.findings ?? []));
    const loose = r.findings.filter((f) => !placed.has(f.id)).map((f) => f.id);
    if (loose.length) {
        const sec: ReportSection = { id: "findings", kind: "findings", title: "Findings", claims: [], findings: loose };
        const existing = r.sections.find((s) => s.id === "findings");
        if (existing) existing.findings = [...(existing.findings ?? []), ...loose];
        else {
            const after = r.sections.findIndex((s) => (KIND_ORDER[s.kind] ?? 6) > KIND_ORDER.findings!);
            r.sections.splice(after < 0 ? r.sections.length : after, 0, sec);
        }
    }
}

type Rows = NonNullable<ReportSection["table"]>["rows"];
function sameRowsOnce(rows: Rows): Rows {
    const out = new Map<string, Rows[number]>();
    for (const row of rows) {
        const cells = Object.fromEntries(Object.entries(row.cells).map(([k, v]) => [k, typeof v === "string" ? notKept(v) : v]));
        const key = JSON.stringify(cells);
        const had = out.get(key);
        out.set(key, had ? { ...had, evidence: [...new Set([...(had.evidence ?? []), ...(row.evidence ?? [])])] } : { ...row, cells });
    }
    return [...out.values()];
}

/** The retention period's marker, said as what it means to the reader. */
const notKept = (s: string) => s.replace(/\bDetails expired\b/g, (_m, at: number) => (at === 0 || /[.:!?]\s$/.test(s.slice(0, at)) ? "The details are no longer kept" : "the details are no longer kept"));

/** The evidence list holds what the report cites, in first-cited order (an index entry nothing cites is noise). */
function keepCited(r: AgentReport): EvidenceRef[] {
    const by = new Map(r.evidence.map((e) => [e.id, e]));
    return evidenceIds(r).flatMap((id) => (by.has(id) ? [by.get(id)!] : []));
}

function textsOf(r: AgentReport): string[] {
    return [
        r.title,
        // Shown only with the scope: a report of a run that tested nothing has neither.
        r.sections.length ? r.scope.objective : "",
        r.summary.headline,
        ...allClaims(r).map((c) => c.text),
        ...r.sections.flatMap((s) => [s.title, ...(s.table ? [s.table.note ?? "", ...s.table.columns.map((c) => c.label), ...s.table.rows.flatMap((row) => Object.values(row.cells).map((v) => String(v ?? "")))] : [])]),
        ...r.findings.flatMap((f) => [f.title, f.severityBasis ?? "", f.confidenceBasis ?? "", ...f.affected, ...f.steps]),
    ];
}
