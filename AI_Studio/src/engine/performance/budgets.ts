/**
 * The words of the speed and load budgets ("lcp:2.5s p95:800ms slow-4g"), shared by the settings check and the checks' own parsers.
 * A plain number keeps its meaning (milliseconds for a time, bytes for page weight); a unit converts it. A word that is not understood
 * is refused where the budgets are set, with the word named, never replaced by the default without a word.
 */

/**
 * Plain JavaScript (pasted into the generated scripts by each check's helper, under its own `name` so two helpers in one script never
 * declare the same function): a budget value in the check's units, or NaN when the value is not understood.
 */
export const budgetValueSource = (name: string) => String.raw`function ${name}(key, raw) {
    const m = /^([0-9]*\.?[0-9]+)(ms|s|kb|mb)?$/i.exec(String(raw));
    if (!m) return NaN;
    const n = Number(m[1]);
    const unit = (m[2] || "").toLowerCase();
    if (!unit) return n;
    if (/^(?:lcp|fcp|ttfb|tbt|p50|p95|max)$/i.test(key)) return unit === "ms" ? n : unit === "s" ? n * 1000 : NaN;
    if (/^seconds$/i.test(key)) return unit === "s" ? n : unit === "ms" ? n / 1000 : NaN;
    if (/^weight$/i.test(key)) return unit === "kb" ? n * 1024 : unit === "mb" ? n * 1048576 : NaN;
    return NaN;
}`;

/**
 * Plain JavaScript, pasted the same way: a time in ms as people read it ("850 ms", "2.5 s"). Given `other` (the budget it is compared
 * with, or the value for the budget), it falls back to whole milliseconds when one decimal would print both alike: "2540 ms (aim for
 * under 2500 ms)", never "2.5 s (aim for under 2.5 s)" for a value over its budget.
 */
export const timeTextSource = (name: string) => String.raw`function ${name}(ms, other) {
    const text = (x) => (x >= 1000 ? (x / 1000).toFixed(1) + " s" : Math.round(x) + " ms");
    return other !== undefined && Math.round(ms) !== Math.round(other) && text(ms) === text(other) ? Math.round(ms) + " ms" : text(ms);
}`;

/** The same function, run here. */
export const budgetValue = new Function(`${budgetValueSource("budgetValue")}\nreturn budgetValue;`)() as (key: string, raw: string) => number;

/** Page speed and API speed share the project's performance budgets; the load check has its own limits. */
const WORDS = {
    performance: { keys: ["lcp", "fcp", "ttfb", "cls", "tbt", "weight", "requests", "p50", "p95", "max", "runs"], flags: ["slow-4g", "signed-in"], example: "lcp:2.5s cls:0.1 p95:800ms slow-4g" },
    load: { keys: ["p95", "errors", "users", "seconds", "requests"], flags: [], example: "p95:500ms errors:2 users:5 seconds:5" },
} as const;

/** Undefined when every word of `text` is understood, else the sentence that names the first one that is not. */
export function budgetProblem(text: string | undefined, kind: keyof typeof WORDS): string | undefined {
    const w = WORDS[kind];
    for (const tok of String(text ?? "").split(/[\s,;]+/).filter(Boolean)) {
        if ((w.flags as readonly string[]).includes(tok.toLowerCase())) continue;
        const m = /^([a-z0-9-]+)[:=](.+)$/i.exec(tok);
        if (m && (w.keys as readonly string[]).includes(m[1]!.toLowerCase()) && Number.isFinite(budgetValue(m[1]!, m[2]!))) continue;
        return `“${tok.slice(0, 40)}” is not understood. ${kind === "load" ? "Limits" : "Budgets"} look like ${w.example}.`;
    }
    return undefined;
}
