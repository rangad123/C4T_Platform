/**
 * The AI half of Bug Triage (port of Crowd4Test's triage ai/client.ts parsing), in process on the person's own LlmClient. The bugs go
 * in as fenced data; the answer is read as the first JSON object (an analysis is asked for once more when its shape is wrong), and every item keeps
 * only the evidence that really is in the data. Nothing of the bugs or the answer is logged here.
 */
import { z } from "zod";
import { isLlmCallError } from "../../engine/llm/errors.js";
import type { LlmClient } from "../../engine/llm/provider.js";
import { checkedImpact, evidenceRefSchema, rowsOf, verifiedEvidence, type AiInput, type EvidenceRef } from "./evidence.js";
import { PROMPT_VERSIONS, TRIAGE_PROMPTS } from "./prompts.js";
import type { Category, MatchKind, Severity } from "./types.js";

export const INVALID_MESSAGE = "The AI answered in a form that could not be used, so nothing was saved. Try again.";
/**
 * The longest answer of one triage call, thinking included. A full analysis measured about 1,000 tokens of compact JSON (MiniMax, 2026-12-06),
 * a comparison less; the rest is room for a model that must think a little.
 */
export const ANSWER_TOKENS = 2500;

/** The AI's last answer could not be used: in a wrong form, or (`cutOff`) cut off at ANSWER_TOKENS. Transport and key errors are thrown as the LlmClient threw them. */
export class TriageAiAnswerError extends Error {
    constructor(readonly cutOff = false) {
        super(INVALID_MESSAGE);
    }
}

/** The first JSON object in a model's answer: skips `<think>` text and code fences, and stops where that object closes. */
export function jsonOf(text: string): unknown {
    const body = text.replace(/<think>[\s\S]*?<\/think>/gi, "");
    const start = body.indexOf("{");
    let depth = 0;
    let inString = false;
    for (let i = start; i >= 0 && i < body.length; i++) {
        const c = body[i];
        if (inString) {
            if (c === "\\") i++;
            else if (c === '"') inString = false;
        } else if (c === '"') inString = true;
        else if (c === "{") depth++;
        else if (c === "}" && --depth === 0) {
            try {
                return JSON.parse(body.slice(start, i + 1));
            } catch {
                return undefined;
            }
        }
    }
    return undefined;
}

/** The data inside the <reports> fence; repeated, so a nested "</rep</reports>orts>" cannot rebuild a tag. */
export function fenced(data: string): string {
    let d = data;
    for (let before = ""; before !== d;) {
        before = d;
        d = d.replace(/<\s*\/?\s*reports\b[^>]*>/gi, "");
    }
    return `<reports>\n${d}\n</reports>`;
}

// ─── answer shapes (the prompts' upper-case words, read case-insensitively) ─────────────────────────────────────────────

const word = <const T extends readonly [string, ...string[]]>(values: T) => z.preprocess((v) => (typeof v === "string" ? v.trim().toUpperCase() : v), z.enum(values));
const lower = <T extends string>(v: string) => v.toLowerCase() as T;
const quotedRef = evidenceRefSchema.extend({ quote: z.string().min(1).max(300) });
const SEVERITY = word(["CRITICAL", "HIGH", "MEDIUM", "LOW"]).transform((v) => lower<Severity>(v));
const IMPACT_FLAGS = ["DATA_LOSS", "SECURITY", "FINANCIAL_LOSS", "BLOCKS_WORKFLOW", "WORKAROUND"] as const;
export type ImpactFlag = (typeof IMPACT_FLAGS)[number];

const values = {
    summary: z.object({ text: z.string().min(1).max(4000) }),
    classification: z.object({
        category: word(["CRASH", "APP_FREEZE", "FUNCTIONAL", "UI", "UX", "SECURITY", "PERFORMANCE", "OTHER"]).transform((v) => lower<Category>(v)),
        area: z.string().max(200).optional(),
    }),
    root_cause: z.object({ hypothesis: z.string().min(1).max(4000), component: z.string().max(200).optional() }),
    impact: z.object({
        text: z.string().min(1).max(4000),
        areas: z.array(z.string().max(200)),
        roles: z
            .array(z.object({ role: z.string().min(1).max(100), evidence: quotedRef }))
            .max(10)
            .optional(),
        flags: z
            .array(z.object({ flag: word(IMPACT_FLAGS), evidence: quotedRef }))
            .max(5)
            .optional(),
    }),
    severity: z.object({ severity: SEVERITY }),
    priority: z.object({ priority: word(["P0", "P1", "P2", "P3"]) }),
    missing_info: z.object({ items: z.array(z.string().max(300)) }),
    // hours (analyse/5): optional, and an unusable one is dropped without losing the steps.
    investigation: z.object({ steps: z.array(z.string().max(500)), hours: z.number().positive().max(1000).optional().catch(undefined) }),
};
export type AiKind = keyof typeof values;

const itemOf = <T extends z.ZodTypeAny>(value: T) =>
    z.object({
        value,
        rationale: z.string().min(1).max(4000),
        evidence: z.array(evidenceRefSchema).min(1),
        confidence: z.number().int().min(0).max(100),
    });
type ItemOf<K extends AiKind> = { value: z.infer<(typeof values)[K]>; rationale: string; evidence: EvidenceRef[]; confidence: number };
export type AiAnalysis = { [K in AiKind]?: ItemOf<K> };

/** Each asked kind is read on its own and an invalid one is left out, so one bad item does not lose the rest; none usable is a bad shape. */
const analysisAnswer = (kinds: AiKind[]) =>
    z.record(z.string(), z.unknown()).transform((answer, ctx) => {
        const kept: Record<string, unknown> = {};
        for (const kind of kinds) {
            const read = itemOf(values[kind]).safeParse(answer[kind.toUpperCase()]);
            if (read.success) kept[kind] = read.data;
        }
        if (Object.keys(kept).length === 0) {
            ctx.addIssue({ code: "custom", message: "No usable item." });
            return z.NEVER;
        }
        return kept as AiAnalysis;
    });

const MATCH_WORDS = { EXACT_DUPLICATE: "exact", LIKELY_DUPLICATE: "likely", RELATED: "related", INDEPENDENT: "independent" } as const satisfies Record<
    string,
    MatchKind
>;
const compareAnswer = z.object({
    verdicts: z.array(
        z.object({
            candidateBugId: z.string(),
            kind: word(["EXACT_DUPLICATE", "LIKELY_DUPLICATE", "RELATED", "INDEPENDENT"]).transform((v) => MATCH_WORDS[v]),
            confidence: z.number().int().min(0).max(100),
            explanation: z.string().min(1).max(2000),
            evidence: z.array(evidenceRefSchema).min(1),
        }),
    ),
});
export type AiVerdict = z.infer<typeof compareAnswer>["verdicts"][number];

async function ask<T>(llm: LlmClient, system: string, prompt: string, schema: z.ZodType<T>, attempts = 2): Promise<T> {
    let cutOff = false;
    for (let attempt = 0; attempt < attempts; attempt++) {
        let text: string;
        try {
            // Short JSON extraction: thinking models are asked to think little (engine/llm/effort.ts).
            text = await llm.text({ system, prompt, maxOutputTokens: ANSWER_TOKENS, purpose: "analysis", effort: "low", cutOffFails: true });
        } catch (e) {
            if (!(isLlmCallError(e) && e.cls === "bad_output")) throw e;
            // A model may write the whole answer, then start it again until the limit: the first object is complete.
            const whole = schema.safeParse(jsonOf(e.partial ?? ""));
            if (whole.success) return whole.data;
            cutOff = true;
            continue;
        }
        cutOff = false;
        const parsed = schema.safeParse(jsonOf(text));
        // A model sometimes answers in the wrong form, or thinks past the limit; once more usually gets a usable answer.
        if (parsed.success) return parsed.data;
    }
    throw new TriageAiAnswerError(cutOff);
}

/** AI recommendations of the asked kinds, each with only the evidence that is in `input`; an item left without any is dropped. */
export async function analyseWithAi(llm: LlmClient, input: AiInput, kinds: AiKind[]): Promise<{ model: string; promptVersion: string; items: AiAnalysis }> {
    const promptVersion = PROMPT_VERSIONS.analyse;
    const prompt = `${fenced(JSON.stringify(input))}\nAnswer with the JSON object now, using only these keys: ${kinds.map((k) => k.toUpperCase()).join(", ")}.`;
    const answer = await ask(llm, TRIAGE_PROMPTS.analyse[promptVersion]!, prompt, analysisAnswer(kinds));
    const rows = rowsOf(input);
    const items: AiAnalysis = {};
    for (const kind of kinds) {
        const item = answer[kind];
        if (!item) continue;
        const evidence = verifiedEvidence(rows, item.evidence);
        if (!evidence.length) continue;
        const value = kind === "impact" ? checkedImpact(rows, (item as ItemOf<"impact">).value) : item.value;
        Object.assign(items, { [kind]: { ...item, value, evidence } });
    }
    return { model: llm.modelName, promptVersion, items };
}

/**
 * The model's verdicts about the candidates that were sent, citing rows that were sent; feed them to mergeAiVerdicts. Asked once: the
 * comparison is optional (the system matches stand without it), and a long comparison cut off at the answer limit is cut off again.
 */
export async function compareWithAi(llm: LlmClient, bug: AiInput, candidates: AiInput[]): Promise<AiVerdict[]> {
    const prompt = `${fenced(JSON.stringify({ report: bug, candidates }))}\nAnswer with the JSON object now.`;
    const answer = await ask(llm, TRIAGE_PROMPTS.compare[PROMPT_VERSIONS.compare]!, prompt, compareAnswer, 1);
    const ownRows = rowsOf(bug);
    // Only verdicts about a candidate that was sent that quote that candidate; a duplicate claim must quote the bug too.
    return answer.verdicts.flatMap((v) => {
        const candidate = candidates.find((c) => c.reports.some((r) => r.bugId === v.candidateBugId));
        if (!candidate) return [];
        const own = verifiedEvidence(ownRows, v.evidence);
        const theirs = verifiedEvidence(rowsOf(candidate), v.evidence);
        if (!theirs.length || ((v.kind === "exact" || v.kind === "likely") && !own.length)) return [];
        return [{ ...v, evidence: [...own, ...theirs] }];
    });
}
