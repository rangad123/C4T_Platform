/**
 * The clearer wording of one bug report: one AI call (same pattern as ai.ts: fenced data, a JSON answer, asked once more when unusable),
 * then a check in code that the rewrite adds no fact. Every number, address, quoted text, upper-case code and product or browser name of a
 * rewritten field must be in the original report (case ignored), or that field is dropped with a note; a part the report does not have
 * stays null; a field holding a redaction mask ("[email hidden]") is dropped too, so a mask never replaces the reporter's text; a rewrite
 * that lost much of the report is dropped whole. Nothing of the report or the answer is logged here.
 */
import { z } from "zod";
import { isLlmCallError } from "../../engine/llm/errors.js";
import { EMAIL_HIDDEN, HIDDEN } from "../../shared/redact-text.js";
import type { LlmClient } from "../../engine/llm/provider.js";
import { ANSWER_TOKENS, fenced, jsonOf, TriageAiAnswerError } from "./ai.js";
import type { TriageBugText } from "./extract.js";
import { PROMPT_VERSIONS, TRIAGE_PROMPTS } from "./prompts.js";

/** The rewritten parts; null when the model gave none or the part failed the no-invention check. */
export interface BugRewrite {
    title: string | null;
    description: string | null;
    steps: string | null;
    expected: string | null;
    actual: string | null;
    /** Why a part was left out (for example "the rewritten steps added 3.2.1, which the report does not say"). */
    notes: string[];
}

const FIELDS = ["title", "description", "steps", "expected", "actual"] as const;
type Field = (typeof FIELDS)[number];
const LABEL: Record<Field, string> = { title: "title", description: "description", steps: "steps", expected: "expected result", actual: "actual result" };

/** Below this share of the report's words the rewrite has lost content. */
export const MIN_WORD_SHARE = 0.4;

const text = (max: number) => z.preprocess((v) => (typeof v === "string" && v.trim() ? v.trim() : null), z.string().max(max).nullable());
const answerSchema = z.object({
    title: text(500),
    description: text(20_000),
    steps: text(20_000),
    expected: text(5000),
    actual: text(5000),
});
type Answer = z.infer<typeof answerSchema>;

async function ask(llm: LlmClient, prompt: string): Promise<Answer> {
    let cutOff = false;
    for (let attempt = 0; attempt < 2; attempt++) {
        let answer: string;
        try {
            answer = await llm.text({ system: TRIAGE_PROMPTS.rewrite[PROMPT_VERSIONS.rewrite]!, prompt, maxOutputTokens: ANSWER_TOKENS, purpose: "analysis", effort: "low", cutOffFails: true });
        } catch (e) {
            if (!(isLlmCallError(e) && e.cls === "bad_output")) throw e;
            const whole = answerSchema.safeParse(jsonOf(e.partial ?? ""));
            if (whole.success) return whole.data;
            cutOff = true;
            continue;
        }
        cutOff = false;
        const parsed = answerSchema.safeParse(jsonOf(answer));
        if (parsed.success) return parsed.data;
    }
    throw new TriageAiAnswerError(cutOff);
}

const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Browsers, systems and devices a model likes to add to a report. */
const PRODUCT = /\b(?:chrome|chromium|firefox|safari|edge|opera|brave|internet explorer|windows|macos|mac os|os x|linux|ubuntu|android|ios|ipados|iphone|ipad|pixel|samsung|galaxy|huawei|xiaomi)\b/gi;

/** The facts of a text the guard checks: numbers, addresses, quoted text, upper-case codes, product names and mid-sentence capitalised words. */
function factsOf(s: string): string[] {
    // A list number the rewrite put in front of a step is structure, not a fact.
    const body = s.replace(/^\s*\d+[.)]\s+/gm, "");
    const urls = body.match(/\bhttps?:\/\/[^\s<>"')\]]+|\bwww\.[^\s<>"')\]]+/gi) ?? [];
    const rest = urls.reduce((t, u) => t.replace(u, " "), body);
    const quoted = [...rest.matchAll(/"([^"\n]{1,200})"|“([^”\n]{1,200})”/g)].map((m) => (m[1] ?? m[2])!.trim()).filter(Boolean);
    const numbers = rest.match(/\d+(?:[.,:]\d+)*/g) ?? [];
    const codes = rest.match(/\b[A-Z][A-Z0-9_]+\b/g) ?? [];
    const products = rest.match(PRODUCT) ?? [];
    // A capitalised word that does not start a sentence, line or list item is likely a name.
    // The whole word, so a CamelCase name the report quotes ("TypeError") is compared as itself, never as "Type".
    const names = [...rest.matchAll(/(?<=[\p{L}\p{N},;)] )\p{Lu}[\p{L}\p{N}]+(?![\p{L}\p{N}])/gu)].map((m) => m[0]);
    return [...urls, ...quoted, ...numbers, ...codes, ...products, ...names];
}

/** The facts of `rewritten` the original does not contain (case ignored; numbers and words compared whole). */
export function addedFacts(rewritten: string, original: string): string[] {
    const lower = original.toLowerCase().replace(/\s+/g, " ");
    const known = new Set([...words(original), ...(original.match(/\d+(?:[.,:]\d+)*/g) ?? [])]);
    const added = factsOf(rewritten).filter((f) => {
        const k = f.toLowerCase().replace(/\s+/g, " ");
        // One word or number is compared whole ("12" is not in "120"); a phrase, address or code as text.
        return /^[\p{L}\p{N}.,:]+$/u.test(k) ? !known.has(k) : !lower.includes(k);
    });
    return [...new Set(added)];
}

/** The model's rewrite after the no-invention, missing-part and lost-content checks. */
export function guardRewrite(bug: TriageBugText, answer: Answer): BugRewrite {
    const original = [bug.title, bug.description, bug.steps, bug.expected, bug.actual, bug.environment, bug.area].filter(Boolean).join("\n");
    const out: BugRewrite = { title: null, description: null, steps: null, expected: null, actual: null, notes: [] };
    const body = (r: { description: string | null; steps: string | null; expected: string | null; actual: string | null }) =>
        words([r.description, r.steps, r.expected, r.actual].filter(Boolean).join(" ")).length;
    const before = body(bug);
    if (before > 0 && body(answer) < before * MIN_WORD_SHARE) {
        out.notes.push("The rewrite left out much of the report, so the original wording is kept.");
        return out;
    }
    for (const f of FIELDS) {
        const value = answer[f];
        if (!value) continue;
        if (f !== "title" && !bug[f]?.trim()) {
            out.notes.push(`The rewrite filled in the ${LABEL[f]}, which the report does not have; it was left out.`);
            continue;
        }
        // The model saw the redacted report: a mask it copied would replace the reporter's real text in the work item.
        if (value.includes(HIDDEN) || value.includes(EMAIL_HIDDEN)) {
            out.notes.push(`The rewritten ${LABEL[f]} holds text hidden for privacy before the AI saw it; the original is kept.`);
            continue;
        }
        const added = addedFacts(value, original);
        if (added.length) {
            out.notes.push(`The rewritten ${LABEL[f]} added ${added.map((a) => `"${a}"`).join(", ")}, which the report does not say; the original is kept.`);
            continue;
        }
        out[f] = value;
    }
    return out;
}

/**
 * The clearer wording of `bug`. `missing` names what a developer still needs (the model is told, so it does not fill it in). Throws
 * TriageAiAnswerError when the answer cannot be used twice; transport and key errors are thrown as the LlmClient threw them.
 */
export async function rewriteBug(llm: LlmClient, bug: TriageBugText, missing: string[]): Promise<BugRewrite> {
    const report = { title: bug.title, description: bug.description, steps: bug.steps, expected: bug.expected, actual: bug.actual, environment: bug.environment, area: bug.area };
    const prompt = `${fenced(JSON.stringify({ report, missing }))}\nAnswer with the JSON object now.`;
    return guardRewrite(bug, await ask(llm, prompt));
}
