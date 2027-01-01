/**
 * The agents whose checks are rule-based: their web run asks the AI nothing about the pages (the crawl's own page types pick the pages,
 * orchestrator.ts aiReadingOptional) and needs no usable AI key unless it explores a phone app (job-runner.ts, preflight/requirements.ts).
 * Its own file so the web app can read it without the server's agent catalogue.
 */
const RULE_BASED_AGENTS: ReadonlySet<string> = new Set(["accessibility", "security", "responsive-ui", "localization", "performance"]);

/**
 * A run of a rule-based agent, or of the UX agent without AI screen review asked for (owner 2026-12-18, bench-practice-11): its script
 * errors, failed requests and broken links are rules too. With the screen review on, the UX agent needs the AI.
 */
export function ruleBasedRun(agentId: string | null | undefined, visionChecks?: boolean): boolean {
    return Boolean(agentId && (RULE_BASED_AGENTS.has(agentId) || (agentId === "ux" && visionChecks !== true)));
}

/**
 * A run its starter may start without a usable AI key: a rule-based run (ruleBasedRun) that explores no phone app, and an exploration of no
 * agent that explores the API alone (its tests come from the API document, generators/api.ts; the Explore page asks for that when there is no key).
 */
export function runsWithoutAi(agentId: string | null | undefined, targets: readonly string[] | undefined, visionChecks?: boolean): boolean {
    if (targets?.includes("mobile")) return false;
    return agentId ? ruleBasedRun(agentId, visionChecks) : targets?.length === 1 && targets[0] === "api";
}

/** First words of the note of a rule-based run whose every test gave a result (job-runner.ts partialNote). */
const FOUND_PROBLEMS = "Every test ran and gave a result: ";
/** That note: a fixed rule's finding is a result, so the run completed and found problems. */
export const foundProblemsNote = (found: number, total: number): string => `${FOUND_PROBLEMS}${found} of ${total} found a problem.`;
/** First words of the note of a Localization run that checked every page it opened and found something to review: it makes no tests. */
const PAGES_CHECKED = "Every page was checked in every language: ";
export const pagesCheckedNote = (findings: number): string => `${PAGES_CHECKED}${findings === 1 ? "1 finding" : `${findings} findings`} to review.`;
export const isPagesCheckedNote = (error: string | null | undefined): boolean => (error ?? "").startsWith(PAGES_CHECKED);
/** First words of the note of a Localization run some of whose pages (one address in one language each) could not be checked. */
const PAGES_NOT_CHECKED = "Not every page could be checked in every language: ";
export const pagesNotCheckedNote = (notChecked: number, asked: number, whatWentWrong: string): string => `${PAGES_NOT_CHECKED}${notChecked} of ${asked} ${notChecked === 1 ? "was" : "were"} not checked.${whatWentWrong}`;
/** How many pages that note says were not checked; undefined for any other note. */
export const pagesNotChecked = (error: string | null | undefined): number | undefined => {
    const m = (error ?? "").startsWith(PAGES_NOT_CHECKED) ? /^(\d+) of /.exec(error!.slice(PAGES_NOT_CHECKED.length)) : null;
    return m ? Number(m[1]) : undefined;
};
/** First words of a partly completed run's note when only its tests have no clear result (job-runner.ts partialNote). */
const NO_CLEAR_RESULT = "Not every one of its ";
/** The note says how the tests ended, which the agent's outcome tells test by test; any other note says part of the run itself went wrong. */
export const isResultsNote = (error: string | null | undefined): boolean => isFoundProblemsNote(error) || (error ?? "").startsWith(NO_CLEAR_RESULT);
/**
 * A run that completed and found problems: never "partly completed". Its job still ends PARTIALLY_COMPLETED, so triggers, runbooks and
 * gates count its problems as before; only the words differ.
 */
export const completedWithProblems = (job: { status: string; error?: string | null }): boolean => job.status === "PARTIALLY_COMPLETED" && isFoundProblemsNote(job.error);
/** The job's error is that note: nothing went wrong, so the run page shows it as no problem. */
export const isFoundProblemsNote = (error: string | null | undefined): boolean => (error ?? "").startsWith(FOUND_PROBLEMS) || isPagesCheckedNote(error);
