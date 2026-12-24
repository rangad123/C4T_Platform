/** Quality round 5, triage lane: cases that were wrong before. */
import { describe, expect, it } from "vitest";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import { analyseWithAi } from "../../../src/platform/triage/ai.js";
import type { AiInput } from "../../../src/platform/triage/evidence.js";
import { bugOf, IMPORT_FIELDS, type Mapping } from "../../../src/platform/triage/import.js";
import { stepsFingerprint } from "../../../src/platform/triage/score.js";

describe("an impact flag is quoted from the bug itself", () => {
    it("a flag that quotes an earlier bug's root cause is dropped", async () => {
        const input: AiInput = {
            reports: [{ bugId: "b1", reference: "BUG-2", title: "Profile page slow", description: "The profile page takes ten seconds.", stepsToReproduce: null, expectedResult: null, actualResult: null, environment: null, featureName: "Profile", severity: null, category: null, status: "new", profile: null }],
            history: { issues: [{ id: "h1", reference: "BUG-1", title: "Login hole", status: "fixed", rootCause: "SQL injection in the login form", component: "Profile" }] },
        };
        const answer = {
            IMPACT: {
                value: { text: "Slow.", areas: ["profile"], flags: [{ flag: "SECURITY", evidence: { type: "issue", id: "h1", field: "rootCause", quote: "SQL injection in the login form" } }] },
                rationale: "Because.",
                evidence: [{ type: "bug", id: "b1", field: "description", quote: "takes ten seconds" }],
                confidence: 90,
            },
        };
        const llm = { modelName: "scripted", text: async () => JSON.stringify(answer) } as unknown as LlmClient;
        const r = await analyseWithAi(llm, input, ["impact"]);
        expect(r.items.impact!.value.flags ?? []).toEqual([]);
    });
});

describe("import words", () => {
    it("a cell that is an object property name is not a severity, priority or category", () => {
        const mapping = Object.fromEntries(IMPORT_FIELDS.map((f) => [f, null])) as Mapping;
        Object.assign(mapping, { title: 0, severity: 1, category: 2 });
        const problems: string[] = [];
        const bug = bugOf(["Crash", "constructor", "toString"], mapping, 2, problems)!;
        expect(bug.severity).toBeNull();
        expect(bug.category).toBeNull();
        expect(problems).toHaveLength(2);
    });
});

describe("steps fingerprint", () => {
    it("apostrophes in a line do not hide the words between them", () => {
        const a = stepsFingerprint("Open the user's list, press Delete on the admin's row");
        const b = stepsFingerprint("Open the user's list, press Archive on the admin's row");
        expect(a).not.toEqual(b);
    });
});
