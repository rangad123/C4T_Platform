/** Reading a deterministic check's own failure message back out of a failed run (accessibility, contract, health, input, performance and security checks). */
import type { Step, TestSpec } from "./spec/schema.js";
import type { ScriptRun } from "./validation/runner.js";

/** The check's failure text from `prefix` on, minus any call log Playwright appended. */
export function ownMessage(text: string, prefix: string): string | undefined {
    const at = text.indexOf(prefix);
    if (at < 0) return undefined;
    const lines = text.slice(at).split("\n");
    const end = lines.findIndex((l, i) => i > 0 && !l.startsWith("- "));
    return lines
        .slice(0, end < 0 ? lines.length : end)
        .join("\n")
        .trim();
}

/**
 * The finding of a failed run whose failing step is the check (`isStep`) and whose error is the check's own message, with how to fix it;
 * undefined when the run failed for another reason (the page did not load, the request could not be made, an earlier assertion failed).
 */
export function stepFinding(spec: TestSpec, run: ScriptRun, isStep: (s: Step | undefined) => boolean, prefix: string, advice: (message: string) => string): string | undefined {
    if (run.status !== "failed") return undefined;
    let message: string | undefined;
    for (const st of run.steps) if (st.status === "failed" && isStep(spec.steps[st.index])) message = ownMessage(st.error ?? "", prefix) ?? message;
    // Playwright reported no numbered steps: rely on the message alone.
    if (!message && run.steps.length === 0 && spec.steps.some(isStep)) message = ownMessage(run.error ?? "", prefix);
    return message ? `${message}\nHow to fix: ${advice(message)}`.slice(0, 2500) : undefined;
}

/** Severity tag worst-first, e.g. "- [high] ..." -> "high". */
function worstTag(text: string): "high" | "medium" | "low" | undefined {
    for (const s of ["high", "medium", "low"] as const) if (text.includes(`[${s}]`)) return s;
    return undefined;
}

/** Worst severity of a finding reason the check with `prefix` wrote (undefined if it is not one). */
export function reasonSeverity(reason: string, prefix: string): "high" | "medium" | "low" | undefined {
    if (!reason.includes(prefix)) return undefined;
    return worstTag(reason.split(/^how to fix:/im)[0] ?? "") ?? "low";
}
