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
 *
 * Between runs SAME_PAGE_MATCH only decides which number a case gets (platform/cases/outcome.ts). No case is merged on it: a score cannot
 * tell a rewording from a case that differs by one word, so two alike cases both stay and are marked (owner 2027-01-01, `mayBeSame`).
 * OTHER_PAGE_MATCH does the same for what one run wrote again from another page.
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

/** A case's words, made once when it is compared with many. */
export function wordsOfCase(c: CaseText) {
    const steps = OPENS.test(c.steps[0]?.action ?? "") ? c.steps.slice(1) : c.steps;
    return {
        // A title alone (no steps, no checks: a planned idea) is too few words to judge: "Search for a product" and "Browse the products"
        // share one word in three and would pass SAME_PAGE_MATCH. Only an exact title matches those (case-agent-run-ui).
        written: Boolean(c.steps.length || c.expected.length),
        title: words(c.title, c.page),
        all: words([c.title, ...steps.map((s) => `${s.action} ${s.expected}`), ...c.expected].join(" "), c.page),
        negative: NEGATIVE.test(c.title.toLowerCase()),
        /** The title in order, without the messages it quotes. */
        said: wordsOf(c.title.replace(/["“][^"”]*["”]/g, " ")),
    };
}
export type CaseWords = ReturnType<typeof wordsOfCase>;

/** `caseSimilarity` of words made before. */
export function likeness(x: CaseWords, y: CaseWords): number {
    if (!x.written || !y.written || x.negative !== y.negative) return 0;
    return 0.5 * jaccard(x.title, y.title) + 0.5 * jaccard(x.all, y.all);
}

/** 0 (nothing alike, or one is about failure and the other about success) to 1 (the same words). */
export const caseSimilarity = (a: CaseText, b: CaseText): number => likeness(wordsOfCase(a), wordsOfCase(b));

/** From this score on, two cases of one page that no run wrote together are marked "May be the same". */
const MAY_BE_SAME = 0.45;
/** One run writes alike cases on purpose (a wrong password, an unknown email), so two of one run must be closer, and see `mayBeSame`. */
const MAY_BE_SAME_IN_RUN = 0.6;

/**
 * How alike two cases of one page are when they are enough so to be marked "May be the same"; 0 when they are not. Two that one run wrote
 * also need the same first word and no word of their own on both sides: "a wrong password" against "an unknown email", or Alice's orders
 * against Bob's, is a second check, while "… and land signed in" only adds to the first.
 */
export function mayBeSame(x: CaseWords, y: CaseWords, sameRun: boolean): number {
    const s = likeness(x, y);
    if (s < (sameRun ? MAY_BE_SAME_IN_RUN : MAY_BE_SAME)) return 0;
    const within = (a: string[], b: string[]) => a.every((w) => b.includes(w));
    return !sameRun || (x.said[0] === y.said[0] && (within(x.said, y.said) || within(y.said, x.said))) ? s : 0;
}
