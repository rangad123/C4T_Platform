/**
 * What the OpenAPI document says a call answers, for the API tests (sheet 28 follow-up). Three rules, no AI:
 *   - streamingReason: a WebSocket upgrade (a documented 101) or an event stream (a text/event-stream answer, documented or seen while
 *     exploring) is not a request/response call: a request test would wait for an answer that never ends. Such a call gets no request
 *     test, with this reason.
 *   - happyStatus: the status a valid request expects: 2xx when the document lists a success, else the one status it lists (an address
 *     that always fails on purpose), else the class of the lowest status it lists.
 *   - answersJson: every documented answer of the call is JSON, so a payload echoed in it is data, not markup (no reflected-payload check).
 * documentedCallerStatus and documentedRefusal are the validator's rules for a valid call this account is refused in a way the document lists.
 */
import type { Step, TestSpec } from "../spec/schema.js";
import type { ApiEndpointModel, OpenApiOperation } from "../understanding/app-model.js";
import type { ScriptRun } from "../validation/runner.js";

/** A documented status as a number; OpenAPI's range keys ("2XX") stand for the first of their class (200). "default" is NaN. */
export const statusNumber = (status: string): number => (/^[1-5]XX$/i.test(status) ? Number(status[0]) * 100 : Number(status));

export function streamingReason(ep: Pick<ApiEndpointModel, "spec" | "stream">): string | undefined {
    const responses = ep.spec?.responses ?? [];
    if (responses.some((r) => r.status === "101")) return "a WebSocket upgrade: request tests cannot hold its connection, so it is not tested here";
    if (ep.stream || responses.some((r) => /^2/.test(r.status) && /^text\/event-stream/i.test(r.contentType ?? ""))) return "an event stream that never ends: a request test would only time out, so it is not tested here";
    return undefined;
}

/** The happy path's status check: `statusClass` 2xx (or the observed class), or the documented status when the call lists no success. */
export function happyStatus(ep: Pick<ApiEndpointModel, "spec" | "source" | "statuses">): { check: "status" | "statusClass"; expected: string | number } {
    // A call seen succeeding expects success, whatever came first: an app asks GET /api/me on its sign-in page too, and is answered 401
    // there. A 304 is the browser's cache revalidating a success.
    if (ep.source === "network") return { check: "statusClass", expected: ep.statuses.some((s) => (s >= 200 && s < 300) || s === 304) ? "2xx" : `${String(ep.statuses[0] ?? 200).charAt(0)}xx` };
    // A range key ("2XX") counts as its class: "2XX" and "404" list a success.
    const listed = (ep.spec?.responses ?? []).map((r) => statusNumber(r.status)).filter((n) => Number.isInteger(n) && n >= 100).sort((a, b) => a - b);
    if (!listed.length || listed.some((n) => n >= 200 && n < 300)) return { check: "statusClass", expected: "2xx" };
    if (listed.length === 1) return { check: "status", expected: listed[0]! };
    return { check: "statusClass", expected: `${String(listed[0]).charAt(0)}xx` };
}

/** Every answer the call documents with a body is JSON (an OpenAPI call), or it was seen answering JSON (an observed call). */
export function answersJson(ep: Pick<ApiEndpointModel, "spec" | "source" | "responseSchema">): boolean {
    if (ep.source === "network") return Boolean((ep.responseSchema as { type?: unknown } | undefined)?.type);
    const typed = (ep.spec?.responses ?? []).filter((r) => r.contentType);
    // Spring's springdoc writes "*/*" for every answer it does not know the type of: one with an object or list schema is data, not a page.
    const data = (r: (typeof typed)[number]) => r.contentType === "*/*" && ["object", "array"].includes((r.schema as { type?: string } | undefined)?.type ?? "");
    return typed.length > 0 && typed.every((r) => /json/i.test(r.contentType!) || data(r));
}

interface EndpointDoc {
    path: string;
    spec?: OpenApiOperation;
}

/** A happy-path test that failed at its 2xx check only, with the status it was answered and the document's line for that status, if listed. */
function documentedAnswer(spec: TestSpec, run: ScriptRun, endpointDoc: unknown) {
    const doc = endpointDoc as EndpointDoc | undefined;
    if (spec.kind !== "api" || !spec.tags.includes("happy-path") || !doc?.spec) return undefined;
    const at = spec.steps.findIndex((s) => s.action === "assertResponse" && s.check === "statusClass" && s.expected === "2xx");
    if (at < 0 || run.failedStepIndex !== at) return undefined;
    const answer = run.responses.at(-1);
    const listed = answer && doc.spec.responses.find((r) => r.status === String(answer.status));
    return answer && listed ? { at, answer, listed, doc } : undefined;
}

/**
 * A happy-path API test that failed only because this account was answered a 404 the document lists for an address without an id (the
 * account has none of it yet). Returns the test rewritten to expect that status, or undefined (it stays a failure: a 404 for a record or
 * any undocumented status may be a defect; a documented 403 is documentedRefusal's finding).
 */
export function documentedCallerStatus(spec: TestSpec, run: ScriptRun, endpointDoc: unknown): { spec: TestSpec; reason: string } | undefined {
    const d = documentedAnswer(spec, run, endpointDoc);
    if (!d || d.answer.status !== 404 || d.doc.path.includes("{")) return undefined;
    const { at, listed } = d;
    const step: Step = { action: "assertResponse", check: "status", expected: 404, description: `Answers 404 for this account, as documented (${listed.description || "no description"})` };
    const label = spec.title.split(": ")[0];
    return {
        spec: { ...spec, title: `${label}: answers 404 for this account, as documented`, steps: [...spec.steps.slice(0, at), step], expectedResults: [`HTTP 404: ${listed.description}`] },
        reason: `the API answered 404 to this account, which the document lists for this call ("${listed.description}"): the test now expects it`,
    };
}

/**
 * A happy-path call answered with a 403 its document lists: a finding to review, never the test's new expected result (owner 2026-12-18).
 * The account may lack a permission, the access rule may be too strict, or the session may have ended; a person tells which.
 */
export function documentedRefusal(spec: TestSpec, run: ScriptRun, endpointDoc: unknown): string | undefined {
    const d = documentedAnswer(spec, run, endpointDoc);
    if (!d || d.answer.status !== 403) return undefined;
    return `${DOCUMENTED_REFUSAL}: ${d.answer.method} ${d.answer.path} answered HTTP 403${d.listed.description ? ` ("${d.listed.description.slice(0, 200)}")` : ""}, a refusal its document lists for this call. Review whether the account should be allowed, the access rule is too strict, or the session had ended.`;
}

/** The start of documentedRefusal's finding; severity.ts rates it medium, since a person decides whether the refusal is right. */
export const DOCUMENTED_REFUSAL = "The API refused a call this account was expected to make";

/** The start of the finding a documented refusal answered with another refusal gives (validator.ts apiFinding); severity.ts rates it low. */
export const DOCUMENT_DISAGREES = "The API document and the application disagree";
