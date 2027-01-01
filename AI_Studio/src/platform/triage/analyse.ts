/**
 * One bug's triage, start to end, with no database: the run (run.ts) loads the rows, calls analyseBug and stores what comes back.
 *
 *   1. extract the facts (profile); 2. score them against the project's other bugs, keep the top five; 3. when the duplicates option is
 *   on, let the AI compare the candidates and raise pairs (it never makes "exact"); 4. AI recommendations of the kinds whose option is
 *   on; 5. the priority model sets severity and priority (a value a person set wins); 6. when the assignment option is on, suggest the
 *   member who fixed most bugs of the same category (nobody without history).
 *
 * `llm` null means AI is unusable: the result is the system part only. An AI answer that cannot be used twice throws
 * TriageAiAnswerError; transport and key errors are thrown as the LlmClient threw them (the run tells them apart).
 */
import type { LlmClient } from "../../engine/llm/provider.js";
import { mergeAiVerdicts } from "./ai-merge.js";
import { analyseWithAi, compareWithAi, TriageAiAnswerError, type AiAnalysis, type AiKind } from "./ai.js";
import type { AiInput, AiReport, EvidenceRef } from "./evidence.js";
import { extractFacts, type ReportFacts, type TriageBugText } from "./extract.js";
import { CONTEXT_MAX, CONTEXT_TEXT_MAX } from "./history-constants.js";
import type { LiveStep } from "./live.js";
import { AI_CRITICAL_CONFIDENCE, AI_MIN_CONFIDENCE, assessPriority } from "./priority.js";
import { compareVerdicts, scoreDeterministic, stepsFingerprint, type MatchFacts, type MatchSignalName, type Verdict } from "./score.js";
import { closest } from "./similar.js";
import { bugRef, type BugStatus, type Category, type MatchKind, type Person, type Priority, type RecommendationKind, type Severity, type TriageOption, type TriageSettings } from "./types.js";

/** A triage_bugs row as analysis reads it. */
export interface TriageBugInput extends TriageBugText {
    number: number;
    category: Category | null;
    severity: Severity | null;
    priority: Priority | null;
    status: BugStatus;
    rootCause: string | null;
    duplicateOf: string | null;
    createdAt: string;
}

/** One earlier bug of the project and who it was assigned to (for the assignee suggestion). */
export interface MemberHistory {
    assigneeId: string;
    category: Category | null;
    status: BugStatus;
}

export interface AnalyseInput {
    bug: TriageBugInput;
    /** The project's other bugs (not duplicates). */
    others: TriageBugInput[];
    /** Project members: the only people an assignee can be. */
    members: Person[];
    history: MemberHistory[];
    settings: TriageSettings;
    llm: LlmClient | null;
    /** Fields a person set on this bug; those values win over the engine and the AI. */
    personSet?: { category?: boolean; severity?: boolean; priority?: boolean };
    /** Times this bug came back (reopened or returned after a fix). */
    recurrenceCount?: number;
    /** Bugs a person said are not this bug's duplicate: never offered again. */
    rejected?: ReadonlySet<string>;
    /** Told the matches once the duplicate check is done, before the AI analysis that may still fail (the run keeps them then). */
    onMatches?: (matches: AnalysedMatch[]) => void;
    /** Told as the AI comparison and the AI analysis start, and when the comparison's answer could not be used (the run shows them). */
    onStep?: (step: LiveStep) => void;
    onCompareFailed?: (e: TriageAiAnswerError) => void;
}

export interface AnalysedMatch {
    candidateId: string;
    kind: MatchKind;
    method: "system" | "ai";
    confidence: number;
    signals: string[];
    explanation: string;
}

export interface AnalysedRecommendation {
    kind: RecommendationKind;
    /** The CONTRACT value of that kind. */
    value: Record<string, unknown>;
    rationale: string | null;
    evidence: EvidenceRef[];
    confidence: number | null;
    /** The model and prompt version when the AI took part; null for a system-only recommendation. */
    model: string | null;
    promptVersion: string | null;
}

export interface AnalyseResult {
    profile: ReportFacts;
    matches: AnalysedMatch[];
    /** Bugs the AI called a different defect, dropping the rule's related pair (ai-merge.ts): the run drops that pair whichever bug proposed it. */
    differentDefects?: string[];
    recommendations: AnalysedRecommendation[];
    /** Null when that part's option is off. */
    severity: Severity | null;
    priority: Priority | null;
    category: Category | null;
    rootCause: string | null;
    aiConfidence: number | null;
}

/** How many matches a bug keeps. */
export const MATCHES_KEPT = 5;
/** Extra close bugs (no shared facts) the AI may compare. */
export const AI_POOL = 10;
/** The most data one AI call is sent. */
export const MAX_INPUT_CHARS = 60_000;
const TEXT_MAX = 4000;
const DONE_FIXED: readonly BugStatus[] = ["fixed", "verified", "closed"];

/** The AI kinds each Triage option asks for. */
const KINDS_OF: Partial<Record<TriageOption, AiKind[]>> = {
    description: ["summary", "missing_info", "impact"],
    category: ["classification"],
    severity: ["severity"],
    priority: ["priority"],
    rootCause: ["root_cause", "investigation"],
};

const SIGNAL_LABEL: Record<MatchSignalName, string> = {
    errorSignature: "Same error",
    endpoint: "Same endpoint",
    stack: "Same stack trace",
    url: "Same page",
    steps: "Same steps",
    component: "Same component",
    relationship: "Marked duplicate",
    semantic: "AI",
};
const CATEGORY_LABEL: Record<Category, string> = {
    crash: "crash",
    app_freeze: "app freeze",
    functional: "functional",
    ui: "UI",
    ux: "UX",
    security: "security",
    performance: "performance",
    other: "other",
};

/** What the matcher compares for one bug (crossproject.ts uses it too). */
export function matchFactsOf(bug: TriageBugInput, profile = extractFacts(bug)): MatchFacts {
    return {
        bugId: bug.id,
        errorSignature: profile.errorSignature,
        urls: profile.urls,
        endpoints: profile.endpoints,
        stackFrames: profile.stackFrames,
        components: profile.components,
        stepsKey: stepsFingerprint(bug.steps),
        duplicateOfId: bug.duplicateOf,
    };
}

// A run compares every bug it analyses with all the others (the same objects each time): their facts are read once, not once per bug.
const factsSeen = new WeakMap<TriageBugInput, MatchFacts>();
function factsOfOther(bug: TriageBugInput): MatchFacts {
    let f = factsSeen.get(bug);
    if (!f) factsSeen.set(bug, (f = matchFactsOf(bug)));
    return f;
}

const cap =(s: string | null, n = TEXT_MAX) => (s && s.length > n ? s.slice(0, n - 3) + "..." : s);

/** `short`: a candidate of the duplicate check, cut to what tells two reports apart, so more candidates fit in one call. */
function aiReport(bug: TriageBugInput, profile: ReportFacts, short = false): AiReport {
    const n = short ? 600 : TEXT_MAX;
    return {
        bugId: bug.id,
        reference: bugRef(bug.number),
        title: cap(bug.title)!,
        description: cap(bug.description, short ? 300 : TEXT_MAX),
        stepsToReproduce: cap(short ? (bug.steps?.split("\n").slice(0, 5).join("\n") ?? null) : bug.steps, n),
        expectedResult: cap(bug.expected, short ? 200 : TEXT_MAX),
        actualResult: cap(bug.actual, n),
        environment: cap(bug.environment, short ? 200 : TEXT_MAX),
        featureName: cap(bug.area, 200),
        severity: bug.severity,
        category: bug.category,
        status: bug.status,
        profile,
    };
}

/**
 * Earlier fixed bugs of the same category or area with a root cause, newest first: context for the AI, never a reason to rate this one
 * lower. `others` carry only root causes a person wrote or accepted (run.ts).
 */
function historyOf(bug: TriageBugInput, others: TriageBugInput[]): AiInput["history"] {
    const area = bug.area?.trim().toLowerCase();
    const issues = others
        .filter((o) => o.rootCause && DONE_FIXED.includes(o.status))
        .filter((o) => (bug.category && o.category === bug.category) || (area && o.area?.trim().toLowerCase() === area))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, CONTEXT_MAX)
        .map((o) => ({
            id: o.id,
            reference: bugRef(o.number),
            title: cap(o.title, 300)!,
            status: o.status,
            rootCause: cap(o.rootCause, CONTEXT_TEXT_MAX),
            component: o.area,
        }));
    return issues.length ? { issues } : undefined;
}

/** The kept matches, strongest first, independent ones (a related pair the AI dropped) included. */
async function matchesOf(input: AnalyseInput, profile: ReportFacts): Promise<Verdict[]> {
    const { bug, llm } = input;
    const others = input.rejected?.size ? input.others.filter((o) => !input.rejected!.has(o.id)) : input.others;
    const facts = matchFactsOf(bug, profile);
    const scored = others
        .map((o) => scoreDeterministic(facts, factsOfOther(o)))
        .filter((v): v is Verdict => v !== null)
        .sort(compareVerdicts)
        .slice(0, MATCHES_KEPT);
    if (!llm) return scored;

    // Exact ones are settled by facts; the closest bugs with no shared facts are added so the AI can spot the same defect in other words.
    const offered = scored.filter((v) => v.kind !== "exact");
    const seen = new Set(scored.map((v) => v.candidateBugId));
    const recent = others.filter((o) => o.id !== bug.id && !seen.has(o.id)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const o of await closest(bug, recent, AI_POOL)) {
        offered.push({ candidateBugId: o.id, kind: "independent", method: "system", confidence: 0, signals: [], explanation: "" });
    }
    if (offered.length === 0) return scored;

    const byId = new Map(others.map((o) => [o.id, o]));
    const report: AiInput = { reports: [aiReport(bug, profile)] };
    const candidates: AiInput[] = [];
    let size = JSON.stringify({ report, candidates: [] }).length;
    for (const v of offered) {
        const other = byId.get(v.candidateBugId)!;
        const c: AiInput = { reports: [aiReport(other, extractFacts(other), true)] };
        const next = JSON.stringify(c).length + 1;
        if (size + next > MAX_INPUT_CHARS) break; // strongest first; the rest are left out
        size += next;
        candidates.push(c);
    }
    const shown = offered.slice(0, candidates.length);
    let raised: Verdict[] = [];
    input.onStep?.("comparing");
    try {
        raised = mergeAiVerdicts(shown, await compareWithAi(llm, report, candidates));
    } catch (e) {
        if (!(e instanceof TriageAiAnswerError)) throw e;
        // An unusable comparison leaves the system matches standing.
        input.onCompareFailed?.(e);
    }
    const merged = new Map(scored.map((v) => [v.candidateBugId, v]));
    for (const v of raised) merged.set(v.candidateBugId, v);
    const all = [...merged.values()].sort(compareVerdicts);
    // A dropped pair sorts last: it stays in the answer though five others are kept.
    return [...all.filter((v) => v.kind !== "independent").slice(0, MATCHES_KEPT), ...all.filter((v) => v.kind === "independent")];
}

const matchOf = (v: Verdict): AnalysedMatch => ({
    candidateId: v.candidateBugId,
    kind: v.kind,
    method: v.method,
    confidence: v.confidence,
    signals: v.signals.map((s) => `${SIGNAL_LABEL[s.signal]}: ${s.detail}`),
    explanation: v.explanation,
});

function suggestAssignee(input: AnalyseInput, category: Category | null): (Person & { reason: string }) | null {
    if (!category) return null;
    const counts = new Map<string, number>();
    for (const h of input.history) {
        if (h.category === category && DONE_FIXED.includes(h.status)) counts.set(h.assigneeId, (counts.get(h.assigneeId) ?? 0) + 1);
    }
    let best: Person | null = null;
    let most = 0;
    for (const m of input.members) {
        const n = counts.get(m.id) ?? 0;
        if (n > most) [best, most] = [m, n];
    }
    if (!best) return null;
    return { ...best, reason: `Fixed ${most} earlier ${CATEGORY_LABEL[category]} ${most === 1 ? "bug" : "bugs"} in this project.` };
}

export async function analyseBug(input: AnalyseInput): Promise<AnalyseResult> {
    const { bug, others, settings, llm } = input;
    const on = settings.options;
    const set = input.personSet ?? {};
    const profile = extractFacts(bug);

    const verdicts = on.duplicates ? await matchesOf(input, profile) : [];
    const matches = verdicts.filter((v) => v.kind !== "independent").map(matchOf);
    if (on.duplicates) input.onMatches?.(matches);

    const kinds = (Object.keys(KINDS_OF) as TriageOption[]).filter((o) => on[o]).flatMap((o) => KINDS_OF[o]!);
    let ai: { model: string; promptVersion: string; items: AiAnalysis } | null = null;
    if (llm && kinds.length) {
        const history = historyOf(bug, others);
        input.onStep?.("analysing");
        ai = await analyseWithAi(llm, { reports: [aiReport(bug, profile)], ...(history && { history }) }, kinds);
    }
    const items = ai?.items ?? {};

    const assessment = assessPriority({
        bugId: bug.id,
        severity: bug.severity,
        category: bug.category,
        missingInfo: profile.missingInfo,
        recurrenceCount: input.recurrenceCount ?? 0,
        aiFlags: items.impact && items.impact.confidence >= AI_CRITICAL_CONFIDENCE ? (items.impact.value.flags ?? []).map((f) => ({ flag: f.flag, evidence: [f.evidence] })) : [],
        aiSeverity: items.severity ? { severity: items.severity.value.severity, confidence: items.severity.confidence } : null,
        aiPriority: items.priority ? { priority: items.priority.value.priority, confidence: items.priority.confidence } : null,
        aiCategory: items.classification ? { category: items.classification.value.category, confidence: items.classification.confidence } : null,
        aiConfidences: Object.values(items).map((i) => i.confidence),
        human: { severity: set.severity ? bug.severity : null, priority: set.priority ? bug.priority : null, category: set.category ? bug.category : null },
    });

    const recs: AnalysedRecommendation[] = [];
    const fromAi = (kind: AiKind, value: Record<string, unknown>) => {
        const item = items[kind];
        if (item)
            recs.push({
                kind,
                value,
                rationale: item.rationale,
                evidence: [...item.evidence],
                confidence: item.confidence,
                model: ai!.model,
                promptVersion: ai!.promptVersion,
            });
    };
    const aiTag = ai ? { model: ai.model, promptVersion: ai.promptVersion } : { model: null, promptVersion: null };
    fromAi("summary", items.summary?.value ?? {});
    fromAi("missing_info", items.missing_info?.value ?? {});
    if (items.impact) {
        const { text, areas, roles, flags } = items.impact.value;
        fromAi("impact", { text, areas, ...(roles && { roles: roles.map((r) => r.role) }), ...(flags && { flags: flags.map((f) => f.flag.toLowerCase()) }) });
        recs.at(-1)!.evidence.push(...(roles ?? []).map((r) => r.evidence), ...(flags ?? []).map((f) => f.evidence));
    }
    fromAi("classification", items.classification?.value ?? {});
    // The card shows one confidence: the AI's own when its view gave the value, else the model's (report completeness and the AI's mean).
    const sure = (ai: { confidence: number } | undefined, same: boolean) => (ai && same && ai.confidence >= AI_MIN_CONFIDENCE ? ai.confidence : assessment.confidence.value);
    if (on.severity) {
        recs.push({
            kind: "severity",
            value: { severity: assessment.recommended.severity },
            rationale: assessment.severityReasons.join(" "),
            evidence: [...(assessment.factors[0]?.evidence ?? []), ...(items.severity?.evidence ?? [])],
            confidence: sure(items.severity, items.severity?.value.severity === assessment.recommended.severity),
            ...(items.severity?.value.severity === assessment.recommended.severity ? aiTag : { model: null, promptVersion: null }),
        });
    }
    if (on.priority) {
        recs.push({
            kind: "priority",
            value: { priority: assessment.recommended.priority, factors: assessment.factors.map((f) => f.sentence) },
            rationale: [...assessment.priorityReasons, ...(items.priority ? [`The AI said: ${items.priority.rationale}`] : [])].join(" "),
            evidence: [...assessment.factors.flatMap((f) => f.evidence), ...(items.priority?.evidence ?? [])],
            confidence: sure(items.priority, items.priority?.value.priority === assessment.recommended.priority),
            ...(items.priority?.value.priority === assessment.recommended.priority ? aiTag : { model: null, promptVersion: null }),
        });
    }
    fromAi("root_cause", items.root_cause?.value ?? {});
    fromAi("investigation", items.investigation?.value ?? {});

    const category = on.category ? assessment.effective.category : null;
    const suggestedAssignee = on.assignment ? suggestAssignee(input, category ?? bug.category) : null;
    if (suggestedAssignee) {
        const { id, name, reason } = suggestedAssignee;
        recs.push({
            kind: "assignee",
            value: { userId: id, name, reason },
            rationale: reason,
            evidence: [],
            confidence: null,
            model: null,
            promptVersion: null,
        });
    }

    return {
        profile,
        matches,
        differentDefects: verdicts.filter((v) => v.kind === "independent").map((v) => v.candidateBugId),
        recommendations: recs,
        severity: on.severity ? assessment.effective.severity : null,
        priority: on.priority ? assessment.effective.priority : null,
        category,
        rootCause: on.rootCause ? (items.root_cause?.value.hypothesis ?? null) : null,
        aiConfidence: assessment.confidence.value,
    };
}
