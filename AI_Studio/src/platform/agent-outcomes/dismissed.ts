import { CandidateFindingStore } from "../findings/candidate-finding-store.js";
import type { AgentOutcomeCtx } from "./types.js";

/** The tests a person marked "not a bug" (a finding of theirs in that state), each with the sentence the page shows. */
export async function dismissedTests(ctx: AgentOutcomeCtx): Promise<Map<string, string>> {
    const store = new CandidateFindingStore(ctx.p.sql);
    const out = new Map<string, string>();
    for (const f of await store.inStates(ctx.projectId, ["not_a_bug"])) {
        if (!f.testId) continue;
        const why = (await store.history(ctx.projectId, f.id)).filter((e) => e.to === "not_a_bug").at(-1)?.reason;
        out.set(f.testId, `A person marked this not a bug${why ? `: ${why}` : "."}`);
    }
    return out;
}
