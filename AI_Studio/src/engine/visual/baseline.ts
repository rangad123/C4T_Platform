/**
 * Visual regression: baseline screenshots of key pages, compared on every later validation.
 *
 * Lifecycle (driven by the validator):
 *  1. First run of a visual test on a machine type has no baseline (see machineType) → Playwright writes one and fails the test with
 *     "A snapshot doesn't exist". The validator stores the new baseline and immediately re-runs.
 *  2. That re-run is a stability check: a page that renders differently on two consecutive loads
 *     (clocks, carousels, ads) cannot be baselined → FAILED_VALIDATION (unreliable test), not a finding.
 *  3. Later runs compare against the approved baseline. A difference is an application change →
 *     NEEDS_REVIEW with expected / actual / diff images; a reviewer either fixes the app or accepts the
 *     new screenshot as the baseline.
 *
 * Playwright's toHaveScreenshot already retakes screenshots until two consecutive ones match before
 * comparing, so no fixed waits are needed.
 */
import { pinToday } from "../web/conditions.js";
import { selectKeyPages, stayedStep } from "../a11y/specs.js";
import type { DraftSpec } from "../api/test-specs.js";
import { savedSignInTags, signedInPageSteps, signedInPreconditions, signedInTitle, type SignedInPlan } from "../identity/signed-in.js";
import type { Step, TestSpec } from "../spec/schema.js";
import type { AppModel } from "../understanding/app-model.js";
import type { ScriptRun } from "../validation/runner.js";
import type { BrowserLaunch } from "../browsers/choice.js";
import { TEST_FILE_PREFIX } from "../web/pages.js";

/** Differing pixels tolerated by default. Same-browser renders are normally pixel-identical. */
export const DEFAULT_MAX_DIFF_PIXELS = 100;

export function maxDiffPixels(expected: string | number | undefined): number {
    const n = Number(expected);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_MAX_DIFF_PIXELS;
}

/** Baseline file name for the screenshot assertion at step `index` (0-based) of a test. */
export function snapshotName(testId: string, index: number): string {
    return `${testId}-${index + 1}.png`;
}

/**
 * Approved screenshots are kept per machine type (owner 2026-12-12, item 26): fonts and anti-aliasing differ between systems and
 * browsers, so a picture from one never judges another. A baseline is stored as `<snapshot>.<machine>.png`, for example
 * `WEB-001-3.win32-chrome.png`; one without a machine (stored before machine types) is used by any machine that has none of its own.
 */
export const machineType = (browser?: BrowserLaunch): string => `${process.platform}-${browser?.channel ?? "chromium"}`;

/** `WEB-001-3.png` as stored for `machine` (`WEB-001-3.<machine>.png`); a run's new screenshot `WEB-001-3-actual.png` the same way. */
export const machineName = (name: string, machine: string): string => name.replace(/(-actual)?\.png$/, `.${machine}$&`);

const OF_MACHINE = /^(.+)\.([a-z0-9]+-(?:chromium|chrome|msedge))\.png$/;

/**
 * The stored baselines a run on `machine` compares with, under the snapshot names its script uses: its own machine's, otherwise one
 * from before machine types; never another machine's (with none, the run captures this machine's, as a first run does).
 * Test files that travel with the baselines (`upload--…`) pass unchanged.
 */
export function baselinesFor<T extends { name: string }>(files: readonly T[], machine: string): T[] {
    const chosen = new Map<string, T>();
    for (const f of files) {
        const m = f.name.startsWith(TEST_FILE_PREFIX) ? null : OF_MACHINE.exec(f.name);
        if (!m) {
            if (!chosen.has(f.name)) chosen.set(f.name, f);
        } else if (m[2] === machine) chosen.set(`${m[1]}.png`, { ...f, name: `${m[1]}.png` });
    }
    return [...chosen.values()];
}

const screenshotStep = (): Step => ({ action: "assert", check: "screenshot", expected: DEFAULT_MAX_DIFF_PIXELS, description: "Page matches its approved baseline screenshot" });

export function generateVisualSpecs(model: AppModel, opts: { maxPages: number; /** Times the usual per-type limit of key pages (engine/levels); default 1. */ perTypeScale?: number; /** Pages only a signed-in account can open (they get signed-in specs instead). */ excludePaths?: ReadonlySet<string> }): DraftSpec[] {
    const skip = opts.excludePaths ?? new Set<string>();
    return selectKeyPages(model, opts.maxPages + skip.size, opts.perTypeScale)
        .filter(({ page }) => !skip.has(page.path || "/"))
        .slice(0, opts.maxPages)
        .map(({ page, label, priority }) => {
        const path = page.path || "/";
        const steps: Step[] = [
            { action: "navigate", url: path, description: `Open ${path}` },
            // A redirect (to a sign-in page) would be baselined under this page's name: it ends "not checked" instead.
            ...stayedStep(path),
            screenshotStep(),
        ];
        return {
            title: `${label ? `${label} page` : "Page"} looks the same as its approved baseline (${path})`,
            description: `Full-page screenshot of "${page.title?.trim() || path}" compared with the approved baseline.`,
            kind: "web",
            category: "Visual",
            type: "visual",
            priority,
            preconditions: [],
            steps,
            expectedResults: ["The page renders identically to its approved baseline screenshot"],
            testData: {},
            tags: ["visual"],
            source: { origin: "visual-baseline" },
            // Dates and "x minutes ago" on the page would change the screenshot every day.
            pinnedTime: pinToday(),
        };
    });
}

/**
 * Baselines for pages behind a login: sign in as the account, open the page, compare the screenshot. The stability re-run and
 * the "not visually stable" rule are the validator's and apply unchanged (the sign-in is part of every run).
 */
export function generateSignedInVisualSpecs(plan: SignedInPlan): DraftSpec[] {
    return plan.accounts.flatMap(({ account, pages }) =>
        pages.map((p): DraftSpec => ({
            title: signedInTitle(`${p.label ? `${p.label} page` : "Page"} looks the same as its approved baseline (${p.path})`, account),
            description: `Signs in as ${account.who === "the default account" ? "the project's default account" : `the “${account.who}” account`}, then compares a full-page screenshot of "${p.name}" with the approved baseline.`,
            kind: "web",
            category: "Visual",
            type: "visual",
            priority: p.priority,
            preconditions: signedInPreconditions(account),
            steps: signedInPageSteps(account, plan.form, p.path, [...stayedStep(p.path), screenshotStep()]),
            expectedResults: ["The page renders identically to its approved baseline screenshot"],
            testData: {},
            tags: ["visual", "signed-in", ...savedSignInTags(account)],
            source: { origin: "visual-baseline" },
            // Not pinned: a signed-in page's session can depend on the real time.
        })),
    );
}

export function hasScreenshotStep(spec: TestSpec): boolean {
    return spec.steps.some((s) => s.action === "assert" && s.check === "screenshot");
}

const MISSING = /A snapshot doesn't exist at/i;
const DIFFERENT = /(\d+) pixels? \(ratio [\d.]+ of all image pixels\) (?:are|is) different|Expected an image \d+px by \d+px, received \d+px by \d+px/i;

/**
 * The run wrote baselines that did not exist yet (the first visual run). Older Playwright versions fail such a run with "A snapshot doesn't
 * exist at ..."; newer ones (with --update-snapshots=missing) write the baseline and pass. Either way the baselines are new and the test
 * still has to be checked against them.
 */
export function isMissingBaseline(run: ScriptRun): boolean {
    if ((run.newBaselines?.length ?? 0) === 0) return false;
    return run.status === "passed" || MISSING.test(run.error ?? "");
}

/**
 * When a run failed *because the page no longer matches its baseline*, a concise reason; otherwise
 * undefined (the page did not load, etc. — ordinary failures).
 */
export function visualFinding(spec: TestSpec, run: ScriptRun): string | undefined {
    if (!hasScreenshotStep(spec)) return undefined;
    const failed = run.steps.find((s) => s.status === "failed");
    const step = failed ? spec.steps[failed.index] : undefined;
    if (!step || step.action !== "assert" || step.check !== "screenshot") return undefined;
    const message = failed?.error ?? run.error ?? "";
    const m = DIFFERENT.exec(message);
    if (!m) return undefined;
    const what = m[1] ? `${m[1]} pixels differ` : "the page size changed";
    return `Visual change: ${what} from the approved baseline (step "${failed!.title}"). Review the diff; accept the new screenshot if the change is intended.`;
}
