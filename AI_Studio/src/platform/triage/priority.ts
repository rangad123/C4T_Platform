/**
 * The prioritisation model (port of Crowd4Test's triage priority/model.ts) for one bug. This file is the single place the weights are
 * set; there is no setting. Pure: the same facts always give the same assessment.
 *
 * Crowd4Test weighs an issue of several reports with linked test executions; a Bug Triage bug is one report with no executions, no
 * attachments and no reproducibility field, so the reach, execution, evidence and reproducibility weights have nothing to read and
 * are left out. Two changes from Crowd4Test: financial loss counts like data loss, and blocking or crashing raises the filed severity
 * to High but never lowers a filed Critical.
 */
import type { EvidenceRef } from "./evidence.js";
import type { ImpactFlag } from "./ai.js";
import type { MissingInfoCode } from "./extract.js";
import type { Category, Priority, Severity } from "./types.js";

// ─── Weights ─────────────────────────────────────────────────────────────────

export const SEVERITY_BASE: Record<Severity, number> = { critical: 60, high: 40, medium: 20, low: 5 };
export const BLOCKAGE_POINTS = 15;
export const HISTORY_RETURN_POINTS = 10;
export const WORKAROUND_POINTS = -10;

/** Bands: P0 at 75 or more, P1 at 50, P2 at 25, else P3. */
export const BANDS: { min: number; priority: Priority }[] = [
    { min: 75, priority: "P0" },
    { min: 50, priority: "P1" },
    { min: 25, priority: "P2" },
];

/** The AI's severity, priority and category count only at this confidence or above. */
export const AI_MIN_CONFIDENCE = 50;
/** An AI impact flag, or an AI security label, makes a bug Critical only at this confidence or above (owner). */
export const AI_CRITICAL_CONFIDENCE = 80;

/** Where the confidence starts when the AI said nothing. */
export const CONFIDENCE_START = 50;
export const CONFIDENCE_MISSING_EACH = -10;

// ─── Facts ───────────────────────────────────────────────────────────────────

export interface PriorityFacts {
    bugId: string;
    /** What the bug was filed or imported with. */
    severity: Severity | null;
    category: Category | null;
    missingInfo: MissingInfoCode[];
    /** Times the bug came back (reopened or returned after a fix). */
    recurrenceCount: number;
    /** The verified flags of the AI's impact item. */
    aiFlags: { flag: ImpactFlag; evidence: EvidenceRef[] }[];
    aiSeverity: { severity: Severity; confidence: number } | null;
    aiPriority: { priority: Priority; confidence: number } | null;
    aiCategory: { category: Category; confidence: number } | null;
    /** Confidences of the AI recommendations: the assessment's own confidence starts at their mean. */
    aiConfidences: number[];
    /** Values a person set; they always win. */
    human: { severity: Severity | null; priority: Priority | null; category: Category | null };
}

export interface PriorityFactor {
    code: string;
    sentence: string;
    points: number;
    source: "report" | "ai" | "history";
    evidence: EvidenceRef[];
}

export interface PriorityAssessment {
    recommended: { severity: Severity; priority: Priority; score: number };
    confidence: { value: number; reasons: string[] };
    /** Points add up exactly to recommended.score; every factor with points names them in its sentence. */
    factors: PriorityFactor[];
    severityReasons: string[];
    /** What the priority model suggests (in plain words, no points), then what moved the priority from there. */
    priorityReasons: string[];
    /** The AI's classification when confident, else the bug's own category; null when neither exists. */
    category: Category | null;
    effective: { severity: Severity; priority: Priority; category: Category | null; source: "human" | "engine" };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

const SEVERITY_RANK: Record<Severity, number> = { critical: 3, high: 2, medium: 1, low: 0 };
const PRIORITY_RANK: Record<Priority, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };
const SEVERITY_LABEL: Record<Severity, string> = { critical: "Critical", high: "High", medium: "Medium", low: "Low" };

export function bandOf(score: number): Priority {
    for (const b of BANDS) if (score >= b.min) return b.priority;
    return "P3";
}

const bugRef = (bugId: string, field: string): EvidenceRef => ({ type: "bug", id: bugId, field });
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const flagOf = (f: PriorityFacts, flag: ImpactFlag) => f.aiFlags.find((x) => x.flag === flag) ?? null;
const pts = (n: number) => `${n} ${Math.abs(n) === 1 ? "point" : "points"}`;
/** What each factor beyond the severity adds to the priority, in the reason's words. */
const BASIS_WORDS: Record<string, string> = { WORKFLOW_BLOCKED: "the blocked workflow", HISTORY_RETURNED: "its return after a fix", WORKAROUND: "the workaround" };

// ─── Severity ────────────────────────────────────────────────────────────────

const LOCK_WORDS = {
    security: { severity: "the security risk keeps it Critical", priority: "A security risk keeps it at P1 or above." },
    dataLoss: { severity: "data loss keeps it Critical", priority: "Data loss keeps it at P1 or above." },
    money: { severity: "financial loss keeps it Critical", priority: "Financial loss keeps it at P1 or above." },
};

function severityOf(f: PriorityFacts) {
    const reasons: string[] = [];
    const securityFlag = flagOf(f, "SECURITY");
    const dataLossFlag = flagOf(f, "DATA_LOSS");
    const moneyFlag = flagOf(f, "FINANCIAL_LOSS");
    const blockFlag = flagOf(f, "BLOCKS_WORKFLOW");
    // The filed category; when the bug has none, the AI's confident classification.
    const category = f.category ?? confidentAiCategory(f);
    const filedAs = f.category ? "filed as" : "classified by the AI as";
    const filedSecurity = f.category ? f.category === "security" : category === "security" && f.aiCategory!.confidence >= AI_CRITICAL_CONFIDENCE;
    const crash = category === "crash" || category === "app_freeze";
    const security = filedSecurity || securityFlag !== null;
    const blocks = blockFlag !== null;
    // What keeps this bug Critical and at least P1 whatever the AI says (the card's words for each); null when nothing does.
    const lock = security ? LOCK_WORDS.security : dataLossFlag ? LOCK_WORDS.dataLoss : moneyFlag ? LOCK_WORDS.money : null;

    let rule: Severity;
    let ruleEvidence: EvidenceRef[] = [];
    // Where the rule's severity came from, for the priority's first line: the report, the AI's classification, or nothing stated.
    const byCategory = f.category ? "report" : "ai";
    let ruleFrom: "report" | "ai" | "none" = "report";
    if (lock || (crash && blocks)) {
        rule = "critical";
        if (filedSecurity) {
            reasons.push(`Critical: ${filedAs} a security defect.`);
            ruleEvidence = [bugRef(f.bugId, "category")];
            ruleFrom = byCategory;
        } else if (securityFlag) {
            reasons.push("Critical: a security risk is quoted from the report.");
            ruleEvidence = securityFlag.evidence;
        } else if (dataLossFlag) {
            reasons.push("Critical: data loss is quoted from the report.");
            ruleEvidence = dataLossFlag.evidence;
        } else if (moneyFlag) {
            reasons.push("Critical: financial loss is quoted from the report.");
            ruleEvidence = moneyFlag.evidence;
        } else {
            reasons.push("Critical: the app crashes or freezes and this blocks the workflow.");
            ruleEvidence = [bugRef(f.bugId, "category")];
            ruleFrom = byCategory;
        }
    } else if ((blocks || crash) && f.severity !== "critical") {
        // Raises to High; a bug filed Critical keeps the filed severity below.
        rule = "high";
        if (blockFlag) {
            reasons.push("High: the report says it blocks the workflow.");
            ruleEvidence = blockFlag.evidence;
        } else {
            reasons.push(`High: ${filedAs} a crash or freeze.`);
            ruleEvidence = [bugRef(f.bugId, "category")];
            ruleFrom = byCategory;
        }
    } else if ((category === "ui" || category === "ux") && f.severity !== "high" && f.severity !== "critical") {
        rule = "low";
        reasons.push("Low: a UI or UX defect the reporter did not rate High or Critical.");
        ruleEvidence = [bugRef(f.bugId, "category")];
        ruleFrom = byCategory;
    } else if (f.severity) {
        rule = f.severity;
        reasons.push(`${SEVERITY_LABEL[rule]}: the severity the bug was filed with.`);
        ruleEvidence = [bugRef(f.bugId, "severity")];
    } else {
        rule = "medium";
        reasons.push("Medium: the bug states no severity.");
        ruleFrom = "none";
    }

    let severity = rule;
    const ai = f.aiSeverity;
    if (ai && ai.confidence >= AI_MIN_CONFIDENCE && ai.severity !== rule) {
        const lowers = SEVERITY_RANK[ai.severity] < SEVERITY_RANK[rule];
        if (!(lowers && lock)) {
            severity = ai.severity;
            reasons.push(`${lowers ? "Lowered" : "Raised"} to ${SEVERITY_LABEL[severity]} by the AI (${ai.confidence}%).`);
        }
    }
    return { rule, severity, reasons, ruleEvidence, ruleFrom, blocks, lock };
}

// ─── Assessment ──────────────────────────────────────────────────────────────

/** Severity, priority and confidence for one bug, each with its reasons. The factor points add up exactly to `score`. */
export function assessPriority(f: PriorityFacts): PriorityAssessment {
    const sev = severityOf(f);
    const factors: PriorityFactor[] = [];
    const add = (x: PriorityFactor) => factors.push(x);

    add({
        code: "SEVERITY_BASE",
        sentence: `Severity ${SEVERITY_LABEL[sev.rule]} ${{ report: "from the report", ai: "from the AI's classification", none: "as the bug states none" }[sev.ruleFrom]}: ${pts(SEVERITY_BASE[sev.rule])}.`,
        points: SEVERITY_BASE[sev.rule],
        source: sev.ruleFrom === "ai" ? "ai" : "report",
        evidence: sev.ruleEvidence,
    });

    // The model's own severity: one line; it carries points only when it moved severity.
    if (f.aiSeverity) {
        const moved = sev.severity !== sev.rule;
        const points = moved ? SEVERITY_BASE[sev.severity] - SEVERITY_BASE[sev.rule] : 0;
        const effect = moved
            ? `severity becomes ${SEVERITY_LABEL[sev.severity]}`
            : f.aiSeverity.confidence < AI_MIN_CONFIDENCE
              ? `below ${AI_MIN_CONFIDENCE}% confidence, so it changes nothing`
              : f.aiSeverity.severity === sev.rule
                ? "it agrees with the report"
                : sev.lock!.severity;
        add({
            code: "AI_VIEW",
            sentence: `The AI's view: ${SEVERITY_LABEL[f.aiSeverity.severity]}, ${f.aiSeverity.confidence}%; ${effect}: ${pts(points)}.`,
            points,
            source: "ai",
            evidence: [],
        });
    }

    const blockFlag = flagOf(f, "BLOCKS_WORKFLOW");
    if (blockFlag) add({ code: "WORKFLOW_BLOCKED", sentence: `Blocks the workflow: ${pts(BLOCKAGE_POINTS)}.`, points: BLOCKAGE_POINTS, source: "ai", evidence: blockFlag.evidence });

    if (f.recurrenceCount > 0) {
        add({
            code: "HISTORY_RETURNED",
            sentence: `Came back (reopened or returned after a fix) ${plural(f.recurrenceCount, "time")}: ${pts(HISTORY_RETURN_POINTS)}.`,
            points: HISTORY_RETURN_POINTS,
            source: "history",
            evidence: [],
        });
    }

    const workaround = flagOf(f, "WORKAROUND");
    if (workaround && sev.severity !== "critical") {
        add({
            code: "WORKAROUND",
            sentence: `A workaround is quoted from the report: ${pts(WORKAROUND_POINTS)}.`,
            points: WORKAROUND_POINTS,
            source: "ai",
            evidence: workaround.evidence,
        });
    }

    const score = factors.reduce((s, x) => s + x.points, 0);
    const banded = bandOf(score);
    // Plain words for what the points came from (the card lists the factors with their points).
    const basis = ["the severity", ...factors.flatMap((x) => BASIS_WORDS[x.code] ?? [])];
    const priorityReasons = [`The priority model suggests ${banded} from ${basis.length > 1 ? `${basis.slice(0, -1).join(", ")} and ${basis.at(-1)}` : basis[0]}.`];
    // The two overrides set the priority instead of adding points, so they are reasons, not factors (the card shows both lists).
    const aiP = f.aiPriority;
    const overridden = (p: Priority, reasons?: string[]): Priority => {
        if (aiP && aiP.confidence >= AI_MIN_CONFIDENCE && aiP.priority !== p) {
            p = aiP.priority;
            reasons?.push(`The AI's view (${aiP.confidence}%) makes it ${p}.`);
        }
        if (sev.lock && PRIORITY_RANK[p] > PRIORITY_RANK.P1) {
            p = "P1";
            reasons?.push(sev.lock.priority);
        }
        return p;
    };
    const priority = overridden(banded, priorityReasons);
    // A severity a person set wins over the AI's view of it, so that view does not move the priority either: it follows the rules' severity
    // (the card still suggests what the AI's view would give).
    const extra = (s: Severity) => (blockFlag ? BLOCKAGE_POINTS : 0) + (f.recurrenceCount > 0 ? HISTORY_RETURN_POINTS : 0) + (workaround && s !== "critical" ? WORKAROUND_POINTS : 0);
    const ownPriority = f.human.severity && sev.severity !== sev.rule ? overridden(bandOf(SEVERITY_BASE[sev.rule] + extra(sev.rule))) : priority;

    const category = categoryOf(f);
    const humanUsed = f.human.severity !== null || f.human.priority !== null || f.human.category !== null;
    return {
        recommended: { severity: sev.severity, priority, score },
        confidence: confidenceOf(f),
        factors,
        severityReasons: sev.reasons,
        priorityReasons,
        category,
        effective: {
            severity: f.human.severity ?? sev.severity,
            priority: f.human.priority ?? ownPriority,
            category: f.human.category ?? category,
            source: humanUsed ? "human" : "engine",
        },
    };
}

function confidentAiCategory(f: PriorityFacts): Category | null {
    const ai = f.aiCategory;
    return ai && ai.confidence >= AI_MIN_CONFIDENCE && ai.category !== "other" ? ai.category : null;
}

/** The AI's classification when it is confident, else the bug's own category. */
function categoryOf(f: PriorityFacts): Category | null {
    return confidentAiCategory(f) ?? f.category;
}

function confidenceOf(f: PriorityFacts): PriorityAssessment["confidence"] {
    const ai = f.aiConfidences;
    // Nothing in a report raises the fixed start, so averaging the AI's view with it could never say more than 75 (owner 2027-01-01).
    let v = ai.length ? Math.round(ai.reduce((s, x) => s + x, 0) / ai.length) : CONFIDENCE_START;
    const reasons: string[] = [ai.length ? `Starts at the mean confidence of the AI's recommendations (${v}).` : `Starts at ${CONFIDENCE_START}.`];
    for (const code of ["steps", "actual", "expected"] as const) {
        if (!f.missingInfo.includes(code)) continue;
        v += CONFIDENCE_MISSING_EACH;
        reasons.push(`${CONFIDENCE_MISSING_EACH}: ${code === "steps" ? "steps to reproduce" : `${code} result`} missing.`);
    }
    return { value: Math.max(0, Math.min(100, v)), reasons };
}
