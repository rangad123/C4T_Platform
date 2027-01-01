/**
 * What a failed check expected and what it got, read from the error the test runner reported (Playwright prints "Expected: ..." and
 * "Received: ..." lines). Pure text work: nothing is run, nothing is fetched, and nothing is guessed. When the error has no such
 * lines there are no facts, and the caller shows the error as it is.
 *
 * The values are plain strings, one line each, capped. They come from the application's own answers and pages, so a caller treats
 * them as text to show, never as markup or as an instruction.
 */
import type { Step } from "../spec/schema.js";

/** Most characters of one value. */
export const FACT_MAX = 200;

export interface FailureFacts {
    /** What the test expected, as a short plain string ("HTTP 200", "2xx", "Added to the cart"). */
    expected?: string;
    /** What it got instead ("HTTP 401", "4xx", "Added"). */
    actual?: string;
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/g;
const EXPECTED = /^[ \t]*Expected(?: (?:string|substring|pattern|value|result))?:[ \t]*(.+?)[ \t]*$/m;
const RECEIVED = /^[ \t]*Received(?: (?:string|value|result))?:[ \t]*(.+?)[ \t]*$/m;
/** Playwright 1.5x+ says a missing element on its own line instead of in "Received:". */
const NOT_FOUND = /^[ \t]*Error: element\(s\) not found[ \t]*$/m;

function plain(raw: string): string {
    let v = raw.trim();
    // Playwright prints texts in double quotes and "not there" in angle brackets.
    if (/^<element\(s\) not found>$/i.test(v)) return "not found on the page";
    if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    return v.length > FACT_MAX ? `${v.slice(0, FACT_MAX - 1)}…` : v;
}

/**
 * The facts in an error message, or undefined when it names neither. `step` (the step of the test that failed) lets a status check say
 * "HTTP 200" and "2xx" instead of a bare number.
 */
export function failureFacts(message: string | null | undefined, step?: Step): FailureFacts | undefined {
    if (!message) return undefined;
    const text = message.replace(ANSI, "");
    const e = EXPECTED.exec(text)?.[1];
    const r = RECEIVED.exec(text)?.[1] ?? (NOT_FOUND.test(text) ? "<element(s) not found>" : undefined);
    if (e === undefined && r === undefined) return undefined;
    let expected = e === undefined ? undefined : plain(e);
    let actual = r === undefined ? undefined : plain(r);
    if (step?.action === "assertResponse") {
        // A status check compares numbers: say what the numbers are.
        if (step.check === "status") {
            if (expected !== undefined && /^\d{3}$/.test(expected)) expected = `HTTP ${expected}`;
            if (actual !== undefined && /^\d{3}$/.test(actual)) actual = `HTTP ${actual}`;
        } else if (step.check === "statusClass") {
            // The script compares the first digit of the status; the test says "2xx".
            if (expected !== undefined && /^\d$/.test(expected)) expected = `${expected}xx`;
            if (actual !== undefined && /^\d$/.test(actual)) actual = `${actual}xx`;
        } else if (step.check === "statusBelow") {
            if (expected !== undefined) expected = expected.replace(/^<\s*(\d+)$/, "below $1");
            if (actual !== undefined && /^\d{3}$/.test(actual)) actual = `HTTP ${actual}`;
        }
    }
    return { ...(expected !== undefined ? { expected } : {}), ...(actual !== undefined ? { actual } : {}) };
}

/** The sentence that names a missing API token as the reason (the platform's wording; the UI shows it as it is). */
export const MISSING_API_TOKEN_REASON = "The test needs the project's API token, and none is saved. Add it where the project keeps it (API access in What the agents need, on the Requirements tab, or the environment the test runs against, under Settings), then run the test again.";

/** What older runs stored for a 401 although the test signed in for itself; nothing writes it now, it is only recognised and explained in reports. */
export const SIGNED_IN_401_REASON = "The application answered 401 (not signed in) although the test signed in first with the project's account. Check that this sign-in works and that the API accepts its session, or save an API token for the project, then run the test again.";

/** The same 401 when the sign-in page did accept the account (the script left no API_NOT_SIGNED_IN note). The first sentence is SIGNED_IN_401_REASON's: older runs stored that one for both. */
export const SESSION_REFUSED_REASON = `${SIGNED_IN_401_REASON.slice(0, SIGNED_IN_401_REASON.indexOf(". ") + 1)} The sign-in page accepted the account, so the API may not take that sign-in. Save an API token for the project, then run the test again.`;

/** The start of the note an API script leaves when its own sign-in did not work (generators/api.ts); why follows. */
export const API_NOT_SIGNED_IN = "The API calls were not signed in: ";

/** The run's one setup message for every API test refused with 401 for want of an API token (each test keeps its own reason too). */
export function apiTokenNeeded(testIds: readonly string[]): string {
    const n = testIds.length;
    const shown = testIds.slice(0, 10).join(", ") + (n > 10 ? ` and ${n - 10} more` : "");
    return `${n} API ${n === 1 ? "test was" : "tests were"} refused with 401 (not signed in) and no API token is saved for the project: ${shown}. Save the project's API token (API access in What the agents need, on the Requirements tab, or the environment the tests run against, under Settings), then run them again.`;
}

/** True for a stored reason that is the missing-token sentence. */
export const isMissingApiToken = (reason: string | null | undefined): boolean => !!reason && reason.startsWith("The test needs the project's API token, and none is saved.");

/**
 * The reason a failed API test failed when it asked for a protected answer without any credential: the step that failed followed a
 * request that sends the project's API credential, the application answered 401, and no token (or auth header) is set for this run.
 * signedIn: the script signs in for its calls (C1), so the sentence says how that went instead of a missing token. Undefined when that is not what happened.
 */
export function missingApiTokenReason(
    spec: { kind: string; steps: Step[] },
    run: { status: string; steps: Array<{ index: number; status: string }>; responses: Array<{ status: number }>; notes?: string[] },
    credentials: { apiToken?: string; apiAuthHeader?: string; signedIn?: boolean },
): string | undefined {
    if (spec.kind !== "api" || run.status === "passed" || credentials.apiToken || credentials.apiAuthHeader) return undefined;
    const failed = run.steps.find((s) => s.status === "failed");
    if (!failed) return undefined;
    const requests = spec.steps.slice(0, failed.index + 1).filter((s): s is Extract<Step, { action: "request" }> => s.action === "request");
    const last = requests.at(-1);
    const answer = run.responses[requests.length - 1];
    if (!last || !answer || answer.status !== 401 || last.auth === "none") return undefined;
    return credentials.signedIn ? (run.notes?.find((n) => n.startsWith(API_NOT_SIGNED_IN)) ?? SESSION_REFUSED_REASON) : MISSING_API_TOKEN_REASON;
}

type CallAnswer = { method?: string; path?: string; status: number };
const callKey = (a: CallAnswer) => `${(a.method ?? "").toUpperCase()} ${(a.path ?? "").split(/[?#]/)[0]}`;

/** The calls (method and path) a run's token-carrying requests (auth not "none") were answered 2xx: what the token was seen to serve. */
export function tokenServedCalls(runs: ReadonlyArray<{ spec: { steps: Step[] }; run: { responses: CallAnswer[] } }>): Set<string> {
    const served = new Set<string>();
    for (const { spec, run } of runs) {
        // A request sent several times at once (C8 `parallel`) records each copy's answer.
        const auths = spec.steps.flatMap((s) => (s.action === "request" ? Array<string>(s.parallel ?? 1).fill(s.auth ?? "default") : []));
        run.responses.forEach((a, i) => {
            if (auths[i] !== undefined && auths[i] !== "none" && a.status >= 200 && a.status < 300) served.add(callKey(a));
        });
    }
    return served;
}

/**
 * A run whose failure follows a request sent with the project's saved API token (auth "default") and answered 401: the token was refused.
 * A 403 counts only for a call the token was answered 2xx in this run (`served`): a session that ended, as Django REST Framework answers
 * it. A call the token never had permission for stays its own result.
 */
export function apiTokenRefused(
    spec: { kind: string; steps: Step[] },
    run: { status: string; steps: Array<{ index: number; status: string }>; responses: CallAnswer[] },
    credentials: { apiToken?: string; apiAuthHeader?: string },
    served: ReadonlySet<string> = new Set(),
): boolean {
    if (spec.kind !== "api" || run.status === "passed" || !(credentials.apiToken || credentials.apiAuthHeader)) return false;
    const failed = run.steps.find((s) => s.status === "failed");
    if (!failed) return false;
    const requests = spec.steps.slice(0, failed.index + 1).filter((s): s is Extract<Step, { action: "request" }> => s.action === "request");
    const last = requests.at(-1);
    const answer = run.responses[requests.length - 1];
    return Boolean(last && last.auth !== "none" && answer && (answer.status === 401 || (answer.status === 403 && served.has(callKey(answer)))));
}

/**
 * Why the tests the token was refused for failed, once the same token served other tests of this run: it stopped being accepted part way
 * (a test signed it out, or it expired). `enders` are this run's tests that send a session-ending call.
 */
export const apiTokenStoppedReason = (refused: number, enders: readonly string[]) =>
    `The project's API token stopped being accepted during this run: ${refused} tests were refused (HTTP 401, or 403 for calls it had been answered before) after other tests had used it. ${enders.length ? `A test that signs out or revokes a credential may have ended it (${enders.slice(0, 5).join(", ")}). ` : ""}Save a fresh API token, then run these tests again.`;
