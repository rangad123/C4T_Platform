/**
 * Bug Triage duplicate scoring (src/platform/triage/score.ts) and the AI merge (ai-merge.ts), ported from Crowd4Test's match tests:
 * only technical facts make a duplicate, two different errors never do, and the AI can only raise a pair, never to "exact".
 */
import { describe, expect, it } from "vitest";
import { mergeAiVerdicts } from "../../../src/platform/triage/ai-merge.js";
import { scoreDeterministic, stepsFingerprint, type MatchFacts, type Verdict } from "../../../src/platform/triage/score.js";

function facts(over: Partial<MatchFacts> & { bugId: string }): MatchFacts {
    return { errorSignature: null, urls: [], endpoints: [], stackFrames: [], components: [], stepsKey: null, duplicateOfId: null, ...over };
}

const checkoutSteps = stepsFingerprint('1. Log in as "a@example.com"\n2. Add 3 items to the cart\n3. Click Checkout\n4. Enter card 4111 1111 1111 1111');
const cartError = "typeerror: cannot read properties of undefined (reading <str>)";

describe("stepsFingerprint", () => {
    it("ignores numbering, quoted values, numbers and case; null when too short", () => {
        const other = stepsFingerprint(
            'Step 1: log in as "b@example.org"; step 2: add 1 items to the cart; step 3: click checkout; step 4: enter card 5500 0000 0000 0004',
        );
        expect(checkoutSteps).not.toBeNull();
        expect(other).toBe(checkoutSteps);
        expect(stepsFingerprint("open app")).toBeNull();
        expect(stepsFingerprint(null)).toBeNull();
    });
});

describe("scoreDeterministic", () => {
    it("same error on the same endpoint is an exact duplicate, with the signals explained", () => {
        const v = scoreDeterministic(
            facts({ bugId: "a", errorSignature: cartError, endpoints: ["POST /api/cart/:id/checkout"] }),
            facts({ bugId: "b", errorSignature: cartError, endpoints: ["POST /api/cart/:id/checkout", "GET /api/me"] }),
        )!;
        expect(v).toMatchObject({ kind: "exact", method: "system", candidateBugId: "b" });
        expect(v.confidence).toBeGreaterThanOrEqual(95);
        expect(v.signals.map((s) => s.signal).sort()).toEqual(["endpoint", "errorSignature"]);
        expect(v.explanation).toMatch(/same error/);
    });

    it("same error + same page + same steps is exact; same error + page alone is likely; same error alone is likely", () => {
        const base = { errorSignature: cartError, urls: ["https://shop.test/checkout"] };
        expect(scoreDeterministic(facts({ bugId: "a", ...base, stepsKey: checkoutSteps }), facts({ bugId: "b", ...base, stepsKey: checkoutSteps }))!.kind).toBe(
            "exact",
        );
        expect(scoreDeterministic(facts({ bugId: "a", ...base }), facts({ bugId: "b", ...base }))!.kind).toBe("likely");
        const alone = scoreDeterministic(facts({ bugId: "a", errorSignature: cartError }), facts({ bugId: "b", errorSignature: cartError }))!;
        expect(alone.kind).toBe("likely");
        expect(alone.confidence).toBeLessThan(95);
    });

    it("different errors stay related even with the same endpoint and steps", () => {
        const v = scoreDeterministic(
            facts({ bugId: "a", errorSignature: "E1", endpoints: ["GET /x"], stepsKey: checkoutSteps }),
            facts({ bugId: "b", errorSignature: "E2", endpoints: ["GET /x"], stepsKey: checkoutSteps }),
        )!;
        expect(v.kind).toBe("related");
        expect(v.explanation).toMatch(/errors differ/);
    });

    it("no technical signal means independent (null), and a bug never matches itself", () => {
        expect(scoreDeterministic(facts({ bugId: "a" }), facts({ bugId: "b" }))).toBeNull();
        const a = facts({ bugId: "a", errorSignature: cartError, endpoints: ["GET /x"] });
        expect(scoreDeterministic(a, a)).toBeNull();
    });

    it("a duplicate link a person made is likely; a page alone is related with low confidence, a component alone nothing (owner r8-5)", () => {
        expect(scoreDeterministic(facts({ bugId: "a", duplicateOfId: "b" }), facts({ bugId: "b" }))!.kind).toBe("likely");
        expect(scoreDeterministic(facts({ bugId: "a", components: ["Checkout"] }), facts({ bugId: "b", components: ["checkout"] }))).toBeNull();
        for (const [x, y] of [
            [{ urls: ["https://shop.test/cart/"], components: ["Checkout"] }, { urls: ["https://shop.test/cart"], components: ["checkout"] }],
            [{ urls: ["https://shop.test/cart/"] }, { urls: ["https://shop.test/cart"] }],
        ] as [Partial<MatchFacts>, Partial<MatchFacts>][]) {
            const v = scoreDeterministic(facts({ bugId: "a", ...x }), facts({ bugId: "b", ...y }))!;
            expect(v.kind).toBe("related");
            expect(v.confidence).toBeLessThanOrEqual(40);
        }
    });
});

describe("mergeAiVerdicts", () => {
    const placeholder = (id: string): Verdict => ({ candidateBugId: id, kind: "independent", method: "system", confidence: 0, signals: [], explanation: "" });
    const related: Verdict = {
        candidateBugId: "rel",
        kind: "related",
        method: "system",
        confidence: 45,
        signals: [{ signal: "url", detail: "https://shop.test/checkout" }],
        explanation: "Related: both reports show the same page.",
    };
    const exact: Verdict = { ...related, candidateBugId: "ex", kind: "exact", confidence: 97 };

    it("an AI 'exact' becomes likely, below 90, with the model's reason", () => {
        const out = mergeAiVerdicts(
            [placeholder("b")],
            [{ candidateBugId: "b", kind: "exact", confidence: 99, explanation: "Both describe the pay button doing nothing." }],
        );
        expect(out).toHaveLength(1);
        expect(out[0]).toMatchObject({ kind: "likely", method: "ai" });
        expect(out[0]!.confidence).toBeLessThan(90);
        expect(out[0]!.explanation).toContain("pay button");
    });

    it("never repeats or overrides a verdict, and drops unshown or unexplained candidates", () => {
        expect(
            mergeAiVerdicts(
                [related, exact, placeholder("p")],
                [
                    { candidateBugId: "rel", kind: "related", confidence: 90, explanation: "related" },
                    { candidateBugId: "rel", kind: "independent", confidence: 90, explanation: "unrelated, but said second" },
                    { candidateBugId: "ex", kind: "likely", confidence: 90, explanation: "x" },
                    { candidateBugId: "not-shown", kind: "likely", confidence: 90, explanation: "x" },
                    { candidateBugId: "p", kind: "likely", confidence: 90, explanation: "   " },
                ],
            ),
        ).toEqual([]);
    });

    it("lowers to related a likely raised only from the same page and steps, when the AI says it is a different defect; never one with a stack", () => {
        const steps = stepsFingerprint("1. Open https://shop.example.com/checkout\n2. Look at the order summary");
        const page = { urls: ["https://shop.example.com/checkout"], stepsKey: steps };
        const pageOnly = scoreDeterministic(facts({ bugId: "a", ...page }), facts({ bugId: "b", ...page }))!;
        expect(pageOnly.kind).toBe("likely");
        const stack = { ...pageOnly, candidateBugId: "s", signals: [...pageOnly.signals, { signal: "stack" as const, detail: "Cart.sum" }] };
        const out = mergeAiVerdicts(
            [pageOnly, stack],
            [
                { candidateBugId: "b", kind: "independent", confidence: 95, explanation: "One is the Pay button covering the total, the other a wrong tax rate." },
                { candidateBugId: "s", kind: "independent", confidence: 95, explanation: "Different." },
            ],
        );
        expect(out).toHaveLength(1);
        expect(out[0]).toMatchObject({ candidateBugId: "b", kind: "related", method: "ai" });
        expect(out[0]!.confidence).toBeLessThanOrEqual(60);
    });

    it("clamps confidence and caps the model text", () => {
        const [v] = mergeAiVerdicts([placeholder("b")], [{ candidateBugId: "b", kind: "related", confidence: 250, explanation: "x".repeat(5000) }]);
        expect(v!.confidence).toBe(60);
        expect(v!.signals[0]!.detail.length).toBeLessThanOrEqual(400);
    });
});
