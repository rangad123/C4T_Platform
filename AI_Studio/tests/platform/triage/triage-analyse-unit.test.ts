/**
 * One bug's triage (src/platform/triage/analyse.ts) with a scripted LlmClient (never a real model): an option that is off is neither
 * asked of the AI nor returned, the AI never makes an exact duplicate, a value a person set wins, and the assignee suggestion is the
 * member who fixed most bugs of the same category, nobody without history.
 */
import { describe, expect, it, vi } from "vitest";
import type { LlmClient } from "../../../src/engine/llm/provider.js";

// The embedding model loads but fails on every text (used only where a test turns TRIAGE_EMBEDDINGS on; the tests run with it off).
vi.mock("@huggingface/transformers", () => ({
    pipeline: async () => async () => {
        throw new Error("embedding failed");
    },
}));
import { analyseBug, type AnalyseInput, type TriageBugInput } from "../../../src/platform/triage/analyse.js";
import { DEFAULT_TRIAGE_SETTINGS, type TriageOption, type TriageSettings } from "../../../src/platform/triage/types.js";

function bug(over: Partial<TriageBugInput> & { id: string; number: number }): TriageBugInput {
    return {
        title: "Pay button does nothing",
        description: "Pressing Pay on the cart page does nothing and the order is lost.",
        steps: "1. Open the cart\n2. Press Pay",
        expected: "The order is placed.",
        actual: "Nothing happens.",
        environment: "Chrome 120 on Windows 11",
        area: "Checkout",
        category: null,
        severity: null,
        priority: null,
        status: "new",
        rootCause: null,
        duplicateOf: null,
        createdAt: "2026-12-01T10:00:00Z",
        ...over,
    };
}

const quote = (q: string) => [{ type: "bug", id: "b1", field: "description", quote: q }];
const item = (value: unknown, confidence = 80) => ({ value, rationale: "Because.", evidence: quote("does nothing"), confidence });
const ANALYSIS = {
    SUMMARY: item({ text: "Paying does nothing." }),
    MISSING_INFO: item({ items: ["Console output"] }),
    IMPACT: item({ text: "Orders are lost.", areas: ["checkout"], flags: [{ flag: "DATA_LOSS", evidence: quote("the order is lost")[0] }] }),
    CLASSIFICATION: item({ category: "FUNCTIONAL" }),
    SEVERITY: item({ severity: "HIGH" }),
    PRIORITY: item({ priority: "P2", factors: ["lost orders"] }),
    ROOT_CAUSE: item({ hypothesis: "The pay handler is not bound.", component: "cart" }),
    INVESTIGATION: item({ steps: ["Check the click handler."] }),
};

/** Answers the analyse prompt with `analysis` and the compare prompt with `verdicts`; records every prompt. */
function scripted(verdicts: unknown[] = [], analysis: unknown = ANALYSIS) {
    const calls: { system: string; prompt: string }[] = [];
    const llm = {
        modelName: "scripted",
        async text(args: { system: string; prompt: string }) {
            calls.push(args);
            return JSON.stringify(args.system.includes('"verdicts"') ? { verdicts } : analysis);
        },
    } as unknown as LlmClient;
    return { llm, calls };
}

function settings(off: TriageOption[] = []): TriageSettings {
    return { ...DEFAULT_TRIAGE_SETTINGS, options: { ...DEFAULT_TRIAGE_SETTINGS.options, ...Object.fromEntries(off.map((o) => [o, false])) } };
}

function input(over: Partial<AnalyseInput> = {}): AnalyseInput {
    return { bug: bug({ id: "b1", number: 1 }), others: [], members: [], history: [], settings: settings(), llm: null, ...over };
}

describe("analyseBug", () => {
    it("with every option on, returns the AI's kinds and the model's severity and priority", async () => {
        const { llm, calls } = scripted();
        const r = await analyseBug(input({ llm }));
        // A project with no other bug has nothing to compare: only the analysis is asked.
        expect(calls).toHaveLength(1);
        expect(r.recommendations.map((x) => x.kind).sort()).toEqual(
            ["classification", "impact", "investigation", "missing_info", "priority", "root_cause", "severity", "summary"].sort(),
        );
        // DATA_LOSS quoted from the bug makes it Critical whatever the AI's High, and at least P1.
        expect(r.severity).toBe("critical");
        expect(r.priority).toBe("P1");
        expect(r.category).toBe("functional");
        expect(r.rootCause).toBe("The pay handler is not bound.");
        expect(r.recommendations.find((x) => x.kind === "impact")!.value).toMatchObject({ flags: ["data_loss"] });
    });

    it("an impact flag the AI is less than 80% sure of makes nothing Critical (owner)", async () => {
        const { llm } = scripted([], { ...ANALYSIS, IMPACT: { ...ANALYSIS.IMPACT, confidence: 79 } });
        const r = await analyseBug(input({ llm }));
        expect(r.severity).toBe("high");
        expect(r.recommendations.find((x) => x.kind === "impact")!.value).toMatchObject({ flags: ["data_loss"] });
    });

    it("a severity or priority the AI's view decided shows the AI's own confidence; one the rules decided shows the rules' confidence", async () => {
        // No flags: the filed Medium is moved to High by the AI (80%), and the priority model suggests P2, which the AI (60%) agrees with.
        const { IMPACT: _impact, ...noFlags } = ANALYSIS;
        const agreed = await analyseBug(input({ llm: scripted([], { ...noFlags, SEVERITY: item({ severity: "HIGH" }, 80), PRIORITY: item({ priority: "P2" }, 60) }).llm, bug: bug({ id: "b1", number: 1, severity: "medium" }) }));
        const rec = (r: typeof agreed, kind: string) => r.recommendations.find((x) => x.kind === kind)!;
        expect([agreed.severity, agreed.priority]).toEqual(["high", "P2"]);
        expect(rec(agreed, "severity").confidence).toBe(80);
        expect(rec(agreed, "priority").confidence).toBe(60);
        expect(rec(agreed, "priority").rationale).toBe("The priority model suggests P2 from the severity. The AI said: Because.");
        // DATA_LOSS keeps it Critical against the AI's High: the rules decided, so the AI's 95% is not shown as the suggestion's.
        const kept = await analyseBug(input({ llm: scripted([], { ...ANALYSIS, SEVERITY: { ...ANALYSIS.SEVERITY, confidence: 95 } }).llm }));
        expect(kept.severity).toBe("critical");
        expect(rec(kept, "severity").confidence).toBe(kept.aiConfidence);
        expect(rec(kept, "priority").confidence).toBe(kept.aiConfidence);
        expect(kept.aiConfidence).toBeLessThan(95);
        // The same High, but the AI is under 50% sure: its view does not count, so the rules decided, whatever its other answers' confidence.
        const unsure = await analyseBug(input({ llm: scripted([], { ...noFlags, SEVERITY: item({ severity: "HIGH" }, 45) }).llm, bug: bug({ id: "b1", number: 1, severity: "high" }) }));
        expect([unsure.severity, rec(unsure, "severity").model, rec(unsure, "severity").confidence]).toEqual(["high", null, unsure.aiConfidence]);
        // The card names who decided: the AI where its view gave the value, the triage rules where they overruled it.
        expect([rec(agreed, "severity").model, rec(agreed, "priority").model]).toEqual(["scripted", "scripted"]);
        expect([rec(kept, "severity").model, rec(kept, "priority").model]).toEqual([null, null]);
        // The model suggests P1; the AI's P2 (80%) moves it, then data loss keeps it at P1.
        expect(rec(kept, "priority").rationale).toBe("The priority model suggests P1 from the severity. The AI's view (80%) makes it P2. Data loss keeps it at P1 or above. The AI said: Because.");
    });

    it("an option that is off is not asked of the AI and not returned", async () => {
        const { llm, calls } = scripted();
        const r = await analyseBug(input({ llm, settings: settings(["description", "severity", "rootCause", "duplicates", "assignment"]) }));
        const asked = /using only these keys: (.*)\./.exec(calls[0]!.prompt)![1];
        expect(asked).toBe("CLASSIFICATION, PRIORITY");
        expect(r.recommendations.map((x) => x.kind).sort()).toEqual(["classification", "priority"]);
        expect(r.severity).toBeNull();
        expect(r.rootCause).toBeNull();
        expect(r.matches).toEqual([]);
        expect(calls).toHaveLength(1); // no comparison with duplicates off
    });

    it("the AI never makes an exact duplicate: its 'exact' becomes likely", async () => {
        const other = bug({ id: "b2", number: 2, title: "Cannot pay", description: "Checkout button is dead.", environment: null, area: null, steps: null });
        const { llm, calls } = scripted([
            {
                candidateBugId: "b2",
                kind: "EXACT_DUPLICATE",
                confidence: 99,
                explanation: "Both say paying does nothing.",
                evidence: [
                    { type: "bug", id: "b1", field: "description", quote: "does nothing" },
                    { type: "bug", id: "b2", field: "description", quote: "button is dead" },
                ],
            },
        ]);
        const r = await analyseBug(input({ llm, others: [other] }));
        expect(calls.some((c) => c.system.includes('"verdicts"'))).toBe(true);
        expect(r.matches).toHaveLength(1);
        expect(r.matches[0]).toMatchObject({ candidateId: "b2", kind: "likely", method: "ai" });
        expect(r.matches[0]!.confidence).toBeLessThan(90);
    });

    it("the AI is shown the older bug about the same thing, not only the newest ones", async () => {
        const unrelated = Array.from({ length: 12 }, (_, i) => bug({ id: `u${i}`, number: i + 3, title: "Avatar upload rejected", description: "A png is refused.", actual: "Unsupported format.", steps: null, environment: null, area: null, createdAt: "2026-12-05T10:00:00Z" }));
        const old = bug({ id: "b2", number: 2, title: "Cannot pay", description: "The Pay button is dead.", environment: null, area: null, steps: null, createdAt: "2026-01-01T10:00:00Z" });
        const { llm, calls } = scripted();
        await analyseBug(input({ llm, others: [...unrelated, old] }));
        expect(calls.find((c) => c.system.includes('"verdicts"'))!.prompt).toContain("Cannot pay");
    });

    it("an embedding model that loads but then fails ranks by keywords: the bug is still analysed and the older bug still offered", async () => {
        const unrelated = Array.from({ length: 12 }, (_, i) => bug({ id: `u${i}`, number: i + 3, title: "Avatar upload rejected", description: "A png is refused.", actual: "Unsupported format.", steps: null, environment: null, area: null, createdAt: "2026-12-05T10:00:00Z" }));
        const old = bug({ id: "b2", number: 2, title: "Cannot pay", description: "The Pay button is dead.", environment: null, area: null, steps: null, createdAt: "2026-01-01T10:00:00Z" });
        const { llm, calls } = scripted();
        const was = process.env.TRIAGE_EMBEDDINGS;
        process.env.TRIAGE_EMBEDDINGS = "on";
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
            await analyseBug(input({ llm, others: [...unrelated, old] }));
        } finally {
            process.env.TRIAGE_EMBEDDINGS = was;
            warn.mockRestore();
        }
        expect(calls.find((c) => c.system.includes('"verdicts"'))!.prompt).toContain("Cannot pay");
    });

    it("never offers again a bug a person said is not this one's duplicate, and never returns it as a match", async () => {
        const rejected = bug({ id: "b2", number: 2, actual: "TypeError: x is not a function" });
        const plain = (id: string, n: number) => bug({ id, number: n, title: "Cannot pay", description: "The Pay button is dead.", environment: null, area: null, steps: null });
        const { llm, calls } = scripted();
        const r = await analyseBug(input({ llm, bug: bug({ id: "b1", number: 1, actual: "TypeError: x is not a function" }), others: [rejected, plain("b3", 3), plain("b4", 4)], rejected: new Set(["b2", "b4"]) }));
        expect(r.matches).toEqual([]);
        const compare = calls.find((c) => c.system.includes('"verdicts"'))!.prompt;
        expect(compare).toContain("b3");
        expect(compare).not.toContain("b2");
        expect(compare).not.toContain("b4");
    });

    it("sends each duplicate candidate as a short digest, and the bug itself in full", async () => {
        const long = (tag: string) => `${tag} ${"word ".repeat(500)}${tag}-END`;
        const other = bug({ id: "b2", number: 2, title: "Cannot pay", description: long("cand-desc"), actual: long("cand-actual"), steps: "1. a\n2. b\n3. c\n4. d\n5. e\n6. step-six" });
        const { llm, calls } = scripted();
        await analyseBug(input({ llm, bug: bug({ id: "b1", number: 1, description: long("own-desc") }), others: [other] }));
        const compare = calls.find((c) => c.system.includes('"verdicts"'))!.prompt;
        expect(compare).toContain("own-desc-END");
        expect(compare).toContain("Cannot pay");
        for (const cut of ["cand-desc-END", "cand-actual-END", "step-six"]) expect(compare).not.toContain(cut);
    });

    it("tells the matches before the AI analysis, so a failed analysis does not lose them", async () => {
        const other = bug({ id: "b2", number: 2, actual: "TypeError: x is not a function" });
        const { llm } = scripted([], "not json");
        let told: unknown;
        await expect(analyseBug(input({ llm, bug: bug({ id: "b1", number: 1, actual: "TypeError: x is not a function" }), others: [other], onMatches: (m) => (told = m) }))).rejects.toThrow();
        expect(told).toEqual([expect.objectContaining({ candidateId: "b2", kind: "likely", method: "system" })]);
    });

    it("gives the AI the newest earlier fixed bugs of the same area as history, not the first ones found", async () => {
        const fixed = (i: number, day: string) => bug({ id: `f${i}`, number: 10 + i, status: "fixed", rootCause: `cause-${i}`, createdAt: `2026-${day}T10:00:00Z` });
        const others = [...Array.from({ length: 12 }, (_, i) => fixed(i, "01-01")), fixed(99, "11-30")];
        const { llm, calls } = scripted();
        await analyseBug(input({ llm, others, settings: settings(["duplicates"]) }));
        expect(calls[0]!.prompt).toContain("cause-99");
    });

    it("a severity, priority or category a person set wins over the AI and the model", async () => {
        const { llm } = scripted();
        const r = await analyseBug(
            input({
                llm,
                bug: bug({ id: "b1", number: 1, severity: "low", priority: "P3", category: "ux" }),
                personSet: { severity: true, priority: true, category: true },
            }),
        );
        expect([r.severity, r.priority, r.category]).toEqual(["low", "P3", "ux"]);
    });

    it("suggests the member with the most fixed, verified or closed bugs in the same category; nobody without history", async () => {
        const members = [
            { id: "u1", name: "One" },
            { id: "u2", name: "Two" },
        ];
        const functional = { category: "functional" as const };
        const history: AnalyseInput["history"] = [
            { assigneeId: "u1", ...functional, status: "fixed" },
            { assigneeId: "u2", ...functional, status: "verified" },
            { assigneeId: "u2", ...functional, status: "closed" },
            { assigneeId: "u1", ...functional, status: "in_progress" },
            { assigneeId: "u1", category: "ui", status: "closed" },
            { assigneeId: "outsider", ...functional, status: "closed" },
        ];
        const { llm } = scripted();
        const suggested = async (h: AnalyseInput["history"]) => (await analyseBug(input({ llm, members, history: h }))).recommendations.find((x) => x.kind === "assignee")?.value;
        const v = await suggested(history);
        expect(v).toMatchObject({ userId: "u2", name: "Two" });
        expect(v!.reason).toContain("2");

        expect(await suggested([])).toBeUndefined();
        expect(await suggested([{ assigneeId: "u1", category: "ui", status: "closed" }])).toBeUndefined();
    });

    it("without an AI it returns the system part only", async () => {
        const other = bug({ id: "b2", number: 2, actual: "TypeError: x is not a function", description: "POST /api/pay fails" });
        const self = bug({ id: "b1", number: 1, category: "crash", actual: "TypeError: x is not a function", description: "POST /api/pay fails" });
        const r = await analyseBug(input({ bug: self, others: [other] }));
        expect(r.matches[0]).toMatchObject({ candidateId: "b2", kind: "exact", method: "system" });
        expect(r.recommendations.every((x) => x.model === null)).toBe(true);
        expect(r.recommendations.map((x) => x.kind).sort()).toEqual(["priority", "severity"]);
        expect(r.severity).toBe("high");
        expect(r.rootCause).toBeNull();
        expect(r.profile.errorSignature).toBe("typeerror: x is not a function");
    });
});

describe("analyseBug under load", () => {
    it("works out the facts of a large project's bugs once, not again for every bug a run analyses", async () => {
        // A run analyses up to 200 bugs against every other bug of the project; each long report takes a fraction of a millisecond to read.
        const long = (i: number) =>
            Array.from({ length: 30 }, (_, k) => `Step ${k} at https://shop.example/p/${(k + i) % 13} calls GET /api/v1/items/${k % 11}: TypeError: x is undefined at pay (app.js:${k}:1)`).join("\n");
        const others = Array.from({ length: 3000 }, (_, i) => bug({ id: `o${i}`, number: i + 2, description: long(i), actual: long(i + 1) }));
        const started = performance.now();
        for (let i = 0; i < 20; i++) await analyseBug(input({ bug: bug({ id: `n${i}`, number: 5000 + i }), others }));
        expect(performance.now() - started).toBeLessThan(8000);
    }, 120_000);
});
