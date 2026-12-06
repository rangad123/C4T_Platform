/**
 * One bug's triage (src/platform/triage/analyse.ts) with a scripted LlmClient (never a real model): an option that is off is neither
 * asked of the AI nor returned, the AI never makes an exact duplicate, a value a person set wins, and the assignee suggestion is the
 * member who fixed most bugs of the same category, nobody without history.
 */
import { describe, expect, it } from "vitest";
import type { LlmClient } from "../src/engine/llm/provider.js";
import { analyseBug, type AnalyseInput, type TriageBugInput } from "../src/platform/triage/analyse.js";
import { DEFAULT_TRIAGE_SETTINGS, type TriageOption, type TriageSettings } from "../src/platform/triage/types.js";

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

/** Answers the analyse prompt with ANALYSIS and the compare prompt with `verdicts`; records every prompt. */
function scripted(verdicts: unknown[] = []) {
    const calls: { system: string; prompt: string }[] = [];
    const llm = {
        modelName: "scripted",
        async text(args: { system: string; prompt: string }) {
            calls.push(args);
            return JSON.stringify(args.system.includes('"verdicts"') ? { verdicts } : ANALYSIS);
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
                evidence: [{ type: "bug", id: "b2", field: "description", quote: "button is dead" }],
            },
        ]);
        const r = await analyseBug(input({ llm, others: [other] }));
        expect(calls.some((c) => c.system.includes('"verdicts"'))).toBe(true);
        expect(r.matches).toHaveLength(1);
        expect(r.matches[0]).toMatchObject({ candidateId: "b2", kind: "likely", method: "ai" });
        expect(r.matches[0]!.confidence).toBeLessThan(90);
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
