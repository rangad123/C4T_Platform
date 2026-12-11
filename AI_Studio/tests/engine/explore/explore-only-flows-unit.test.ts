/**
 * Workflows no source states (inferred, not rejected) steer exploration only (owner decision: a guessed workflow never reaches the test
 * writer). The objective inputs carry only an opaque ref and the pages of their steps; the objective built from them visits those pages,
 * explore-only, last; and nothing of the workflow (its id, name, steps, pre- or postconditions) is in the pursuit the writer is given or
 * in the rules it gets. A stated workflow keeps its own objective; a workflow without pages gives nothing. Pure: no browser, no AI.
 */
import { describe, expect, it } from "vitest";
import { isExploreOnly } from "../../../src/engine/explore/objectives.js";
import { objectivePursuits } from "../../../src/engine/orchestrator.js";
import { exploreRef, objectiveInputsOf, rulesForScenario, usableWorkflows, type AppKnowledge } from "../../../src/engine/planning/planner.js";

const pages = [
    { id: "p-notes", path: "/notes", forms: [] },
    { id: "p-shared", path: "/notes/n3", forms: [] },
    { id: "p-new", path: "/notes/new", forms: [] },
];
const guessed = {
    id: "journey-9-SENTINEL-ID-view-shared",
    name: "SENTINEL-NAME View a note a colleague shared",
    steps: [
        { order: 1, action: "SENTINEL-STEP open the list", page: "p-notes" },
        { order: 2, action: "SENTINEL-STEP open the shared note", page: "p-shared" },
    ],
    preconditions: ["SENTINEL-PRE a colleague shared a note"],
    postconditions: ["SENTINEL-POST the shared note is shown"],
    sourceType: "inferred" as const,
};
const stated = { id: "wf-new", name: "Create a note", steps: [{ order: 1, action: "Create", page: "p-new" }], preconditions: [], postconditions: ["The note is created"], sourceType: "requirement" as const };
const noPages = { ...guessed, id: "wf-nopages", steps: [{ order: 1, action: "SENTINEL-STEP elsewhere" }] };
const SENTINELS = ["SENTINEL", "journey-9", "View a note a colleague shared", "colleague"];

/** What platform/runs/job-runner.ts appKnowledgeOf builds: the stated workflows, and only the pages of the others. */
function knowledge(): AppKnowledge {
    const all = [stated, guessed, noPages];
    const usable = usableWorkflows(all);
    const model = { pages: pages.map((p) => ({ ...p, forms: [] })), transitions: [], navigation: [] } as never;
    return {
        modelVersionId: "v1",
        rules: [],
        workflows: usable.map((w) => ({ id: w.id, name: w.name, steps: w.steps.map((s) => ({ order: s.order, action: s.action })), preconditions: w.preconditions, postconditions: w.postconditions, sourceType: w.sourceType })),
        objectiveInputs: objectiveInputsOf(model, usable, all.filter((w) => !usable.includes(w))),
    };
}
const opts = { maxObjectives: 50, steps: 20, perObjective: { minutes: 5, tokens: 50_000 }, dataChanges: true, dataOperators: false, requiresAuth: true };

describe("explore-only objectives for workflows no source states", () => {
    it("the inputs carry an opaque ref and the step pages only; a workflow without pages gives nothing", () => {
        const k = knowledge();
        expect(k.objectiveInputs!.exploreFlows).toEqual([{ ref: exploreRef(guessed.id), paths: ["/notes", "/notes/n3"] }]);
        for (const s of SENTINELS) expect(JSON.stringify(k)).not.toContain(s);
    });

    it("its objective visits those pages, last and never stated; nothing of the workflow is in the pursuit or the writer's rules", () => {
        const k = knowledge();
        const built = objectivePursuits(k, opts);
        const explore = built.objectives.filter(isExploreOnly);
        expect(explore).toHaveLength(1);
        expect(explore[0]).toMatchObject({ kind: "workflow", source: { ref: exploreRef(guessed.id), evidence: "/notes" }, stated: false, operators: ["as_stated"] });
        expect(built.objectives.at(-1)).toEqual(explore[0]);
        // The stated workflow keeps its own objective, with its stated outcome.
        expect(built.objectives.find((o) => o.source.ref === "wf-new")?.expected).toContain("The note is created");

        const pursuits = built.pursuits.filter((p) => p.objective.id === explore[0]!.id);
        expect(pursuits).toHaveLength(1);
        const scenario = pursuits[0]!.scenario;
        expect(scenario.startPath).toBe("/notes");
        expect(scenario.title).toBe('Explore: pages from "/notes"');
        expect(scenario.expectedResults).toEqual([`"Each of these pages opens: \\"/notes\\" -> \\"/notes/n3\\""`]);
        // No source to cite: a check of it is never a stated (captured) check.
        expect(scenario.expectedResults[0]).not.toContain("(source:");
        expect(scenario.preconditions).toEqual([]);
        // Everything the writer is given for this pursuit: the scenario (title, description, expected results, preconditions) and its rules.
        expect(rulesForScenario(scenario, k)).toEqual([]);
        for (const s of SENTINELS) expect(JSON.stringify(pursuits)).not.toContain(s);
    });
});
