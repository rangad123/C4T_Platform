/**
 * The candidate finding (testing-engine Phase 3, spec §3, plan Decisions 4 and 9): what a captured defect carries in its test's
 * `meta.finding`, and what the platform stores in `candidate_findings` (platform/findings/candidate-finding-store.ts). Built by the engine
 * (orchestrator defect branch), parsed again by the platform before it is stored, so the parse here is the boundary: strict objects,
 * capped lists, and every free text redacted (shared/redact-text.ts) and cut.
 *
 * A candidate finding is never "confirmed": confirmation is Phase 5 (two of three clean replays + a sourced expectation). Its confidence
 * is stated, not learned, and must agree with `confidenceOf` (Decision 9).
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { redactText } from "../../shared/redact-text.js";

export const CANDIDATE_FINDING_LIMITS = {
    /** Observed, expected and summary text (characters, after redaction). */
    textMax: 2000,
    /** A short reference: a rule ref, an objective id, a screenshot artifact path, a label. */
    refMax: 300,
    screenshotsMax: 10,
    requestsMax: 20,
    consoleMax: 20,
    lineMax: 1000,
    replaysMax: 5,
    stepsMax: 500,
} as const;
const L = CANDIDATE_FINDING_LIMITS;

const text = (max: number) => z.string().transform((s) => redactText(s, max));
const ref = z.string().min(1).max(L.refMax);

export const CAPTURE_STATES = ["captured", "observed_only"] as const;
/**
 * `not_on_clean_state` (row 229): both replays failed the same way, but on the shared test account (no account could be registered for
 * them, clean-account.ts), so what earlier tests left there may be why: never `independent`, so never high.
 */
export const INDEPENDENCE_RESULTS = ["independent", "state_dependent", "not_run", "not_on_clean_state"] as const;
export const FINDING_CONFIDENCE = ["high", "medium", "low"] as const;
/** The layers a UI–API finding's evidence names (web/correlation.ts LayerSays). */
export const FINDING_LAYERS = ["page", "api", "stored data"] as const;
export type CaptureState = (typeof CAPTURE_STATES)[number];
export type IndependenceResult = (typeof INDEPENDENCE_RESULTS)[number];
export type FindingConfidence = (typeof FINDING_CONFIDENCE)[number];

/**
 * Decision 9: `high` = sourced expectation + captured failing check + independence check passed (on clean account state); `medium` =
 * sourced + captured, independence not run, state-dependent or not checked on clean state; `low` = a defect claimed without a captured sourced check ("observed only").
 */
export function confidenceOf(f: { sourced: boolean; capture: CaptureState; independence: IndependenceResult }): FindingConfidence {
    if (!f.sourced || f.capture !== "captured") return "low";
    return f.independence === "independent" ? "high" : "medium";
}

export const CandidateFindingSchema = z
    .object({
        /** The objective pursued; null when the finding came from planned generation without objectives. */
        objective: z.object({ id: ref, kind: z.enum(["rule", "workflow", "constraint", "transition", "coverage-gap"]), source: ref, operator: ref.optional() }).strict().nullable(),
        /** The action sequence is the saved test's steps (the reproduction); the platform links the test when it stores the row. */
        actions: z.object({ stepCount: z.number().int().min(0).max(L.stepsMax) }).strict(),
        /** What should have happened and where that comes from (a rule ref or `expected:<n>`); never from what the app did. */
        expected: z.object({ text: text(L.textMax), source: ref.nullable() }).strict(),
        observed: text(L.textMax),
        evidence: z
            .object({
                /** Artifact references, not image data. */
                screenshots: z.array(ref).max(L.screenshotsMax),
                /** Request/response summaries ("POST /api/cart -> 500"). */
                requests: z.array(text(L.lineMax)).max(L.requestsMax),
                console: z.array(text(L.lineMax)).max(L.consoleMax),
                /** A UI–API check (Phase 4 C4): what each layer that disagreed showed (the page, the API, the stored data read through the API). */
                layers: z
                    .array(z.object({ layer: z.enum(FINDING_LAYERS), observed: text(L.lineMax) }).strict())
                    .max(3)
                    .optional(),
            })
            .strict(),
        capture: z.enum(CAPTURE_STATES),
        independence: z.enum(INDEPENDENCE_RESULTS),
        confidence: z.enum(FINDING_CONFIDENCE),
        /** explorationFingerprint (findingFingerprint for a failed run of an ordinary test): one finding per project and fingerprint. */
        fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
        /** The page the scenario started on and the captured check (its kind and target): facts of explorationFingerprint; absent before slot 83. */
        page: ref.optional(),
        check: ref.optional(),
        /** The application model version the objective came from; null without a model. */
        modelVersion: ref.nullable(),
        replays: z
            .array(
                z
                    .object({
                        label: ref,
                        outcome: z.enum(["failed", "passed", "error"]),
                        /** 1-based step the replay stopped at. */
                        failedStep: z.number().int().min(1).max(L.stepsMax).optional(),
                        summary: text(L.textMax),
                    })
                    .strict(),
            )
            .max(L.replaysMax),
    })
    .strict()
    .superRefine((f, ctx) => {
        if (f.capture === "captured" && f.expected.source === null)
            ctx.addIssue({ code: "custom", path: ["expected", "source"], message: "A captured check names the source of its expected result." });
        const stated = confidenceOf({ sourced: f.expected.source !== null, capture: f.capture, independence: f.independence });
        if (f.confidence !== stated) ctx.addIssue({ code: "custom", path: ["confidence"], message: `Confidence is ${stated} for this capture and independence result.` });
    });

/** What the engine writes (before redaction and cutting). */
export type CandidateFindingInput = z.input<typeof CandidateFindingSchema>;
/** What the platform stores and shows. */
export type CandidateFinding = z.output<typeof CandidateFindingSchema>;

const normalise = (s: string | null | undefined) => (s ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Same source, same expected result and same scenario = the same finding across runs (sha256, hex). Spacing and case do not matter.
 * Used for a failed run of an ordinary test (platform/findings/adapters.ts executionFingerprint: the scenario is the saved test's key, its
 * expected text the saved test's own); exploration findings use explorationFingerprint, as do stored ones that slot 83 could recompute.
 */
export function findingFingerprint(p: { source: string | null; expected: string; scenario: string }): string {
    return createHash("sha256").update([normalise(p.source), normalise(p.expected), normalise(p.scenario)].join("\n")).digest("hex");
}

const EXPECTED_N = /^expected:\d+$/i;
/** A path without its query, every segment that looks like an id (digits, an address, a long token) as ":id". */
const pathShape = (path: string) =>
    path
        .split(/[?#]/)[0]!
        .split("/")
        .map((seg) => (/\d|@/.test(seg) || seg.length > 32 ? ":id" : seg))
        .join("/");
/** "METHOD /path" of each request line that failed (4xx, 5xx or no answer), and each console line with its numbers blanked. */
function signals(evidence: { requests: readonly string[]; console: readonly string[] }): string[] {
    const failed = evidence.requests.flatMap((line) => {
        const m = /^([A-Z]+) (\S+) (?:answered (\d{3})|-> (\d{3})|-> no answer|failed)/.exec(line);
        const status = Number(m?.[3] ?? m?.[4] ?? 0);
        return m && (status === 0 || status >= 400) ? [`${m[1]} ${pathShape(m[2]!)}`] : [];
    });
    return [...new Set([...failed, ...evidence.console.map((c) => normalise(c).replace(/\d+/g, "#").slice(0, 200))])].sort();
}

/**
 * The same finding across runs (P1-#1), from facts a re-plan does not reword: where (the objective and operator, else the start page),
 * the stated source, and what was checked. Never the scenario title or expected-result text, which the planner's model rewrites. A rule
 * or requirement source names the expectation, plus the captured check when one is stored (a rule can be broken in several ways); an
 * `expected:<n>` source (its number is the planner's order) or none adds the captured check, or, observed only, the failed requests and
 * console errors. Undefined when the finding lacks those facts (stored before slot 83 kept `page` and `check`), or when an observed-only
 * finding has neither failed requests nor console errors: its page alone would make every such bug on it one finding.
 */
export function explorationFingerprint(f: Pick<CandidateFinding, "objective" | "expected" | "capture" | "evidence" | "page" | "check">): string | undefined {
    const where = f.objective ? `objective ${f.objective.id} ${f.objective.operator ?? ""}` : f.page ? `page ${pathShape(normalise(f.page))}` : undefined;
    const source = f.expected.source === null ? "" : EXPECTED_N.test(f.expected.source.trim()) ? "expected" : normalise(f.expected.source);
    const what = source && source !== "expected" ? (f.check ? [normalise(f.check)] : []) : f.capture === "captured" ? (f.check ? [normalise(f.check)] : undefined) : signals(f.evidence);
    if (where === undefined || what === undefined || (f.capture !== "captured" && what.length === 0)) return undefined;
    return createHash("sha256").update(JSON.stringify(["exploration", where, source, ...what])).digest("hex");
}

/**
 * A check step's kind, target and expected value, as explorationFingerprint reads it ("exactText role:status Total = $#.#"): one alert
 * expecting two different messages is two findings. Digits are blanked, so a total that depends on the test's data stays one finding, and
 * so is a saved test's {{unique}} (toSpec puts it where the run had its own value).
 * The slot 85 migration (candidate-finding-store.ts) recomputes stored checks with it, so keep its output stable.
 */
export function checkOf(step: { check?: unknown; locator?: { by?: unknown; role?: unknown; value?: unknown }; expected?: unknown }): string | undefined {
    if (typeof step.check !== "string") return undefined;
    const l = step.locator;
    const target = l ? `${String(l.by ?? "")}${l.role ? `:${String(l.role)}` : ""} ${String(l.value ?? "")}` : "";
    const value = typeof step.expected === "string" || typeof step.expected === "number" ? ` = ${String(step.expected).replace(/\{\{\s*unique\s*\}\}|\d+/g, "#")}` : "";
    // Stored as written here, so redacted here: an expected value can quote test data (an e-mail address).
    return redactText(`${step.check} ${target}`.trim() + value, L.refMax);
}
