/**
 * The triage rules golden cases (tests/fixtures/triage-golden.json), shared with Crowd4Test's api/tests/triage/golden.test.ts: both
 * systems' copies of extraction, duplicate scoring, the evidence check and priority must give these same answers.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { rowsOf, verifiedEvidence, type EvidenceRef } from "../../../src/platform/triage/evidence.js";
import { extractEndpoints, extractErrorSignature, extractUrls } from "../../../src/platform/triage/extract.js";
import { assessPriority, type PriorityFacts } from "../../../src/platform/triage/priority.js";
import { scoreDeterministic, stepsFingerprint, type MatchFacts } from "../../../src/platform/triage/score.js";
import type { Category, Priority, Severity } from "../../../src/platform/triage/types.js";

interface Side {
    text: string;
    steps?: string;
    components?: string[];
}
interface Golden {
    signatures: { text: string; expected: string | null }[];
    matches: { name: string; a: Side; b: Side; kind: string | null; confidence?: number }[];
    evidence: { report: Record<string, string>; cases: { name: string; ref: EvidenceRef; kept: boolean }[] };
    priority: {
        name: string;
        facts: {
            severity: Severity;
            category: Category | null;
            flags?: string[];
            recurrenceCount?: number;
            aiSeverity?: { severity: Severity; confidence: number };
            aiPriority?: { priority: Priority; confidence: number };
            aiCategory?: { category: Category; confidence: number };
        };
        expected: { severity: Severity; priority: Priority; score: number; category: Category | null };
    }[];
}
const golden = JSON.parse(readFileSync(new URL("../../fixtures/triage-golden.json", import.meta.url), "utf8")) as Golden;

function matchFacts(bugId: string, s: Side): MatchFacts {
    return {
        bugId,
        errorSignature: extractErrorSignature(s.text),
        urls: extractUrls(s.text),
        endpoints: extractEndpoints(s.text),
        stackFrames: [],
        components: s.components ?? [],
        stepsKey: stepsFingerprint(s.steps),
        duplicateOfId: null,
    };
}

describe("triage golden cases", () => {
    it.each(golden.signatures)("signature of $text", ({ text, expected }) => {
        expect(extractErrorSignature(text)).toBe(expected);
    });

    it.each(golden.matches)("$name", ({ a, b, kind, confidence }) => {
        const v = scoreDeterministic(matchFacts("a", a), matchFacts("b", b));
        expect(v && { kind: v.kind, confidence: v.confidence }).toEqual(kind ? { kind, confidence } : null);
    });

    const { bugId, ...fields } = golden.evidence.report;
    const rows = rowsOf({
        reports: [
            {
                bugId: bugId!,
                reference: "B-1",
                title: fields.title!,
                description: null,
                stepsToReproduce: fields.stepsToReproduce ?? null,
                expectedResult: null,
                actualResult: fields.actualResult ?? null,
                environment: null,
                featureName: null,
                severity: null,
                category: null,
                status: "new",
                profile: null,
            },
        ],
    });
    it.each(golden.evidence.cases)("evidence: $name", ({ ref, kept }) => {
        expect(verifiedEvidence(rows, [ref]).length).toBe(kept ? 1 : 0);
    });

    it.each(golden.priority)("priority: $name", ({ facts, expected }) => {
        const f: PriorityFacts = {
            bugId: "b1",
            severity: facts.severity,
            category: facts.category,
            missingInfo: [],
            recurrenceCount: facts.recurrenceCount ?? 0,
            aiFlags: (facts.flags ?? []).map((flag) => ({ flag: flag as PriorityFacts["aiFlags"][number]["flag"], evidence: [] })),
            aiSeverity: facts.aiSeverity ?? null,
            aiPriority: facts.aiPriority ?? null,
            aiCategory: facts.aiCategory ?? null,
            aiConfidences: [],
            human: { severity: null, priority: null, category: null },
        };
        const a = assessPriority(f);
        expect({ ...a.recommended, category: a.category }).toEqual(expected);
    });
});
