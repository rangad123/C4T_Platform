/**
 * Whether two written test cases say the same thing in other words (owner 2026-11-29, "merge by meaning"). It is deterministic and
 * uses no AI: the words of the title, and of the steps and checks, are compared as sets (Jaccard), half each. The page's own words
 * and a first "Open …" step are left out, so the same check started from two pages compares on what it does. A case about a failure
 * ("rejects", "wrong", "empty" …) never matches one about success.
 *
 * The thresholds were set on the MM-LIVE runs of the practice store (tcg1-retry2 then tcgB-rerun1, one project):
 *   - same page, a later run: the reworded pairs score 0.31-0.53, and the closest pair that is not one scores 0.23;
 *   - other pages, one run (a shared header search, discount or sign-in): the pairs score 0.46-0.61, and the closest that is not
 *     one scores 0.42 (sign-in with a return address against a plain sign-in).
 */
import { wordsOf } from "../requirements/index.js";

export interface CaseText {
    title: string;
    steps: ReadonlyArray<{ action: string; expected: string }>;
    expected: readonly string[];
    page: string;
}

export const SAME_PAGE_MATCH = 0.3;
export const OTHER_PAGE_MATCH = 0.45;

// Words of a case's actions that every case has; stemmed as wordsOf stems ("shows" is "show"). wordsOf drops the common English ones.
const STOP = new Set(wordsOf("page click open type enter show see check verify"));
const NEGATIVE = /\b(reject|rejects|rejected|fail|fails|failed|invalid|wrong|incorrect|error|empty|mismatch\w*|block\w*|refus\w*|cannot|not|no|missing|malformed|unknown|denied|disabled)\b/;
const OPENS = /^\s*(open|go to|navigate|visit)\b/i;

/** The words that tell cases apart, split and stemmed as the requirement index does (requirements/index.ts wordsOf). */
function words(text: string, page: string): Set<string> {
    const own = new Set(wordsOf(page));
    return new Set(wordsOf(text.replace(/\{\{[^}]*\}\}/g, " ")).filter((w) => w.length > 2 && !STOP.has(w) && !own.has(w)));
}

const jaccard = (a: Set<string>, b: Set<string>) => {
    let both = 0;
    for (const w of a) if (b.has(w)) both++;
    return both / Math.max(1, a.size + b.size - both);
};

function partsOf(c: CaseText) {
    const steps = OPENS.test(c.steps[0]?.action ?? "") ? c.steps.slice(1) : c.steps;
    return { title: words(c.title, c.page), all: words([c.title, ...steps.map((s) => `${s.action} ${s.expected}`), ...c.expected].join(" "), c.page), negative: NEGATIVE.test(c.title.toLowerCase()) };
}

/** 0 (nothing alike, or one is about failure and the other about success) to 1 (the same words). */
export function caseSimilarity(a: CaseText, b: CaseText): number {
    // A title alone (no steps, no checks: a planned idea) is too few words to judge: "Search for a product" and "Browse the products"
    // share one word in three and would pass SAME_PAGE_MATCH. Only an exact title matches those (case-agent-run-ui).
    if (!(a.steps.length || a.expected.length) || !(b.steps.length || b.expected.length)) return 0;
    const x = partsOf(a);
    const y = partsOf(b);
    if (x.negative !== y.negative) return 0;
    return 0.5 * jaccard(x.title, y.title) + 0.5 * jaccard(x.all, y.all);
}
