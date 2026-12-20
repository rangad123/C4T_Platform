/** Types for deploy trigger tokens (the API shape lives in src/platform/automation/triggers-routes.ts). */
export interface TriggerToken {
    id: string;
    label: string | null;
    /** Last four characters of the token, to tell tokens apart. The token itself is shown once, at creation. */
    hint: string;
    allowUrl: boolean;
    createdAt: string;
    lastUsedAt: string | null;
    revokedAt: string | null;
    /** The runbook this token starts instead of a plain re-run (see features/runbooks). */
    runbookId?: string | null;
    runbookName?: string | null;
    /** An Agent Workspace project: the testing agent the token runs. */
    agentId?: string | null;
    agentName?: string | null;
}

export interface TriggerList {
    minSecondsBetweenRuns: number;
    tokens: TriggerToken[];
}

/** The agent a new token starts on: the first that can run, so not the API agent while it still needs its OpenAPI address. */
export const defaultTokenAgent = (agents: ReadonlyArray<{ id: string; status?: string }>): string | undefined => (agents.find((a) => a.status !== "needs-input") ?? agents[0])?.id;

/**
 * What a pipeline runs, shown right after a token is created (the only moment the token is known). A gate, not a fire-and-forget
 * call: the step fails when the run cannot start (an answer other than 2xx, printed) and waits for the result, failing unless the run
 * passed. A token linked to a run sequence answers with a runId, not a jobId; the status route takes either. The status code is read
 * with -w, not --fail-with-body, which curl before 7.76 (Ubuntu 20.04, Debian 11) does not know. The commit comes from whichever CI it runs on (GitHub Actions, GitLab, Azure Pipelines, Jenkins); an empty one is accepted.
 */
export function curlExample(origin: string, token: string): string {
    const base = `${origin}/api/triggers/${token}`;
    return [
        `COMMIT="\${GITHUB_SHA:-\${CI_COMMIT_SHA:-\${BUILD_SOURCEVERSION:-$GIT_COMMIT}}}"`,
        `RUN=$(curl -sS -w '\\n%{http_code}' -X POST "${base}/run" \\`,
        `  -H "content-type: application/json" \\`,
        `  -d '{"commit":"'"$COMMIT"'","environment":"staging"}')`,
        `case "$RUN" in *[!0-9]2[0-9][0-9]) ;; *) echo "$RUN"; exit 1;; esac`,
        `JOB=$(echo "$RUN" | sed -n -e 's/.*"jobId":"\\([^"]*\\)".*/\\1/p' -e 's/.*"runId":"\\([^"]*\\)".*/\\1/p' | head -n 1)`,
        `[ -n "$JOB" ] || { echo "$RUN"; exit 1; }`,
        `while :; do`,
        `  sleep 20`,
        `  STATUS=$(curl -sS --retry 5 -w '\\n%{http_code}' "${base}/status/$JOB")`,
        `  case "$STATUS" in *[!0-9]2[0-9][0-9]) ;; *) echo "$STATUS"; exit 1;; esac`,
        `  case "$STATUS" in *'"finished":true'*) break;; esac`,
        `done`,
        `echo "$STATUS"`,
        `case "$STATUS" in *'"passed":true'*) ;; *) exit 1;; esac`,
    ].join("\n");
}
