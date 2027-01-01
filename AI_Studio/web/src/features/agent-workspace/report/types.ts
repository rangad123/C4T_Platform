/**
 * The web's copy of the shared report model (src/platform/reports/agent-report.ts, types only: the web does not import server files).
 * Keep it identical to the server file's type block; tests/platform/reports/agent-report-html-unit.test.ts fails when they differ.
 */
import type { AgentId } from "../../testing-agents/testing-agents";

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
