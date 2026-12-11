/**
 * The offline evaluation (`node scripts/eval.mjs offline`, src/eval/offline): no browser, no model. The shipped cases meet the stored
 * baseline; a score below it fails; each scorer counts what its labels say.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { GeneratedCase } from "../../src/engine/manual/generate.js";
import { checkWrittenCases, scoreWrittenCases } from "../../src/eval/offline/cases.js";
import { drops, offlineMain } from "../../src/eval/offline/index.js";
import { scoreRules, type RuleCase } from "../../src/eval/offline/rules.js";
import { scoreTriage, type LabelledBug } from "../../src/eval/offline/triage.js";

const quiet = () => undefined;

describe("the offline evaluation against its baseline", () => {
    it("passes on this tree, and fails when a score is below the stored one", async () => {
        expect(await offlineMain([], quiet)).toBe(0);
        const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aitp-offline-")), "baseline.json");
        fs.writeFileSync(file, JSON.stringify({ "rules.security.precision": 1, "cases.wellFormed": 0.9 }));
        const lines: string[] = [];
        expect(await offlineMain(["--baseline", file], (l) => lines.push(l))).toBe(1);
        expect(lines).toContain("- cases.wellFormed dropped from 0.9 to 0.667");
    });

    it("counts a score that is no longer measured as a drop", () => {
        expect(drops({ a: 0.5 }, { a: 0.5, b: 1 })).toEqual(["b is no longer measured (baseline 1)"]);
    });
});

describe("rule cases", () => {
    it("a flagged clean case is a false positive and a missed defect lowers detection", async () => {
        const noHeaders = { status: 200, url: "https://shop.test/", headers: {}, text: "" };
        const cases: RuleCase[] = [
            { id: "flagged-but-clean", agent: "security", check: "securityHeaders", defect: false, calls: [noHeaders] },
            { id: "found", agent: "security", check: "securityHeaders", defect: true, calls: [noHeaders] },
            { id: "missed", agent: "accessibility", expected: "serious", defect: true, violations: [{ id: "region", impact: "minor", help: "Landmarks", nodes: [] }] },
        ];
        const s = await scoreRules(cases);
        expect(s.security).toMatchObject({ detected: 1, falsePositives: 1, precision: 0.5, wrong: ["flagged-but-clean"] });
        expect(s.accessibility).toMatchObject({ detected: 0, detectionRate: 0, wrong: ["missed"] });
    });
});

describe("triage duplicates", () => {
    const filler = (n: number): LabelledBug[] => Array.from({ length: n }, (_, i) => ({ id: `x${i}`, title: `Unrelated report number ${i} about the footer colour`, actual: "Looks odd." }));

    it("scores the rule matcher's exact merges, including one of a different cause", async () => {
        // A bare HTTP status never merges on its own (score.ts), so the shared failure is a named error.
        const e = "POST /api/cart failed with TypeError: Cannot read properties of undefined (reading 'price')";
        const set: LabelledBug[] = [
            { id: "a", title: "Add to cart fails", actual: e },
            { id: "b", title: "Emoji coupon breaks cart", actual: `With an emoji coupon, ${e}` },
            { id: "c", title: "Basket add broken", actual: `Network: ${e}`, duplicateOf: "a" },
        ];
        const s = await scoreTriage(set);
        // b-a, c-a and c-b all merge on the same error and endpoint; only c-a is a real duplicate.
        expect(s.exact).toMatchObject({ predicted: 3, correct: 1, recall: 1 });
        expect(s.exact.precision).toBeCloseTo(1 / 3);
    });

    it("an old re-report in other words, behind more than the AI's pool of newer bugs, is still among the closest", async () => {
        const set: LabelledBug[] = [{ id: "o", title: "Password reset email never arrives", actual: "Requested a reset; nothing in the inbox." }, ...filler(12), { id: "d", title: "Reset password email is not sent", actual: "No email in my inbox.", duplicateOf: "o" }];
        expect((await scoreTriage(set)).candidates).toEqual({ closest: 1 });
    });
});

describe("written test cases", () => {
    const req = (id: string) => ({ id, ref: id.toUpperCase(), title: id, description: "", acceptanceCriteria: "" });
    const wrote = (requirementId: string, steps: Array<{ action: string; expected: string }>): GeneratedCase => ({ requirementId, input: { title: `Case of ${requirementId}`, steps } as never, testData: [] });

    it("names each problem: an invented requirement, missing steps or results, a requirement with no case", () => {
        const c = checkWrittenCases([req("r1"), req("r2")], [wrote("r1", [{ action: "Open", expected: "Shown" }]), wrote("r1", []), wrote("r1", [{ action: "Open", expected: " " }]), wrote("r9", [{ action: "Open", expected: "Shown" }])]);
        expect(c).toMatchObject({ cases: 4, coverage: 0.5, invented: 1 });
        expect(c.wellFormed).toBe(0.5);
        expect(c.problems).toEqual([
            "“Case of r1” has no steps.",
            "“Case of r1” has a step without what should happen.",
            "“Case of r9” names a requirement that was not given (r9).",
            "R2 has no case.",
        ]);
    });

    it("the writer drops the case of a requirement it was not given and maps a reference written in another case", async () => {
        const c = await scoreWrittenCases();
        expect(c).toMatchObject({ cases: 6, invented: 0, coverage: 0.8 });
        expect(c.problems).toContain("REQ-4 has no case.");
    });
});
