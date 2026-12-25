/**
 * Self-healing locators, deterministic and model-free.
 *
 * When a web test fails because an element could not be found, open the page at that step in a real browser (the steps before
 * it are replayed with the live interpreter, as repair does), look at what the page offers now and, if exactly one element
 * clearly stands for the old locator, describe it as a PROPOSAL. Nothing is changed here: applying a proposal is a person's
 * decision (see platform/reviews/healing-routes.ts).
 *
 * EXTENSION POINT: `proposeHeal` is where a model-based fallback would go (for example, "ask a model to choose among these
 * candidates") when the ranking finds nothing. It is deliberately absent: the heal must stay free, repeatable and testable,
 * and a model that picks an element makes it easier to heal a real defect by accident.
 */
import type { Browser, Page } from "playwright";
import { BrowserSession, settle } from "../discovery/browser.js";
import { executeStep, locate, runtimeData, type RuntimeData } from "../web/interpreter.js";
import { nearbyTargets } from "../web/label-fallback.js";
import type { Locator, Step, TestSpec } from "../spec/schema.js";
import type { ScriptRun } from "../validation/runner.js";
import { runTagOf, withRunTag } from "../cleanup/helper.js";
import { makeRunTag } from "../testdata/generate.js";
import { COLLECT_SOURCE, MARKER, type Candidate } from "./candidates.js";
import { eligibility } from "./failure.js";
import { confidenceLabel, describeLocator, rank, whyPicked, type Confidence } from "./rank.js";

export interface HealProposal {
    stepIndex: number;
    oldLocator: Locator;
    newLocator: Locator;
    /** 0..1: how sure the ranking is that this is the same control. */
    confidence: number;
    confidenceLabel: Confidence;
    /** Plain-language explanation shown to the person who approves it. */
    reason: string;
    /** "the “Add to cart” button" */
    oldDescription: string;
    newDescription: string;
}

export type HealResult = { status: "proposed"; proposal: HealProposal } | { status: "none"; reason: string };

export interface HealInput {
    browser: Browser;
    baseUrl: string;
    spec: TestSpec;
    run: ScriptRun;
    credentials?: { username: string; password: string; totpSecret?: string };
}

/** Steps that change the page or what the app holds (a request that makes a record) and are therefore replayed to reach the failing step. Checks are not repeated. */
export const REPLAYED = new Set<Step["action"]>(["navigate", "back", "click", "fill", "select", "check", "press", "hover", "wait", "upload", "drag", "dialog", "remember", "clock", "condition", "request"]);

/**
 * Why the steps before `stepIndex` cannot be repeated here, or undefined: an emailed code and another account's sign-in need what only a
 * test run has (the mailbox, the account's details). Leaving such a step out would examine another page than the one the run failed on.
 */
export function unrepeatable(steps: readonly Step[], stepIndex: number): string | undefined {
    const i = steps.slice(0, stepIndex).findIndex((s) => s.action === "email" || s.action === "continueAs");
    if (i < 0) return undefined;
    return `step ${i + 1} ${steps[i]!.action === "email" ? "reads an email" : "signs in as another test account"}, which only a test run can do, so the page at the failing step could not be reached`;
}
export const STEP_TIMEOUT = 6_000;
const OVERALL_TIMEOUT = 90_000;

const none = (reason: string): HealResult => ({ status: "none", reason });
/** Text a locator can be built on: no placeholder, not too long. */
export const usable = (s: string | null | undefined): s is string => Boolean(s) && !s!.includes("{{") && s!.length < 200;

/** Locators that could stand for `cand`, best first. The first one that finds exactly this element wins. */
export function locatorOptions(old: Locator, c: Candidate): Locator[] {
    const byRole: Locator[] = c.role && usable(c.name) ? [{ by: "role", role: c.role, value: c.name, exact: true }] : [];
    const byTestId: Locator[] = usable(c.testId) ? [{ by: "testId", value: c.testId }] : [];
    switch (old.by) {
        case "role":
            return [...byRole, ...byTestId];
        case "text":
            return [...(usable(c.text) ? [{ by: "text", value: c.text, exact: true } as Locator] : []), ...byRole, ...byTestId];
        case "label":
            return [...(usable(c.label) ? [{ by: "label", value: c.label, exact: true } as Locator] : []), ...byRole, ...byTestId];
        case "placeholder":
            return [...(usable(c.placeholder) ? [{ by: "placeholder", value: c.placeholder, exact: true } as Locator] : []), ...byRole, ...byTestId];
        case "testId":
            return [...byTestId, ...byRole];
        case "css":
            return [...byTestId, ...(c.id && /^[\w-]+$/.test(c.id) ? [{ by: "css", value: `#${c.id}` } as Locator] : []), ...byRole];
        // An image by its alt text, an element by its title: the page names them for people, so the accessible name is the replacement.
        case "altText":
        case "title":
            return [...byRole, ...byTestId];
    }
}

/**
 * The spec a repair replays: a test that makes records types a run tag of its own, as its runs do (validator.ts runAgain), or its sign-up
 * meets "already registered" and the page at the failing step is not the one the run saw. `back` writes a locator found on that page with
 * the test's own tag again (a locator, a sentence), so the suggestion fits the stored test.
 */
export function replayOf(spec: TestSpec): { spec: TestSpec; back: <T>(found: T) => T } {
    const stored = runTagOf(spec);
    if (!stored) return { spec, back: (found) => found };
    const fresh = makeRunTag();
    return { spec: withRunTag(spec, fresh), back: (found) => JSON.parse(JSON.stringify(found).split(fresh).join(stored)) };
}

/** The first option that Playwright resolves to exactly the candidate element (the one marked with `key`). */
export async function verified(page: Page, options: Locator[], key: number, data: RuntimeData): Promise<Locator | undefined> {
    for (const option of options) {
        try {
            const loc = locate(page, option, data);
            if ((await loc.count()) !== 1) continue;
            if ((await loc.getAttribute(MARKER, { timeout: 2_000 })) === String(key)) return option;
        } catch {
            /* this option cannot be used; try the next */
        }
    }
    return undefined;
}

async function heal(input: HealInput): Promise<HealResult> {
    const { run } = input;
    const { spec, back } = replayOf(input.spec);
    const eligible = eligibility(spec, run);
    if (!eligible.ok) return none(eligible.reason);
    const { stepIndex, step, locator: old } = eligible.target;
    const cannot = unrepeatable(spec.steps, stepIndex);
    if (cannot) return none(cannot);

    const session = await BrowserSession.launch(input.browser, { startUrl: input.baseUrl });
    try {
        const { page } = session;
        page.setDefaultTimeout(STEP_TIMEOUT);
        const data = runtimeData(spec.testData, input.credentials);
        for (const prior of spec.steps.slice(0, stepIndex)) {
            if (!REPLAYED.has(prior.action)) continue;
            try {
                await executeStep(page, prior, data, input.baseUrl, STEP_TIMEOUT, { near: nearbyTargets(spec.steps, spec.steps.indexOf(prior)) });
            } catch {
                return none("the steps before the failing one could not be repeated, so the page could not be examined");
            }
        }
        await settle(page);

        // The element must really be absent now; if it is there but unusable (hidden, disabled), renaming is not the problem.
        if ((await locate(page, old, data).count()) > 0) return none("the element is on the page, so it is not missing");

        const all = (await page.evaluate(COLLECT_SOURCE)) as Candidate[];
        const interactive = step.action !== "assert" && step.action !== "hover";
        const candidates = interactive ? all.filter((c) => !c.disabled) : all;
        const ranking = rank(old, step.action, candidates);
        if (ranking.status === "ambiguous") {
            const names = ranking.options.map((o) => `“${o.cand.name || o.cand.text || o.cand.testId || o.cand.tag}”`).join(", ");
            return none(`${ranking.options.length} elements look like a match (${names}); guessing would risk testing the wrong one`);
        }
        if (ranking.status === "none") return none("nothing on the page is a close enough match");

        const best = ranking.best;
        const newLocator = await verified(page, locatorOptions(old, best.cand), best.cand.key, data);
        if (!newLocator) return none("the matching element cannot be described by a locator that finds only it");

        // The expectation of a check never changes. It has to hold for the element we would point it at, as it stands now;
        // if it does not, the application is what is different and this stays a finding.
        if (step.action === "assert") {
            try {
                await executeStep(page, { ...step, locator: newLocator }, data, input.baseUrl, 2_500);
            } catch {
                return none("a similar element exists, but the check still fails on it: that is a result about the application, not a broken locator");
            }
        }
        const stored = { old: back(old), new: back(newLocator) };
        return {
            status: "proposed",
            proposal: {
                stepIndex,
                oldLocator: stored.old,
                newLocator: stored.new,
                confidence: Math.round(best.score * 100) / 100,
                confidenceLabel: confidenceLabel(best.score),
                reason: back(whyPicked(old, best)),
                oldDescription: describeLocator(stored.old),
                newDescription: describeLocator(stored.new),
            },
        };
    } finally {
        await session.close();
    }
}

/** Never throws and never takes longer than a minute and a half: a failed analysis only means "no proposal". */
export async function proposeHeal(input: HealInput): Promise<HealResult> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            heal(input),
            new Promise<HealResult>((resolve) => {
                timer = setTimeout(() => resolve(none("the analysis took too long")), OVERALL_TIMEOUT);
            }),
        ]);
    } catch (err) {
        return none(`the page could not be examined (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`);
    } finally {
        clearTimeout(timer);
    }
}
