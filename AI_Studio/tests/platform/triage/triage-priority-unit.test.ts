/**
 * The Bug Triage priority model (src/platform/triage/priority.ts). Expected values come from the model's stated weights (Crowd4Test's
 * PHASE_2_DESIGN §3: Critical 60, High 40, Medium 20, Low 5; blocks +15; came back +10; workaround -10; P0 ≥75, P1 ≥50, P2 ≥25), not
 * from a run of the code.
 */
import { describe, expect, it } from "vitest";
import { assessPriority, bandOf, type PriorityFacts } from "../../../src/platform/triage/priority.js";

function facts(over: Partial<PriorityFacts> = {}): PriorityFacts {
    return {
        bugId: "b1",
        severity: "medium",
        category: "functional",
        missingInfo: [],
        recurrenceCount: 0,
        aiFlags: [],
        aiSeverity: null,
        aiPriority: null,
        aiCategory: null,
        aiConfidences: [],
        human: { severity: null, priority: null, category: null },
        ...over,
    };
}
const flag = (f: "DATA_LOSS" | "SECURITY" | "FINANCIAL_LOSS" | "BLOCKS_WORKFLOW" | "WORKAROUND") => ({
    flag: f,
    evidence: [{ type: "bug", id: "b1", field: "actualResult", quote: `quote for ${f}` }],
});
const sum = (a: ReturnType<typeof assessPriority>) => a.factors.reduce((s, x) => s + x.points, 0);

describe("bands and weights", () => {
    it("band boundaries 24/25, 49/50, 74/75", () => {
        expect([bandOf(24), bandOf(25), bandOf(49), bandOf(50), bandOf(74), bandOf(75)]).toEqual(["P3", "P2", "P2", "P1", "P1", "P0"]);
    });

    it("the filed severity sets the base; points add up to the score", () => {
        expect(assessPriority(facts({ severity: "high" })).recommended).toEqual({ severity: "high", priority: "P2", score: 40 });
        expect(assessPriority(facts({ severity: null })).recommended).toEqual({ severity: "medium", priority: "P3", score: 20 });
        const a = assessPriority(facts({ severity: "high", aiFlags: [flag("BLOCKS_WORKFLOW")], recurrenceCount: 2 }));
        expect(a.recommended.score).toBe(40 + 15 + 10);
        expect(a.recommended.priority).toBe("P1");
        expect(sum(a)).toBe(a.recommended.score);
    });

    it("a crash that blocks the workflow is Critical and P0 (60 + 15); a crash alone is High", () => {
        expect(assessPriority(facts({ category: "crash", aiFlags: [flag("BLOCKS_WORKFLOW")] })).recommended).toEqual({
            severity: "critical",
            priority: "P0",
            score: 75,
        });
        expect(assessPriority(facts({ category: "crash" })).recommended.severity).toBe("high");
    });

    it("the AI's security label makes a bug filed without a category Critical only at 80% or more (owner)", () => {
        const ai = (confidence: number) => facts({ category: null, severity: "low", aiCategory: { category: "security", confidence } });
        expect(assessPriority(ai(79)).recommended.severity).toBe("low");
        expect(assessPriority(ai(80)).recommended.severity).toBe("critical");
    });

    it("the priority's first line says where the severity came from (audit r4-walk2: an AI-classified bug read 'from the report')", () => {
        const base = (f: Partial<PriorityFacts>) => assessPriority(facts(f)).factors[0]!;
        expect(base({ category: null, severity: null, aiCategory: { category: "security", confidence: 80 } })).toMatchObject({ sentence: "Severity Critical from the AI's classification: 60 points.", source: "ai" });
        expect(base({ severity: "high" })).toMatchObject({ sentence: "Severity High from the report: 40 points.", source: "report" });
        expect(base({ severity: null }).sentence).toBe("Severity Medium as the bug states none: 20 points.");
    });

    it("a UI defect not rated High is Low; a workaround takes 10 but not when Critical", () => {
        expect(assessPriority(facts({ category: "ui", severity: "medium" })).recommended.severity).toBe("low");
        expect(assessPriority(facts({ category: "ui", severity: "high" })).recommended.severity).toBe("high");
        expect(assessPriority(facts({ severity: "high", aiFlags: [flag("WORKAROUND")] })).recommended.score).toBe(30);
        expect(assessPriority(facts({ category: "security", aiFlags: [flag("WORKAROUND")] })).recommended.score).toBe(60);
    });
});

describe("the AI view", () => {
    const sev = (severity: "critical" | "high" | "medium" | "low", confidence: number) => ({ severity, confidence });

    it("counts from 50% confidence, not below, and moves the points with it", () => {
        expect(assessPriority(facts({ aiSeverity: sev("critical", 49) })).recommended.severity).toBe("medium");
        const at = assessPriority(facts({ aiSeverity: sev("high", 50) }));
        expect(at.recommended.severity).toBe("high");
        expect(at.factors.find((f) => f.code === "AI_VIEW")!.points).toBe(20);
        expect(sum(at)).toBe(at.recommended.score);
    });

    it("cannot lower security or data loss below Critical, nor their priority below P1", () => {
        const security = assessPriority(facts({ category: "security", aiSeverity: sev("low", 95), aiPriority: { priority: "P3", confidence: 90 } }));
        expect(security.recommended.severity).toBe("critical");
        expect(security.recommended.priority).toBe("P1");
        const loss = assessPriority(facts({ aiFlags: [flag("DATA_LOSS")], aiSeverity: sev("low", 95) }));
        expect(loss.recommended.severity).toBe("critical");
        // It may still lower an ordinary bug.
        expect(assessPriority(facts({ severity: "high", aiSeverity: sev("low", 90) })).recommended.severity).toBe("low");
    });

    it("the AI priority sets the priority at 50% or more; the AI category wins unless it is 'other'", () => {
        expect(assessPriority(facts({ aiPriority: { priority: "P1", confidence: 80 } })).recommended.priority).toBe("P1");
        expect(assessPriority(facts({ aiPriority: { priority: "P1", confidence: 49 } })).recommended.priority).toBe("P3");
        expect(assessPriority(facts({ aiCategory: { category: "performance", confidence: 80 } })).category).toBe("performance");
        expect(assessPriority(facts({ aiCategory: { category: "other", confidence: 80 } })).category).toBe("functional");
    });
});

describe("blocking or crashing never lowers a filed Critical", () => {
    it("a blocking bug or a crash filed Critical stays Critical (60, +15 when it blocks)", () => {
        expect(assessPriority(facts({ severity: "critical", aiFlags: [flag("BLOCKS_WORKFLOW")] })).recommended).toEqual({ severity: "critical", priority: "P0", score: 75 });
        expect(assessPriority(facts({ severity: "critical", category: "app_freeze" })).recommended).toEqual({ severity: "critical", priority: "P1", score: 60 });
        // Below High they still raise it to High.
        expect(assessPriority(facts({ severity: "low", aiFlags: [flag("BLOCKS_WORKFLOW")] })).recommended.severity).toBe("high");
    });
});

describe("financial loss", () => {
    it("is Critical and at least P1 like data loss, and the AI cannot lower it", () => {
        const a = assessPriority(
            facts({ severity: "high", aiFlags: [flag("FINANCIAL_LOSS")], aiSeverity: { severity: "high", confidence: 90 }, aiPriority: { priority: "P3", confidence: 90 } }),
        );
        expect(a.recommended.severity).toBe("critical");
        expect(a.recommended.priority).toBe("P1");
        expect(a.severityReasons[0]).toBe("Critical: financial loss is quoted from the report.");
        expect(a.factors[0]!.evidence).toEqual(flag("FINANCIAL_LOSS").evidence);
    });
});

describe("the priority card's sentences", () => {
    // Each factor that carries points names them, so the numbers a person reads add up to the score.
    const named = (a: ReturnType<typeof assessPriority>) =>
        a.factors.filter((x) => x.points !== 0).map((x) => Number(/(-?\d+) points?\.$/.exec(x.sentence)?.[1]));

    it("every factor with points states them, and they add up to the score", () => {
        const a = assessPriority(
            facts({ severity: "high", recurrenceCount: 1, aiFlags: [flag("BLOCKS_WORKFLOW"), flag("WORKAROUND")], aiSeverity: { severity: "medium", confidence: 60 } }),
        );
        expect(a.factors.map((x) => x.points)).toEqual([40, -20, 15, 10, -10]);
        expect(named(a)).toEqual([40, -20, 15, 10, -10]);
        expect(a.recommended.score).toBe(35);
        expect(a.priorityReasons).toEqual(["The priority model suggests P2 from the severity, the blocked workflow, its return after a fix and the workaround."]);
    });

    it("says what the priority model suggests, in plain words, and what moved the priority from there", () => {
        const ai = assessPriority(facts({ severity: "high", aiFlags: [flag("WORKAROUND")], aiPriority: { priority: "P1", confidence: 70 } }));
        expect(ai.recommended).toMatchObject({ score: 30, priority: "P1" });
        expect(ai.priorityReasons).toEqual(["The priority model suggests P2 from the severity and the workaround.", "The AI's view (70%) makes it P1."]);
        // The card lists the factors, then the reasons: an override is said once, as a reason.
        expect(ai.factors.map((x) => x.code)).toEqual(["SEVERITY_BASE", "WORKAROUND"]);
        const floor = assessPriority(facts({ severity: "high", aiFlags: [flag("DATA_LOSS")], aiSeverity: { severity: "low", confidence: 90 } }));
        expect(floor.recommended).toMatchObject({ severity: "critical", priority: "P1", score: 60 });
        expect(floor.priorityReasons).toEqual(["The priority model suggests P1 from the severity."]);
        const raised = assessPriority(facts({ severity: "low", aiFlags: [flag("SECURITY")], aiPriority: { priority: "P3", confidence: 90 } }));
        expect(raised.priorityReasons).toEqual(["The priority model suggests P1 from the severity.", "The AI's view (90%) makes it P3.", "A security risk keeps it at P1 or above."]);
        expect(raised.factors.filter((x) => raised.priorityReasons.includes(x.sentence))).toEqual([]);
    });

    it("the AI's severity view names the one case that applies", () => {
        const view = (over: Partial<PriorityFacts>) => assessPriority(facts(over)).factors.find((x) => x.code === "AI_VIEW")!.sentence;
        expect(view({ severity: "high", aiSeverity: { severity: "high", confidence: 80 } })).toBe("The AI's view: High, 80%; it agrees with the report: 0 points.");
        expect(view({ aiFlags: [flag("DATA_LOSS")], aiSeverity: { severity: "low", confidence: 80 } })).toBe("The AI's view: Low, 80%; data loss keeps it Critical: 0 points.");
        expect(view({ aiFlags: [flag("FINANCIAL_LOSS")], aiSeverity: { severity: "high", confidence: 80 } })).toBe("The AI's view: High, 80%; financial loss keeps it Critical: 0 points.");
        expect(view({ category: "security", aiSeverity: { severity: "low", confidence: 80 } })).toBe("The AI's view: Low, 80%; the security risk keeps it Critical: 0 points.");
        expect(view({ severity: "high", aiSeverity: { severity: "medium", confidence: 55 } })).toBe("The AI's view: Medium, 55%; severity becomes Medium: -20 points.");
        expect(view({ aiSeverity: { severity: "critical", confidence: 40 } })).toBe("The AI's view: Critical, 40%; below 50% confidence, so it changes nothing: 0 points.");
    });
});

describe("a person wins", () => {
    it("effective takes the person's values; recommended stays the engine view", () => {
        const a = assessPriority(
            facts({ severity: "low", aiSeverity: { severity: "critical", confidence: 90 }, human: { severity: "low", priority: "P3", category: "ux" } }),
        );
        expect(a.recommended.severity).toBe("critical");
        expect(a.effective).toEqual({ severity: "low", priority: "P3", category: "ux", source: "human" });
        expect(assessPriority(facts()).effective.source).toBe("engine");
    });
});

describe("confidence", () => {
    it("starts at 50 without the AI, and takes 10 per missing steps/actual/expected", () => {
        expect(assessPriority(facts()).confidence.value).toBe(50);
        expect(assessPriority(facts({ missingInfo: ["steps", "actual", "expected", "environment"] })).confidence.value).toBe(20);
    });

    it("starts at the AI's mean, so a complete report the AI is sure of is not held at 75, and each missing part lowers it", () => {
        const conf = (over: Parameters<typeof facts>[0]) => assessPriority(facts(over)).confidence.value;
        expect(conf({ missingInfo: [], aiConfidences: [90, 96] })).toBe(93);
        expect(conf({ missingInfo: ["steps", "actual"], aiConfidences: [90, 96] })).toBe(73);
        expect(conf({ missingInfo: [], aiConfidences: [20] })).toBe(20);
    });
});
