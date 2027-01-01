/**
 * Investigation assistant (port of Crowd4Test's triage recommend/index.ts buildPlan) for one bug: BugDetail.plan. Pure: it only
 * assembles what the profile, the recommendations and the matches already hold. Things for a person to do, never automatic actions,
 * no AI call. Crowd4Test's regression and test-case parts are left out: retest here is a manual step.
 */
import type { MissingInfoCode, ReportFacts } from "./extract.js";
import type { BugDetail } from "./store.js";
import type { MatchKind, RecommendationKind, ReviewState } from "./types.js";

export interface PlanParts {
    profile: ReportFacts | null;
    /** Newest first. */
    recommendations: { kind: RecommendationKind; value: unknown; state: ReviewState }[];
    matches: { candidate: { ref: string }; kind: MatchKind; state: ReviewState; explanation: string | null }[];
}

const MISSING_LABEL: Record<MissingInfoCode, string> = {
    steps: "steps to reproduce",
    expected: "expected result",
    actual: "actual result",
    environment: "environment (browser, OS or device)",
};

const live = (s: ReviewState) => s === "proposed" || s === "accepted";
const norm = (s: string) => s.trim().toLowerCase();

export function buildPlan({ profile, recommendations, matches }: PlanParts): BugDetail["plan"] {
    const latest = (kind: RecommendationKind) => recommendations.find((r) => r.kind === kind && live(r.state))?.value;

    const nextSteps: string[] = [...((latest("investigation") as { steps?: string[] } | undefined)?.steps ?? [])];
    if (profile?.errorSignature) nextSteps.push(`Error "${profile.errorSignature}" is quoted in the report.`);
    if (profile?.stackFrames[0]) nextSteps.push(`Top stack frame ${profile.stackFrames[0]}.`);
    for (const e of profile?.endpoints ?? []) nextSteps.push(`Endpoint ${e}.`);

    // Likely component, ranked: human-accepted root cause, AI-proposed root cause, then the profile's components.
    const components: string[] = [];
    const addComponent = (name: string | undefined) => {
        if (name?.trim() && !components.some((c) => norm(c) === norm(name))) components.push(name.trim());
    };
    for (const state of ["accepted", "proposed"] as const) {
        for (const r of recommendations) if (r.kind === "root_cause" && r.state === state) addComponent((r.value as { component?: string }).component);
    }
    for (const c of profile?.components ?? []) addComponent(c);
    if (components.length) nextSteps.push(`Likely component: ${components.slice(0, 3).join(", ")}.`);

    for (const m of matches) {
        if (!live(m.state) || m.kind === "independent") continue;
        const why = m.explanation ? `: ${m.explanation}` : ".";
        nextSteps.push(m.kind === "related" ? `May share a cause with ${m.candidate.ref}${why}` : `May be the same bug as ${m.candidate.ref}${why}`);
    }

    const codes = profile?.missingInfo ?? [];
    const missingInfo = codes.map((code) => `Missing: ${MISSING_LABEL[code]}.`);
    // The AI often names a part the report lacks ("Steps to reproduce", "Environment"): that part is listed once.
    const listed = new Set(codes.flatMap((code) => [norm(MISSING_LABEL[code]), norm(MISSING_LABEL[code].split(" (")[0]!)]));
    for (const item of (latest("missing_info") as { items?: string[] } | undefined)?.items ?? []) {
        if (!listed.has(norm(item)) && !missingInfo.some((m) => norm(m) === norm(item))) missingInfo.push(item);
    }
    return { missingInfo, nextSteps };
}
