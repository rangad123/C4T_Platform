import { xmlSafe } from "../../shared/xlsx.js";

/** One test's latest result, in the shape the JUnit writer needs (no database access here). */
export interface JunitCase {
    suite: string;
    testKey: string;
    title: string;
    kind: string;
    priority: string;
    validationStatus: string;
    validationReason: string | null;
    /** The most recent execution; absent when the test never ran. */
    last?: { status: string; durationMs: number | null; error: string | null };
    /** In quarantine: a failure is reported as skipped ("quarantined: reason") and does not count as a failure. */
    quarantine?: { reason: string };
    /** A person marked its problem "not a bug" (findings/dismissed.ts): a passing case with their reason in its output. */
    notABug?: string;
    /** A finding the gate lets through (`ai-test --fail-on`): a passing case with this text in its output. */
    belowGate?: string;
    /** Not run because a shared part it uses changed after approval, and the gate fails on that (`ai-test`): a failure with this reason. */
    held?: string;
}

// XML 1.0 forbids most control characters, even escaped, and lone surrogates (a 300-character cut can split an emoji).
const esc = (s: string) => xmlSafe(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * JUnit XML of each test's most recent validation run — for CI systems and test-management tools.
 * Never-executed tests are <skipped/>; NEEDS_REVIEW findings are failures (type "application-finding"), unless a person marked them not a bug.
 * Shared by the REST endpoint and the `ai-test` command so both produce identical files.
 */
export function buildJunit(suiteName: string, tests: JunitCase[]): string {
    let failures = 0;
    let skipped = 0;
    let time = 0;
    const cases = tests.map((t) => {
        const last = t.last;
        const secs = (last?.durationMs ?? 0) / 1000;
        time += secs;
        const open = `    <testcase classname="${esc(t.suite)}" name="${esc(`${t.testKey}: ${t.title}`)}" time="${secs.toFixed(3)}">`;
        const props = `\n      <properties><property name="validation" value="${t.validationStatus}"/><property name="kind" value="${t.kind}"/><property name="priority" value="${t.priority}"/></properties>`;
        if (t.held !== undefined) {
            failures++;
            return `${open}${props}\n      <failure type="held-back" message="${esc(t.held.split("\n")[0]!.slice(0, 300))}">${esc(t.held)}</failure>\n    </testcase>`;
        }
        if (!last) {
            skipped++;
            return `${open}${props}\n      <skipped message="not executed"/>\n    </testcase>`;
        }
        // A risky check that skipped itself, or a test changed since it last ran: its newest run says nothing about it now.
        if (last.status === "skipped" || t.validationStatus === "PENDING") {
            skipped++;
            const why = last.status === "skipped" ? (last.error ?? "skipped") : (t.validationReason ?? "not run since it was changed");
            return `${open}${props}\n      <skipped message="${esc(why.split("\n")[0]!.slice(0, 300))}"/>\n    </testcase>`;
        }
        if (t.notABug !== undefined) return `${open}${props}\n      <system-out>${esc(`Marked not a bug: ${t.notABug}`)}</system-out>\n    </testcase>`;
        if ((last.status !== "passed" || t.validationStatus === "NEEDS_REVIEW") && t.quarantine) {
            skipped++;
            return `${open}${props}` + `
      <skipped message="${esc(`quarantined: ${t.quarantine.reason}`.slice(0, 300))}"/>
    </testcase>`;
        }
        if (t.belowGate !== undefined) return `${open}${props}\n      <system-out>${esc(t.belowGate)}</system-out>\n    </testcase>`;
        if (last.status !== "passed" || t.validationStatus === "NEEDS_REVIEW") {
            failures++;
            const type = t.validationStatus === "NEEDS_REVIEW" ? "application-finding" : "test-failure";
            const message = t.validationReason ?? last.error ?? last.status;
            return `${open}${props}\n      <failure type="${type}" message="${esc(message.split("\n")[0]!.slice(0, 300))}">${esc(message)}</failure>\n    </testcase>`;
        }
        return `${open}${props}\n    </testcase>`;
    });
    return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="${esc(suiteName)}" tests="${tests.length}" failures="${failures}" skipped="${skipped}" time="${time.toFixed(3)}">\n  <testsuite name="${esc(suiteName)}" tests="${tests.length}" failures="${failures}" skipped="${skipped}" time="${time.toFixed(3)}">\n${cases.join("\n")}\n  </testsuite>\n</testsuites>\n`;
}
