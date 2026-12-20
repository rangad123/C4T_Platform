/**
 * The objective a planned test's finding bears on (testing-engine Phase 3 E7: every candidate finding names its objective). A planned
 * test (the page walk, no objective pursued) checks the same stated sources objectives are made from, so its finding names the objective
 * of that source, with the id `objectivesFrom` gives it (the same objective in every analysis), and no operator (none was applied):
 *
 *   1. the stated source its failing check cites, when that is a rule an objective is made from;
 *   2. for `expected:<n>`, a rule that expected result cites by its ref;
 *   3. else the stated workflow its journey names (the planner sets the journey to a workflow's name, planner.ts rulesForScenario).
 *
 * Nothing else is guessed: a finding none of these names keeps no objective (an E7 gap that stays visible). No AI.
 */
import type { AppKnowledge } from "../planning/planner.js";
import { cites } from "../requirements/cites.js";
import type { CandidateFindingInput } from "./finding.js";
import { MAX_OBJECTIVES, objectivesFrom } from "./objectives.js";

const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const EXPECTED = /^expected:([1-9]\d{0,2})$/;

export function plannedObjective(
    scenario: { journey?: string; expectedResults: readonly string[] },
    k: Pick<AppKnowledge, "rules" | "workflows" | "objectiveInputs"> | undefined,
    /** The stated source of the failing check (defectFinding's `source`); null for an observed-only finding. */
    source: string | null,
): CandidateFindingInput["objective"] {
    if (!k) return null;
    const { objectives } = objectivesFrom(k.objectiveInputs ?? { pages: [], transitions: [], workflowSteps: [] }, k.rules, k.workflows, { maxObjectives: MAX_OBJECTIVES, budget: { steps: 1, minutes: 1, tokens: 1 } });
    const rules = objectives.filter((o) => o.kind === "rule");
    const n = source ? EXPECTED.exec(source.trim())?.[1] : undefined;
    const text = n ? scenario.expectedResults[Number(n) - 1] : undefined;
    const rule = source && !n ? rules.find((o) => norm(o.source.ref) === norm(source)) : text !== undefined ? rules.find((o) => cites(text, o.source.ref)) : undefined;
    const journey = scenario.journey ? norm(scenario.journey).toLowerCase() : "";
    const flow = journey ? k.workflows.find((w) => norm(w.name).toLowerCase() === journey) : undefined;
    const o = rule ?? (flow ? objectives.find((x) => x.kind === "workflow" && norm(x.source.ref) === norm(flow.id)) : undefined);
    return o ? { id: o.id, kind: o.kind, source: o.source.ref.slice(0, 300) } : null;
}
