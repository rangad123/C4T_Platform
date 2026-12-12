/**
 * The agents whose checks are rule-based: their web run asks the AI nothing about the pages (the crawl's own page types pick the pages,
 * orchestrator.ts aiReadingOptional) and needs no usable AI key unless it explores a phone app (job-runner.ts, preflight/requirements.ts).
 * Its own file so the web app can read it without the server's agent catalogue.
 */
export const RULE_BASED_AGENTS: ReadonlySet<string> = new Set(["accessibility", "security", "responsive-ui", "performance"]);

/**
 * A run its starter may start without a usable AI key: a rule-based agent's run that explores no phone app, and an exploration of no
 * agent that explores the API alone (its tests come from the API document, generators/api.ts; the Explore page asks for that when there is no key).
 */
export function runsWithoutAi(agentId: string | null | undefined, targets: readonly string[] | undefined): boolean {
    if (targets?.includes("mobile")) return false;
    return agentId ? RULE_BASED_AGENTS.has(agentId) : targets?.length === 1 && targets[0] === "api";
}
