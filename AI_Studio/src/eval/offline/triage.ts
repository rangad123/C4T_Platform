/**
 * Bug triage duplicates, scored offline on a labelled set (eval/triage-duplicates.json): bugs in the order they were filed, a re-report
 * naming the bug it repeats (`duplicateOf`). No model is called; what is scored is what decides before the model:
 *   - the rule matcher (platform/triage/score.ts): every bug against every earlier one, as analyse.ts does. "exact" merges without a
 *     person, so its precision is the one that matters most; "exact or likely" is what a person is shown as a probable duplicate.
 *   - candidate selection: is the original among the bugs the AI is asked to compare (the rule matches kept, then the AI_POOL closest,
 *     picked as analyse.ts does by similar.ts closest())? Scored with TRIAGE_EMBEDDINGS=off (keyword ranking), so it stays offline.
 * Severity is not scored: without the model a bug's severity is the one it was filed with.
 */
import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../../config.js";
import { AI_POOL, MATCHES_KEPT, matchFactsOf, type TriageBugInput } from "../../platform/triage/analyse.js";
import { closest } from "../../platform/triage/similar.js";
import { compareVerdicts, scoreDeterministic, type Verdict } from "../../platform/triage/score.js";

export const TRIAGE_SET_FILE = path.join(REPO_ROOT, "eval/triage-duplicates.json");

export interface LabelledBug {
    id: string;
    title: string;
    description?: string;
    steps?: string;
    actual?: string;
    duplicateOf?: string;
}

export interface PairScore {
    predicted: number;
    correct: number;
    /** correct / predicted; 1 when nothing was predicted. */
    precision: number;
    /** correct / labelled duplicate pairs. */
    recall: number;
}

export interface TriageScore {
    bugs: number;
    duplicates: number;
    exact: PairScore;
    exactOrLikely: PairScore;
    /** Share of re-reports whose original reaches the rule matcher's kept matches or the AI's candidates. */
    candidates: { closest: number };
}

export function loadTriageSet(file = TRIAGE_SET_FILE): LabelledBug[] {
    return JSON.parse(fs.readFileSync(file, "utf8")) as LabelledBug[];
}

function asInput(b: LabelledBug): TriageBugInput {
    // Only what the matcher reads; the label is not passed on (duplicateOf on a bug is a person's link, which would give the answer away).
    return { id: b.id, title: b.title, description: b.description ?? null, steps: b.steps ?? null, expected: null, actual: b.actual ?? null, environment: null, area: null, duplicateOf: null } as unknown as TriageBugInput;
}

const pairScore = (predicted: number, correct: number, labelled: number): PairScore => ({ predicted, correct, precision: predicted ? correct / predicted : 1, recall: labelled ? correct / labelled : 1 });

export async function scoreTriage(set: LabelledBug[] = loadTriageSet()): Promise<TriageScore> {
    const facts = set.map((b) => matchFactsOf(asInput(b)));
    const duplicates = set.filter((b) => b.duplicateOf).length;
    const isPair = (a: LabelledBug, b: LabelledBug) => a.duplicateOf === b.id || b.duplicateOf === a.id;
    let exact = 0;
    let exactRight = 0;
    let likely = 0;
    let likelyRight = 0;
    let found = 0;
    const embeddings = process.env.TRIAGE_EMBEDDINGS;
    process.env.TRIAGE_EMBEDDINGS = "off";
    try {
        for (const [i, bug] of set.entries()) {
            const earlier = set.slice(0, i);
            const verdicts = earlier.map((_, j) => scoreDeterministic(facts[i]!, facts[j]!)).filter((v): v is Verdict => v !== null);
            for (const v of verdicts) {
                const other = set.find((b) => b.id === v.candidateBugId)!;
                if (v.kind === "exact") (exact++, isPair(bug, other) && exactRight++);
                if (v.kind === "exact" || v.kind === "likely") (likely++, isPair(bug, other) && likelyRight++);
            }
            if (!bug.duplicateOf) continue;
            const kept = new Set(verdicts.sort(compareVerdicts).slice(0, MATCHES_KEPT).map((v) => v.candidateBugId));
            if (kept.has(bug.duplicateOf)) {
                found++;
                continue;
            }
            const pool = earlier.filter((b) => !kept.has(b.id)).reverse(); // newest first, as analyse.ts sorts by filing time
            if ((await closest(asInput(bug), pool.map(asInput), AI_POOL)).some((b) => b.id === bug.duplicateOf)) found++;
        }
    } finally {
        if (embeddings === undefined) delete process.env.TRIAGE_EMBEDDINGS;
        else process.env.TRIAGE_EMBEDDINGS = embeddings;
    }
    return {
        bugs: set.length,
        duplicates,
        exact: pairScore(exact, exactRight, duplicates),
        exactOrLikely: pairScore(likely, likelyRight, duplicates),
        candidates: { closest: duplicates ? found / duplicates : 1 },
    };
}
