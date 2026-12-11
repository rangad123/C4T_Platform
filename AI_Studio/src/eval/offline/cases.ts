/**
 * An offline check of written test cases (the Test Case Generation agent's requirements-only writer, engine/manual/generate.ts): are they
 * well formed (steps, each with what should happen), is every requirement covered, and does any case name a requirement that was not
 * sent. `checkWrittenCases` reads any set of written cases; `scoreWrittenCases` sends the fixture answer (eval/written-cases.json)
 * through the writer with a scripted model, so a change to its prompt schema or cleaning is measured without a model call.
 */
import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../../config.js";
import type { LlmClient } from "../../engine/llm/provider.js";
import { generateCasesForBatch, type GeneratedCase, type RequirementForCases } from "../../engine/manual/generate.js";

export const WRITTEN_CASES_FILE = path.join(REPO_ROOT, "eval/written-cases.json");

export interface CaseCheck {
    cases: number;
    /** Requirements with at least one case / all requirements. */
    coverage: number;
    /** Cases with at least one step, every step with an action and what should happen / all cases. */
    wellFormed: number;
    /** Cases naming a requirement that is not one of `requirements` (must be 0). */
    invented: number;
    /** One plain line per problem, for the person reading the result. */
    problems: string[];
}

export function checkWrittenCases(requirements: readonly RequirementForCases[], cases: readonly GeneratedCase[]): CaseCheck {
    const ids = new Set(requirements.map((r) => r.id));
    const problems: string[] = [];
    let wellFormed = 0;
    let invented = 0;
    for (const c of cases) {
        if (!ids.has(c.requirementId)) {
            invented++;
            problems.push(`“${c.input.title}” names a requirement that was not given (${c.requirementId}).`);
        }
        const steps = c.input.steps ?? [];
        if (steps.length === 0) problems.push(`“${c.input.title}” has no steps.`);
        else if (steps.some((s) => !s.action.trim() || !s.expected.trim())) problems.push(`“${c.input.title}” has a step without what should happen.`);
        else wellFormed++;
    }
    const covered = new Set(cases.map((c) => c.requirementId));
    for (const r of requirements) if (!covered.has(r.id)) problems.push(`${r.ref} has no case.`);
    return {
        cases: cases.length,
        coverage: requirements.length ? requirements.filter((r) => covered.has(r.id)).length / requirements.length : 1,
        wellFormed: cases.length ? wellFormed / cases.length : 1,
        invented,
        problems,
    };
}

export async function scoreWrittenCases(file = WRITTEN_CASES_FILE): Promise<CaseCheck> {
    const fixture = JSON.parse(fs.readFileSync(file, "utf8")) as { requirements: RequirementForCases[]; answer: unknown };
    const scripted = { modelName: "scripted", object: async () => fixture.answer } as unknown as LlmClient;
    const cases = await generateCasesForBatch(scripted, fixture.requirements, { address: "https://shop.test", platform: "web" });
    return checkWrittenCases(fixture.requirements, cases);
}
