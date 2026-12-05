/**
 * The Bug Triage priority model (src/platform/triage/priority.ts). Expected values come from the model's stated weights (Crowd4Test's
 * PHASE_2_DESIGN §3: Critical 60, High 40, Medium 20, Low 5; blocks +15; came back +10; workaround -10; P0 ≥75, P1 ≥50, P2 ≥25), not
 * from a run of the code.
 */
import { describe, expect, it } from "vitest";
import { assessPriority, bandOf, type PriorityFacts } from "../src/platform/triage/priority.js";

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
const flag = (f: "DATA_LOSS" | "SECURITY" | "BLOCKS_WORKFLOW" | "WORKAROUND") => ({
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
    it("starts at 50, takes 10 per missing steps/actual/expected, and averages with the AI", () => {
        expect(assessPriority(facts()).confidence.value).toBe(50);
        expect(assessPriority(facts({ missingInfo: ["steps", "actual", "expected", "environment"] })).confidence.value).toBe(20);
        expect(assessPriority(facts({ aiConfidences: [90, 70] })).confidence.value).toBe(65);
    });
});
