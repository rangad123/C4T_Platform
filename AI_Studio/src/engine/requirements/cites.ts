/** Whether a text cites a rule ref or a requirement id. A leaf module: the planner, the test writer and the explorer all use it. */

const normRef = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * `text` names `ref` as a whole token (not as part of a longer ref: "R-1" is not cited by "R-10" or "R-1.2", nor "1.2" by
 * "1.2.3"), ignoring spacing. A full stop ending the sentence is not part of the token.
 */
export function cites(text: string, ref: string): boolean {
    const r = normRef(ref);
    if (!r) return false;
    const escaped = r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![\\w-]|\\w\\.)${escaped}(?![\\w-]|\\.\\w)`).test(normRef(text));
}

/** A requirement id that is only a number ("1", "1.1", "8.10"), as the requirements parser gives for a numbered list. */
const NUMERIC_ID = /^\d+(?:\.\d+)*$/;
const NUM = String.raw`\d+(?:\.\d+)*(?![\w-]|\.\w)`;
const REQ_WORD = String.raw`\b(?:requirements?|req)`;
/** Between two ids of one citation: "requirements 2.3 and 1.1", "requirements 1, 2 / 3". */
const REQ_SEP = String.raw`(?:\s*[,&/]\s*|\s+(?:and|or)\s+)`;
/**
 * "requirement 1.1", "requirements 2.3 and 1.1", "req 1.1", and the same in brackets: the word, ONE space, the ids, and then the end of
 * the citation (the end of the text or a punctuation mark: ".", ",", ";", ":", "!", "?", ")" or "]"). Punctuation between the word and
 * the id ("requirement: 8", "requirement (2)", "REQ-1.1") or a word after the id ("requirement 8 characters", "requirements 2 or more")
 * is prose that happens to hold a number, not a citation (CP3b R-6).
 */
const REQ_CITED = new RegExp(String.raw`${REQ_WORD} (${NUM}(?:${REQ_SEP}${NUM})*)(?=\s*(?:$|[.,;:!?)\]]))`, "gi");

/**
 * `text` cites requirement `id`. An id with letters ("REQ-1", "FR-2.3") is cited by naming it as a whole token (`cites`). A purely numeric
 * id is cited only in the explicit form `REQ_CITED` ("requirement 1.1", "(requirement 1.1)", "[requirement 1.1]"), never as a bare
 * number: "the mug costs 1.1 kg" or "the badge shows 2 items" cite nothing (CP3 N-4), and neither does "requirement: 8 or more" (R-6).
 */
export function citesRequirement(text: string, id: string): boolean {
    const want = normRef(id);
    if (!NUMERIC_ID.test(want)) return cites(text, id);
    return [...normRef(text).matchAll(REQ_CITED)].some((m) => m[1]!.split(new RegExp(REQ_SEP, "i")).some((n) => n === want));
}
