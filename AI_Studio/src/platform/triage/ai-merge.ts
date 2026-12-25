/**
 * Turns a model's comparison into match proposals (port of Crowd4Test's triage match/ai-merge.ts). Pure.
 *
 * The model can only propose: it never produces "exact" (only the
 * deterministic matcher can), it
 * can only raise a pair above what the deterministic signals said, and it can
 * only talk about candidates it was shown. Its text is untrusted and capped.
 * Two exceptions, when the model says it is a different defect: a "likely" the system
 * raised only from the same page and the same steps is lowered to "related", and a
 * "related" pair is dropped (returned as "independent"), unless a person linked the two.
 */
import { kindRank, type MatchSignal, type MatchSignalName, type Verdict } from "./score.js";
import type { MatchKind } from "./types.js";

export interface AiCompareItem {
    candidateBugId: string;
    kind: MatchKind;
    confidence: number;
    explanation: string;
}

const MAX_TEXT = 400;
/** Facts that say where and how a defect was seen, not what failed: two defects on one page share them. */
const PAGE_AND_STEPS = new Set<MatchSignalName>(["url", "steps", "component"]);
const clip = (s: string, n = MAX_TEXT) => {
    const t = s.replace(/\s+/g, " ").trim();
    return t.length > n ? t.slice(0, n - 3) + "..." : t;
};

/**
 * @param offered what the model was shown: the deterministic verdict per
 *   candidate, or an "independent" placeholder for a bug with no shared facts.
 * @returns only the pairs the model raised, lowered or dropped; everything else stays as it was.
 */
export function mergeAiVerdicts(offered: Verdict[], items: AiCompareItem[]): Verdict[] {
    const byId = new Map(offered.map((v) => [v.candidateBugId, v]));
    const out: Verdict[] = [];
    const seen = new Set<string>();
    for (const item of items) {
        const base = byId.get(item.candidateBugId);
        if (!base || seen.has(item.candidateBugId)) continue; // not shown to the model, or repeated
        seen.add(item.candidateBugId);
        if (base.kind === "exact") continue; // already settled by facts
        const kind: MatchKind = item.kind === "exact" ? "likely" : item.kind;
        const lowers = base.kind === "likely" && kindRank(kind) < kindRank("likely") && base.signals.every((s) => PAGE_AND_STEPS.has(s.signal));
        const drops = base.kind === "related" && kind === "independent" && !base.signals.some((s) => s.signal === "relationship");
        if (!lowers && !drops && kindRank(kind) <= kindRank(base.kind)) continue; // AI never lowers or repeats a verdict, but for `lowers` and `drops`
        const rationale = clip(String(item.explanation ?? ""));
        if (!rationale) continue; // a proposal must say why
        if (drops) {
            out.push({ candidateBugId: item.candidateBugId, kind: "independent", method: "ai", confidence: 0, signals: base.signals, explanation: rationale });
            continue;
        }
        const raw = Number.isFinite(item.confidence) ? Math.round(item.confidence) : 0;
        // A lowered pair stays related: the page and steps are still shared.
        const confidence = lowers ? Math.min(60, base.confidence) : Math.max(0, Math.min(kind === "likely" ? 89 : 60, raw));
        const signals: MatchSignal[] = [...base.signals, { signal: "semantic", detail: rationale }];
        const facts = base.signals.length ? ` Shared facts: ${base.signals.map((s) => s.signal).join(", ")}.` : "";
        out.push({
            candidateBugId: item.candidateBugId,
            kind: lowers ? "related" : kind,
            method: "ai",
            confidence,
            signals,
            explanation: `${rationale}${facts}`,
        });
    }
    return out;
}
