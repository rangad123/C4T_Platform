/** Classifies a failed API run as a contract finding (the response differs from its documentation). */
import type { TestSpec } from "../spec/schema.js";
import type { ScriptRun } from "../validation/runner.js";
import { reasonSeverity, stepFinding } from "../check-finding.js";
import { CONTRACT_ADVICE, CONTRACT_FAILURE_PREFIX } from "./check.js";

/**
 * A run is a contract finding only when the failing step is the schema check and its error is the check's own
 * message — e.g. not when the request itself failed or an earlier assertion did.
 */
export function contractFinding(spec: TestSpec, run: ScriptRun): string | undefined {
    return stepFinding(spec, run, (s) => s?.action === "assertResponse" && s.check === "matchesSchema", CONTRACT_FAILURE_PREFIX, () => CONTRACT_ADVICE);
}

/** Worst severity of a contract finding reason (undefined if it is not one). */
export function parseContractReason(reason: string): "high" | "medium" | "low" | undefined {
    return reasonSeverity(reason, CONTRACT_FAILURE_PREFIX);
}
