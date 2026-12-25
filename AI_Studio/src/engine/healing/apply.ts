/** Changing a spec by a healing proposal: only ever the locator of one element (the step, the later steps that name it, a phone test's scroll-to before its tap), never what a step checks or does. */
import { stableJson, type Locator, type Step, type TestSpec } from "../spec/schema.js";
import { healableAssert } from "./failure.js";

// The container, the row filter and the frame are part of what a locator finds: two locators that differ only there are not the same.
const norm = (l: Locator) => stableJson([l.by, l.role ?? null, l.value ?? null, l.exact ?? false, l.nth ?? null, l.within ?? null, l.filter ?? null, l.frame ?? null]);
export const sameLocator = (a: Locator, b: Locator): boolean => norm(a) === norm(b);

export type ApplyResult = { ok: true; spec: TestSpec } | { ok: false; reason: string };

/**
 * The spec with `newLocator` in place of `oldLocator` at `stepIndex`. Refuses (a stale proposal) when that step is no longer
 * there or no longer uses `oldLocator`: the test was edited or re-imported after the suggestion was made.
 */
export function applyLocator(spec: TestSpec, stepIndex: number, oldLocator: Locator, newLocator: Locator): ApplyResult {
    const step = spec.steps[stepIndex];
    if (!step || !("locator" in step) || !step.locator) return { ok: false, reason: "The test has changed since this suggestion was made: that step no longer looks for an element." };
    if (!sameLocator(step.locator, oldLocator)) return { ok: false, reason: "The test has changed since this suggestion was made: that step now looks for something else." };
    // A phone test scrolls to a list row and then taps it: one element named by two steps, so both change together.
    const scrollTo = (s: Step | undefined) => s?.action === "press" && /^device:scroll-(to|into-view)$/.test(s.key);
    const paired = (i: number) => {
        const s = spec.steps[i];
        if (!s || !("locator" in s) || !s.locator || !sameLocator(s.locator, oldLocator)) return false;
        // A later step naming the same element ("Add to cart" on a second product, "Next" on each page of a form) has not run yet and would
        // fail the same way. Earlier ones found it, so they stay, and so does a check whose locator is what it claims (its text).
        if (i > stepIndex) return s.action !== "assert" || !healableAssert(s);
        return i === stepIndex - 1 && scrollTo(s);
    };
    const steps = spec.steps.map((s, i): Step => (i === stepIndex || paired(i) ? ({ ...s, locator: newLocator } as Step) : s));
    return { ok: true, spec: { ...spec, steps } };
}
