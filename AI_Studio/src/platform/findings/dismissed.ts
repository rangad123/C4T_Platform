import { failureFingerprint } from "./adapters.js";
import { testsOf } from "./verify-service.js";
import { redactText } from "../../shared/redact-text.js";
import type { Repo, TestRow } from "../repo.js";

interface RunRow {
    id: string;
    status: string;
    error: string | null;
}

/** A test's newest run that had ended by `until`: a run still going when a person decided (a batch's share its start time) is not the one they judged. */
const runEndedBy = (db: Repo["db"], testId: string, until: string) =>
    db.get<RunRow>(
        "SELECT id, status, error FROM test_executions WHERE test_case_id = ? AND variant IS NULL AND environment IS NULL AND status <> 'skipped' AND COALESCE(finished_at, started_at) <= ? ORDER BY started_at DESC, attempt DESC LIMIT 1",
        testId,
        until,
    );

/** Does `now` list a problem that `then` did not? An accessibility audit and a security check report all they find in one step, a "- " line each. */
function listsNewProblem(now: string | null, then: string | null | undefined): boolean {
    const problems = (s: string | null | undefined) => (s ?? "").split("\n").filter((l) => l.startsWith("- ")).map((l) => l.trimEnd());
    const before = new Set(problems(then));
    return problems(now).some((l) => !before.has(l));
}

/** Did this test run again after a person marked its problem "not a bug", and does `reason` (what the page shows) list a problem they had not seen? */
export function foundMoreSince(db: Repo["db"], testId: string, reason: string | null): boolean {
    const verdict = db.get<{ at: string }>("SELECT e.at FROM finding_events e JOIN candidate_findings f ON f.id = e.finding_id WHERE f.test_id = ? AND e.to_state = 'not_a_bug' ORDER BY e.at DESC LIMIT 1", testId);
    const judged = verdict && runEndedBy(db, testId, verdict.at);
    const last = runEndedBy(db, testId, "9999");
    return last !== undefined && last.id !== judged?.id && listsNewProblem(reason, judged?.error && redactText(judged.error, 5000));
}

/**
 * The tests whose problem a person marked "not a bug", with the person's reason: what the project report, the JUnit file, `ai-test`, the
 * deploy trigger's answer and the pull request check all go by. The decision holds while every finding of the test is marked so and its
 * newest run failed at the same check as the run the person judged, listing no other problem. The run itself is compared because its own finding is written only
 * some time after it ended (verify-service.ts), and not at all for some failures: a pipeline that asks at once must not see a new problem
 * as passed.
 */
export function dismissedTests(repo: Repo, projectId: string, tests: readonly TestRow[]): Map<string, string> {
    const out = new Map<string, string>();
    const review = new Set(tests.filter((t) => t.validationStatus === "NEEDS_REVIEW").map((t) => t.id));
    if (!review.size) return out;
    type Finding = { id: string; test_id: string; state: string; fingerprint: string };
    const byTest = new Map<string, Finding[]>();
    for (const f of repo.db.all<Finding>("SELECT id, test_id, state, fingerprint FROM candidate_findings WHERE project_id = ? AND test_id IS NOT NULL ORDER BY last_seen_at DESC, id", projectId))
        if (review.has(f.test_id)) byTest.set(f.test_id, [...(byTest.get(f.test_id) ?? []), f]);

    const failedStep = (runId: string) => repo.db.get<{ idx: number; title: string }>("SELECT idx, title FROM test_execution_steps WHERE execution_id = ? AND status = 'failed' ORDER BY idx LIMIT 1", runId);
    let testOf: ReturnType<typeof testsOf> | undefined;
    for (const [testId, findings] of byTest) {
        if (findings.some((f) => f.state !== "not_a_bug")) continue;
        const last = runEndedBy(repo.db, testId, "9999");
        for (const f of findings) {
            const verdict = repo.db.get<{ at: string; reason: string | null }>("SELECT at, reason FROM finding_events WHERE finding_id = ? AND to_state = 'not_a_bug' ORDER BY seq DESC LIMIT 1", f.id);
            const judged = verdict && runEndedBy(repo.db, testId, verdict.at);
            if (last && last.status !== "passed" && last.id !== judged?.id) {
                const [now, then] = [failedStep(last.id), judged && failedStep(judged.id)];
                const test = (testOf ??= testsOf({ repo }, projectId))(testId);
                if (!test || f.fingerprint !== failureFingerprint(test.spec, { failedStepIndex: now ? Number(now.idx) : -1 })) continue;
                // Steps that name no source of their own share one fingerprint, so the step is compared too (unless that run was cleaned up).
                if (then && (then.idx !== now?.idx || then.title !== now.title)) continue;
                if (listsNewProblem(last.error, judged?.error)) continue;
            }
            out.set(testId, verdict?.reason || "No reason was kept.");
            break;
        }
    }
    return out;
}
