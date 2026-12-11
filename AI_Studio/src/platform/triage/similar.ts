/**
 * The bugs closest in meaning to one bug, so the AI also compares a re-report that shares no technical fact with the original. A small
 * open model (bge-small, MIT licence) runs in this process: no key, and no bug text leaves the server. It is downloaded on first use; if it
 * cannot load, or TRIAGE_EMBEDDINGS=off, keyword search ranks instead. The ranking only picks candidates: it never decides a duplicate.
 */
import crypto from "node:crypto";
import { RequirementIndex } from "../../engine/requirements/index.js";
import type { TriageBugText } from "./extract.js";

type Embed = (text: string) => Promise<number[]>;

// shortcut: a failed load stays failed until the server restarts.
let loading: Promise<Embed | undefined> | undefined;
function embedder(): Promise<Embed | undefined> {
    if (process.env.TRIAGE_EMBEDDINGS === "off") return Promise.resolve(undefined);
    loading ??= (async () => {
        const { pipeline } = await import("@huggingface/transformers");
        const run = await pipeline("feature-extraction", "Xenova/bge-small-en-v1.5", { dtype: "q8" });
        // One text at a time: a batch of long reports doubles the memory used.
        return async (text: string) => (await run(text, { pooling: "cls", normalize: true })).tolist()[0] as number[];
    })().catch((e: unknown) => {
        console.warn(`Bug triage compares by keywords: the embedding model did not load (${e instanceof Error ? e.message : String(e)}).`);
        return undefined;
    });
    return loading;
}

// shortcut: vectors are kept in memory (about 1.5 KB each) and rebuilt after a restart; store them with the bug if projects pass this.
const KEPT = 20_000;
const vectors = new Map<string, number[]>();

async function vectorOf(embed: Embed, text: string): Promise<number[]> {
    const key = crypto.createHash("sha256").update(text).digest("base64");
    let v = vectors.get(key);
    if (!v) {
        if (vectors.size >= KEPT) vectors.clear();
        vectors.set(key, (v = await embed(text)));
    }
    return v;
}

// shortcut: only the newest bugs are compared. The first bug of a run embeds them all, and a run that reports nothing for ten minutes is
// taken for dead (run.ts); raise this once vectors are stored with the bug.
const COMPARED = 2_000;

const textOf = (b: TriageBugText) => [b.title, b.description, b.actual, b.steps].filter(Boolean).join(". ");

/** At most `k` of `others` (newest first), closest to `bug` first; equal ones keep the order given. */
export async function closest<T extends TriageBugText>(bug: TriageBugText, others: T[], k: number): Promise<T[]> {
    if (others.length <= k) return others;
    const pool = others.slice(0, COMPARED);
    const embed = await embedder();
    // A model that loaded but fails on a text ranks by keywords too: picking candidates must never fail the bug's analysis.
    const score =
        (embed &&
            (await byMeaning(embed, bug, pool).catch((e: unknown) => {
                console.warn(`Bug triage compares by keywords: the embedding model failed (${e instanceof Error ? e.message : String(e)}).`);
                return undefined;
            }))) ||
        byKeywords(bug, pool, k);
    return [...pool].sort((a, b) => (score.get(b.id) ?? 0) - (score.get(a.id) ?? 0)).slice(0, k);
}

async function byMeaning(embed: Embed, bug: TriageBugText, pool: TriageBugText[]): Promise<Map<string, number>> {
    const score = new Map<string, number>();
    const v = await vectorOf(embed, textOf(bug));
    // The vectors are unit length, so the dot product is the cosine similarity.
    for (const o of pool) score.set(o.id, (await vectorOf(embed, textOf(o))).reduce((sum, x, i) => sum + x * v[i]!, 0));
    return score;
}

function byKeywords(bug: TriageBugText, pool: TriageBugText[], k: number): Map<string, number> {
    const index = new RequirementIndex(pool.map((o) => ({ id: o.id, text: textOf(o) })));
    return new Map(index.search(textOf(bug), k).map((hit) => [hit.id, hit.score]));
}
