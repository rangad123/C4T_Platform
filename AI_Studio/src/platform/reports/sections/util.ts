/** Small helpers the per-agent section builders share (RQ-D). Pure: no I/O. */
import { claim, type Author, type Claim, type ClaimKind, type EvidenceRef } from "../agent-report.js";
import type { EvidenceIndex } from "../evidence.js";

export { counted } from "../writing.js";

/** The ids of the refs that exist (a helper answers undefined for evidence outside the report's runs, or pruned). */
export const ids = (...refs: Array<EvidenceRef | undefined | Array<EvidenceRef | undefined>>): string[] => [
    ...new Set(refs.flat().flatMap((r) => (r ? [r.id] : []))),
];

/**
 * A claim, or nothing when it is a fact or observation with no evidence to cite: such a claim is left out rather than stated bare
 * (CONTRACT.md interface rules); the composer lists what is missing.
 */
export function cited(kind: ClaimKind, text: string, evidence: string[], author: Author = "rules", basis?: string): Claim[] {
    if ((kind === "fact" || kind === "observation") && !evidence.length) return [];
    return [claim(kind, text, evidence, author, basis)];
}

/** The explored pages a limitation names, as the project's page refs (the first 20, as it lists them). */
export const explored = (ev: EvidenceIndex, paths: readonly string[]): string[] => paths.slice(0, 20).map((p) => ev.project({ kind: "page", key: p, label: `Explored page ${p}` }).id);

/** "a, b and 3 more". */
export function listed(items: readonly string[], max = 5): string {
    const shown = items.slice(0, max);
    const more = items.length - shown.length;
    if (!shown.length) return "";
    if (more > 0) return `${shown.join(", ")} and ${more} more`;
    return shown.length === 1 ? shown[0]! : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
}

export const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/**
 * `s` in at most `max` characters, cut where a sentence ends when one ends past a third of the way, else between words with "…": never
 * mid-word, so a reason does not end in `(step "2.…`.
 */
function shortened(s: string, max: number): string {
    if (s.length <= max) return s;
    const head = s.slice(0, max - 1);
    const end = head.lastIndexOf(". ");
    if (end > max / 3) return head.slice(0, end + 1);
    const space = head.lastIndexOf(" ");
    return `${(space > max / 2 ? head.slice(0, space) : head).replace(/[\s,;:(]+$/, "")}…`;
}

/**
 * The first line of an engine message in plain words, ready to sit inside a sentence: no stack trace, no Playwright matcher noise, a
 * step timeout said as one ("step 8 (Click link "Mug") did not respond within 10 s"), no closing full stop, a long one cut where a
 * sentence or word ends.
 */
export function firstLine(text: string | null | undefined, max = 200): string {
    const line = ((text ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? "").replace(/\s*\/\/ Object\.is equality/g, "").replace(/^Error:\s*/, "");
    const timeout = /^(\d+)\. (.+?) — TimeoutError: .*?Timeout (\d+)ms/.exec(line);
    const plain = timeout ? `step ${timeout[1]} (${timeout[2]}) did not respond within ${Number(timeout[3]) / 1000} s` : line;
    return shortened(plain, max).replace(/\.+$/, "");
}

export { endpointIn } from "../../agent-outcomes/api.js";
/** The address a title names in its closing parentheses ("(GET /api/x)", "(/orders/1)"), or the call it ends with ("cannot call GET /api/x"). */
export const addressIn = (title: string): string | undefined => {
    const m = /\(((?:[A-Z]+ )?\/[^\s)]*)\)\s*$|\b([A-Z]{3,7} \/\S*)\s*$/.exec(title);
    return m?.[1] ?? m?.[2];
};

export const pct = (n: number, of: number) => (of ? Math.round((100 * n) / of) : 0);
