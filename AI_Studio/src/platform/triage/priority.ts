/**
 * The prioritisation model (port of Crowd4Test's triage priority/model.ts) for one bug. This file is the single place the weights are
 * set; there is no setting. Pure: the same facts always give the same assessment.
 *
 * Crowd4Test weighs an issue of several reports with linked test executions; a Bug Triage bug is one report with no executions, no
 * attachments and no reproducibility field, so the reach, execution, evidence and reproducibility weights have nothing to read and
 * are left out. The rest is as Crowd4Test has it.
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
    /** Confidences of the AI recommendations (for the confidence average). */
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
    /** Points add up exactly to recommended.score. */
    factors: PriorityFactor[];
    severityReasons: string[];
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

// ─── Severity ────────────────────────────────────────────────────────────────

function severityOf(f: PriorityFacts) {
    const reasons: string[] = [];
    const securityFlag = flagOf(f, "SECURITY");
    const dataLossFlag = flagOf(f, "DATA_LOSS");
    const blockFlag = flagOf(f, "BLOCKS_WORKFLOW");
    const filedSecurity = f.category === "security";
    const crash = f.category === "crash" || f.category === "app_freeze";
    const security = filedSecurity || securityFlag !== null;
    const dataLoss = dataLossFlag !== null;
    const blocks = blockFlag !== null;

    let rule: Severity;
    let ruleEvidence: EvidenceRef[] = [];
    if (security || dataLoss || (crash && blocks)) {
        rule = "critical";
        if (filedSecurity) {
            reasons.push("Critical: filed as a security defect.");
            ruleEvidence = [bugRef(f.bugId, "category")];
        } else if (securityFlag) {
            reasons.push("Critical: a security risk is quoted from the report.");
            ruleEvidence = securityFlag.evidence;
        } else if (dataLossFlag) {
            reasons.push("Critical: data loss is quoted from the report.");
            ruleEvidence = dataLossFlag.evidence;
        } else {
            reasons.push("Critical: the app crashes or freezes and this blocks the workflow.");
            ruleEvidence = [bugRef(f.bugId, "category")];
        }
    } else if (blocks || crash) {
        rule = "high";
        if (blockFlag) {
            reasons.push("High: the report says it blocks the workflow.");
            ruleEvidence = blockFlag.evidence;
        } else {
            reasons.push("High: filed as a crash or freeze.");
            ruleEvidence = [bugRef(f.bugId, "category")];
        }
    } else if ((f.category === "ui" || f.category === "ux") && f.severity !== "high" && f.severity !== "critical") {
        rule = "low";
        reasons.push("Low: a UI or UX defect the reporter did not rate High or Critical.");
        ruleEvidence = [bugRef(f.bugId, "category")];
    } else if (f.severity) {
        rule = f.severity;
        reasons.push(`${SEVERITY_LABEL[rule]}: the severity the bug was filed with.`);
        ruleEvidence = [bugRef(f.bugId, "severity")];
    } else {
        rule = "medium";
        reasons.push("Medium: the bug states no severity.");
    }

    let severity = rule;
    const ai = f.aiSeverity;
    if (ai && ai.confidence >= AI_MIN_CONFIDENCE && ai.severity !== rule) {
        const lowers = SEVERITY_RANK[ai.severity] < SEVERITY_RANK[rule];
        if (!(lowers && (security || dataLoss))) {
            severity = ai.severity;
            reasons.push(`${lowers ? "Lowered" : "Raised"} to ${SEVERITY_LABEL[severity]} by the AI (${ai.confidence}%).`);
        }
    }
    return { rule, severity, reasons, ruleEvidence, blocks, security, dataLoss, filedSecurity };
}

// ─── Assessment ──────────────────────────────────────────────────────────────

/** Severity, priority and confidence for one bug, each with its reasons. The factor points add up exactly to `score`. */
export function assessPriority(f: PriorityFacts): PriorityAssessment {
    const sev = severityOf(f);
    const factors: PriorityFactor[] = [];
    const add = (x: PriorityFactor) => factors.push(x);

    add({
        code: "SEVERITY_BASE",
        sentence: `Severity ${SEVERITY_LABEL[sev.rule]} from the report: ${SEVERITY_BASE[sev.rule]} points.`,
        points: SEVERITY_BASE[sev.rule],
        source: "report",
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
              : "it agrees with the report, or security or data loss keeps it Critical";
        add({
            code: "AI_VIEW",
            sentence: `The AI's view: ${SEVERITY_LABEL[f.aiSeverity.severity]}, ${f.aiSeverity.confidence}%; ${effect}.`,
            points,
            source: "ai",
            evidence: [],
        });
    }

    const blockFlag = flagOf(f, "BLOCKS_WORKFLOW");
    if (blockFlag) add({ code: "WORKFLOW_BLOCKED", sentence: "Blocks the workflow.", points: BLOCKAGE_POINTS, source: "ai", evidence: blockFlag.evidence });

    if (f.recurrenceCount > 0) {
        add({
            code: "HISTORY_RETURNED",
            sentence: `History: came back (reopened or returned after a fix) ${plural(f.recurrenceCount, "time")}.`,
            points: HISTORY_RETURN_POINTS,
            source: "history",
            evidence: [],
        });
    }

    const workaround = flagOf(f, "WORKAROUND");
    if (workaround && sev.severity !== "critical") {
        add({
            code: "WORKAROUND",
            sentence: "A workaround is quoted from the report.",
            points: WORKAROUND_POINTS,
            source: "ai",
            evidence: workaround.evidence,
        });
    }

    const score = factors.reduce((s, x) => s + x.points, 0);
    let priority = bandOf(score);
    const aiP = f.aiPriority;
    if (aiP && aiP.confidence >= AI_MIN_CONFIDENCE && aiP.priority !== priority) {
        add({
            code: "AI_PRIORITY",
            sentence: `The AI's view: ${aiP.priority}, ${aiP.confidence}%; priority becomes ${aiP.priority} (0 points).`,
            points: 0,
            source: "ai",
            evidence: [],
        });
        priority = aiP.priority;
    }
    if ((sev.security || sev.dataLoss) && PRIORITY_RANK[priority] > PRIORITY_RANK.P1) {
        priority = "P1";
        add({
            code: "FLOOR_SECURITY_DATA_LOSS",
            sentence: "Security or data loss: priority is at least P1 whatever the points (0 points).",
            points: 0,
            source: sev.filedSecurity ? "report" : "ai",
            evidence: [],
        });
    }

    const category = categoryOf(f);
    const humanUsed = f.human.severity !== null || f.human.priority !== null || f.human.category !== null;
    return {
        recommended: { severity: sev.severity, priority, score },
        confidence: confidenceOf(f),
        factors,
        severityReasons: sev.reasons,
        category,
        effective: {
            severity: f.human.severity ?? sev.severity,
            priority: f.human.priority ?? priority,
            category: f.human.category ?? category,
            source: humanUsed ? "human" : "engine",
        },
    };
}

/** The AI's classification when it is confident, else the bug's own category. */
function categoryOf(f: PriorityFacts): Category | null {
    const ai = f.aiCategory;
    if (ai && ai.confidence >= AI_MIN_CONFIDENCE && ai.category !== "other") return ai.category;
    return f.category;
}

function confidenceOf(f: PriorityFacts): PriorityAssessment["confidence"] {
    const reasons: string[] = [`Starts at ${CONFIDENCE_START}.`];
    let v = CONFIDENCE_START;
    for (const code of ["steps", "actual", "expected"] as const) {
        if (!f.missingInfo.includes(code)) continue;
        v += CONFIDENCE_MISSING_EACH;
        reasons.push(`${CONFIDENCE_MISSING_EACH}: ${code === "steps" ? "steps to reproduce" : `${code} result`} missing.`);
    }
    if (f.aiConfidences.length) {
        const mean = f.aiConfidences.reduce((s, x) => s + x, 0) / f.aiConfidences.length;
        v = Math.round((v + mean) / 2);
        reasons.push(`Averaged with the AI recommendations' mean confidence (${Math.round(mean)}).`);
    }
    return { value: Math.max(0, Math.min(100, v)), reasons };
}
