/**
 * The shared report model (report-quality CONTRACT.md §3): one testing agent's report, built on read from that agent's own outcome data and
 * runs (reports/compose.ts composeAgentReport). Types and tiny pure helpers only, no I/O. Nothing here is stored, and nothing here changes a
 * finding's state, severity or confidence: the report reads them.
 *
 * Rules every producer keeps: a fact or observation cites at least one EvidenceRef; every EvidenceRef is this agent's (agentId) and from
 * one of scope.runs (jobId) or project-level (null); an AI-written sentence says so (author "ai").
 */
import type { AgentId } from "../testing-agents/agents.js";

export const AGENT_REPORT_VERSION = 1 as const;

/** fact: a stored result or measurement; observation: what the run saw, as recorded; hypothesis: a likely explanation (rules or AI),
 *  never stated as fact; recommendation: what to do next. */
export type ClaimKind = "fact" | "observation" | "hypothesis" | "recommendation";
/** Who wrote the sentence: code from stored data, the AI (validated), or a person (a note, a "not a bug"). */
export type Author = "rules" | "ai" | "person";

export type EvidenceKind =
    | "screenshot"
    | "trace"
    | "video"
    | "visual-diff"
    | "baseline"
    | "evidence-package" // artifacts rows
    | "request"
    | "response"
    | "console"
    | "step"
    | "metric"
    | "axe-rule"
    | "check" // recorded facts
    | "test"
    | "finding"
    | "requirement"
    | "page" // things in AI Studio
    | "run"; // one run of this agent ("run:<jobId>"): run-level facts such as "run 2 stopped early"

export interface EvidenceRef {
    /** Unique in the report, stable for the same inputs ("art:<artifactId>", "req:<testId>:<n>", "finding:<id>", …). */
    id: string;
    kind: EvidenceKind;
    /** The run it comes from; null only for project-level things (a requirement, a page of the model). Must be one of scope.runs. */
    jobId: string | null;
    /** The agent whose run it is; must equal the report's agentId (never another agent's). */
    agentId: AgentId | null;
    /** Plain words: "Screenshot of /cart at 375 px, run 3". */
    label: string;
    /** GET /api/artifacts/:id (web only; exports never embed screenshots). */
    artifactId?: string;
    testId?: string;
    findingId?: string;
    /** In-product link (hash route), when there is a page for it. */
    href?: string;
    /** A short, masked excerpt (request line, status, metric value, axe target). Already redacted (redactText / maskForTracker). */
    excerpt?: string;
}

export interface Claim {
    id: string;
    kind: ClaimKind;
    text: string;
    /** EvidenceRef ids. Required (≥1) for fact and observation; a hypothesis cites what it rests on; a recommendation may cite none. */
    evidence: string[];
    author: Author;
    /** Why this holds or how sure: "3 of 3 attempts failed the same way", "the rules left the class open". */
    basis?: string;
    /** A recommendation's findings (ReportFinding ids) it is the next step for; the web links a finding to its step by these. */
    findingIds?: string[];
}

export type Severity = "critical" | "high" | "medium" | "low";
export type Confidence = "high" | "medium" | "low";

export interface ReportFinding {
    /** The candidate finding id when there is one, else "check:<testId>". */
    id: string;
    title: string;
    severity: Severity | null;
    /** The agent's own name for the severity when it has one (axe's "serious" for high), shown in place of the severity's name. */
    severityLabel?: string;
    severityBasis: string | null;
    /** Who or what is affected and how much it matters, in plain words (a Claim of kind observation/hypothesis). */
    impact: Claim | null;
    confidence: Confidence | null;
    confidenceBasis: string | null;
    /** Verified = VERIFIED_STATES (agent-outcomes/security.ts); never raised by the report layer. */
    verified: boolean;
    /** A fixed-rule result (a header or exposed-file check, an axe rule): a fact as it stands, so it needs no replay and is never counted
     *  or labelled "not verified". */
    ruleBased?: boolean;
    /** Below the level that fails its check (an axe "moderate" issue under the "serious" threshold): listed as one to consider, never
     *  counted as a problem. */
    toConsider?: boolean;
    /** Lifecycle STATE_LABEL, e.g. "Confirmed", "Reproduced". */
    stateLabel: string | null;
    /** Pages, endpoints, elements, viewports affected. */
    affected: string[];
    /** What happened, why it matters, what the evidence indicates: facts, observations, hypotheses. */
    claims: Claim[];
    recommendation: Claim | null;
    reproduction: { same: number; of: number } | null;
    steps: string[];
    /** EvidenceRef ids. */
    evidence: string[];
    testId?: string;
    /** Every test this finding covers, when it is one problem several tests saw (the same slow part on two pages): none is added back as a
     *  finding of its own. Cite the evidence of each. */
    testIds?: string[];
    findingId?: string;
    /** The 13-field report for this finding when it has one (issues/content.ts), reused as is. */
    fields?: Record<string, string[]>;
}

export interface ReportTable {
    columns: Array<{ key: string; label: string; align?: "left" | "right" }>;
    rows: Array<{ cells: Record<string, string | number | null>; evidence?: string[]; tone?: "ok" | "bad" | "warn" | "mute" }>;
    note?: string;
}

export type SectionKind = "summary" | "scope" | "method" | "coverage" | "results" | "findings" | "analysis" | "recommendations" | "limitations" | "glossary" | "appendix" | "custom";

export interface ReportSection {
    /** Stable id ("coverage", "api-endpoints", "a11y-rules"); the web anchors on it. */
    id: string;
    kind: SectionKind;
    title: string;
    claims: Claim[];
    table?: ReportTable;
    /** ReportFinding ids shown in this section, in order. */
    findings?: string[];
}

export type Verdict = "problems-found" | "no-problems-found" | "incomplete" | "not-run";

export interface AgentReport {
    version: typeof AGENT_REPORT_VERSION;
    agentId: AgentId;
    /** "Shop: API testing report, run 3" (meaningful, not "Report"). */
    title: string;
    /** ISO. */
    generatedAt: string;
    scope: {
        projectName: string;
        application: string | null;
        /** The runs this report covers (this agent's only). One entry for a run's report. */
        runs: Array<{ jobId: string; number: number; status: string; startedAt: string }>;
        single: boolean;
        /** What the agent set out to do in these runs, in one or two plain sentences. */
        objective: string;
    };
    summary: {
        /** One sentence a non-technical reader acts on. */
        headline: string;
        verdict: Verdict;
        /** At most one line the problem list cannot say itself (how many are not confirmed yet; a clean run's counts). */
        claims: Claim[];
        /** Always "rules" today. */
        author: Author;
    };
    /** Key numbers (also the old headline's counts), for the scorer and the card. */
    metrics: Record<string, number>;
    /** Agent-specific order (RQ-D); the composer adds summary/limitations/glossary. */
    sections: ReportSection[];
    /** De-duplicated, most important first. */
    findings: ReportFinding[];
    /** Prioritised, each traceable to findings or evidence. */
    recommendations: Claim[];
    /** What was not covered or could not be checked, specific to these runs. */
    limitations: Claim[];
    missingEvidence: Array<{ what: string; why: string; claimIds?: string[] }>;
    evidence: EvidenceRef[];
    /** Terms explained for non-technical readers, only those the report uses. */
    glossary: Array<{ term: string; meaning: string }>;
}

/** A claim; its id is stable for the same kind, text and evidence (so the same inputs give the same report). */
export function claim(kind: ClaimKind, text: string, evidence: string[] = [], author: Author = "rules", basis?: string): Claim {
    return { id: `c:${hash(`${kind}|${text}|${evidence.join(",")}`)}`, kind, text, evidence: [...evidence], author, ...(basis ? { basis } : {}) };
}

/** Every EvidenceRef id a report cites, from its summary, sections, findings, recommendations and limitations (each once, in order). */
export function evidenceIds(r: Pick<AgentReport, "summary" | "sections" | "findings" | "recommendations" | "limitations">): string[] {
    const out = new Set<string>();
    const add = (c: Claim | null | undefined) => c?.evidence.forEach((e) => out.add(e));
    r.summary.claims.forEach(add);
    for (const s of r.sections) {
        s.claims.forEach(add);
        s.table?.rows.forEach((row) => row.evidence?.forEach((e) => out.add(e)));
    }
    for (const f of r.findings) {
        f.claims.forEach(add);
        add(f.impact);
        add(f.recommendation);
        f.evidence.forEach((e) => out.add(e));
    }
    r.recommendations.forEach(add);
    r.limitations.forEach(add);
    return [...out];
}

/** Most severe first; a finding with no severity sorts after all of them (4). */
export const SEV_RANK: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/** A short, stable hash (FNV-1a, base 36): ids only, never security. */
export function hash(s: string): string {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
    return (h >>> 0).toString(36);
}
