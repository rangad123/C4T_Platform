/**
 * Turns a model's comparison into match proposals (port of Crowd4Test's triage match/ai-merge.ts). Pure.
 *
 * The model can only propose: it never produces "exact" (only the
 * deterministic matcher can), it
 * can only raise a pair above what the deterministic signals said, and it can
 * only talk about candidates it was shown. Its text is untrusted and capped.
 */
import { kindRank, type MatchSignal, type Verdict } from "./score.js";
import type { MatchKind } from "./types.js";

export interface AiCompareItem {
    candidateBugId: string;
    kind: MatchKind;
    confidence: number;
    explanation: string;
}

const MAX_TEXT = 400;
const clip = (s: string, n = MAX_TEXT) => {
    const t = s.replace(/\s+/g, " ").trim();
    return t.length > n ? t.slice(0, n - 3) + "..." : t;
};

/**
 * @param offered what the model was shown: the deterministic verdict per
 *   candidate, or an "independent" placeholder for a bug with no shared facts.
 * @returns only the pairs the model raised; everything else stays as it was.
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
        if (kindRank(kind) <= kindRank(base.kind)) continue; // AI never lowers or repeats a verdict
        const rationale = clip(String(item.explanation ?? ""));
        if (!rationale) continue; // a proposal must say why
        const raw = Number.isFinite(item.confidence) ? Math.round(item.confidence) : 0;
        const confidence = Math.max(0, Math.min(kind === "likely" ? 89 : 60, raw));
        const signals: MatchSignal[] = [...base.signals, { signal: "semantic", detail: rationale }];
        const facts = base.signals.length ? ` Shared facts: ${base.signals.map((s) => s.signal).join(", ")}.` : "";
        out.push({
            candidateBugId: item.candidateBugId,
            kind,
            method: "ai",
            confidence,
            signals,
            explanation: `${rationale}${facts}`,
        });
    }
    return out;
}
