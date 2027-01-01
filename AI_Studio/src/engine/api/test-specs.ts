/**
 * API endpoints → canonical API test specifications.
 *
 * The scenario matrix (happy path, missing required fields, wrong types, unauthenticated access,
 * unknown / malformed path ids, boundary strings, SQL-injection and XSS payloads) is ported from
 * ai-testing-agent (MIT, Copyright (c) 2026 dannicolau7 — `request_body_handler.py`
 * `generate_edge_case_tests` and the per-endpoint templates), re-expressed as framework-independent
 * specs instead of pytest source so they flow through the same render/validate pipeline as web tests.
 *
 * Generation is deterministic from the OpenAPI document / observed traffic; the LLM is only used
 * afterwards, to analyse and repair failing expectations.
 *
 * SAFETY: requests are executed against the live application during validation, so methods that
 * change state (POST/PUT/PATCH/DELETE) are only generated when `allowMutating` is enabled.
 */
import { CONTRACT_MAX_SCHEMA_BYTES } from "../contracts/check.js";
import type { Step, TestSpec } from "../spec/schema.js";
import type { ApiEndpointModel, OpenApiParameter } from "../understanding/app-model.js";
import { endsSession } from "../validation/risky.js";
import { answersJson, happyStatus, streamingReason } from "./documented-status.js";
import { refusesRepeat } from "./stated-source.js";
import { RUN_VALUE } from "../web/leftovers.js";
import { REDACTED } from "../discovery/network.js";
import { listIdsPath, PASSWORD_FIELD, resourceName, resp, stripIdSuffix, USERNAME_FIELD } from "./workflows.js";

export type DraftSpec = Omit<TestSpec, "testId">;

export interface ApiGenOptions {
    allowMutating: boolean;
    /** Check real responses against the documented schema (default true). */
    contractChecks?: boolean;
    maxPerEndpoint: number;
    /** The project's requirements document: a line saying emails ignore letter case makes the case-folded duplicate a stated expectation. */
    requirementsText?: string;
    /** The exploration signed in. Only then is a cookie a sign-in to take away: analytics and language cookies go with every call. */
    signedIn?: boolean;
}

export interface ApiGenResult {
    specs: DraftSpec[];
    skippedMutating: number;
    /** Calls given no request test, and why (a WebSocket upgrade, an event stream). */
    skipped: Array<{ endpoint: string; reason: string }>;
    /** Cases the per-endpoint limit left out, by title, so the outcome can say what was not generated. */
    capped: Array<{ endpoint: string; titles: string[] }>;
}

type CaseKind = "happy" | "auth" | "injection" | "paging" | "notFound" | "missing" | "wrongType" | "boundary" | "nonNumeric";
const CASE_ORDER: CaseKind[] = ["happy", "auth", "injection", "paging", "notFound", "missing", "wrongType", "boundary", "nonNumeric"];
/** One case of each kind first (in CASE_ORDER), then the second of each, so the per-endpoint limit cuts repeats before whole kinds. */
function byValue(cases: Array<{ kind: CaseKind; spec: DraftSpec }>): DraftSpec[] {
    const nth = new Map<CaseKind, number>();
    return cases
        .map(({ kind, spec }) => {
            const n = nth.get(kind) ?? 0;
            nth.set(kind, n + 1);
            return { spec, key: n * CASE_ORDER.length + CASE_ORDER.indexOf(kind) };
        })
        .sort((a, b) => a.key - b.key)
        .map((x) => x.spec);
}

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
const PAGE_SIZE = /^(limit|per_?page|page_?size|size)$/i;
const PAGE_AT = /^(page|page_?number|offset|skip)$/i;
/** Head of the finding for an undocumented call that answered without the credentials the browser sent it with (validator.ts apiFinding). */
export const OPEN_WITHOUT_CREDENTIALS = "Answered without credentials:";
const SQLI = "' OR '1'='1' --";
const XSS = "<script>alert(1)</script>";

type Schema = Record<string, any>;
/** A field that repeats a password: confirmPassword, password_confirmation, repeatPassword, password2, passwordAgain. */
const CONFIRMS = /confirm|repeat|retype|again|verif|2$/i;

/** The rendered length of a value: {{unique}} becomes 13 to 17 digits (the time, the worker, a data row's number). */
const rendered = (v: string, digits: number) => v.replaceAll("{{unique}}", "0".repeat(digits)).length;

/**
 * A made-up text kept within the field's documented length ("test-username-{{unique}}" is 31 characters, too long for a username of at most
 * 20): a body the app must refuse fails the happy path, and every negative case built on it then passes on that refusal, not on its own rule.
 */
export function fitLength(value: string, schema: Schema): string {
    const max = typeof schema.maxLength === "number" ? schema.maxLength : Infinity;
    const min = typeof schema.minLength === "number" ? schema.minLength : 0;
    let v = rendered(value, 17) > max ? "{{unique}}" : value;
    if (rendered(v, 13) < min) v += "a".repeat(min - rendered(v, 13));
    // shortcut: under 17 characters the value is the same every run, so a field that must be unique (a short username) is created once
    // and then refused as taken; upgrade with a short unique placeholder that every renderer resolves.
    return rendered(v, 17) <= max ? v : "a".repeat(Math.min(max, Math.max(min, 1)));
}

/** The lowest valid number: the documented minimum, or one above it when it is exclusive (OpenAPI 3.0's flag, 3.1's number). */
export function lowest(schema: Schema, fallback: number): number {
    if (typeof schema.exclusiveMinimum === "number") return schema.exclusiveMinimum + 1;
    if (typeof schema.minimum === "number") return schema.exclusiveMinimum === true ? schema.minimum + 1 : schema.minimum;
    return fallback;
}

export function sample(schema: Schema | undefined, name = "value", depth = 0): unknown {
    if (!schema || depth > 4) return "test";
    if (schema.example !== undefined) return schema.example;
    if (schema.default !== undefined) return schema.default;
    if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
    switch (schema.type) {
        case "integer":
            return lowest(schema, 1);
        case "number":
            return lowest(schema, 1.5);
        case "boolean":
            return true;
        case "array":
            return [sample(schema.items, name, depth + 1)];
        case "object": {
            const out: Record<string, unknown> = {};
            // Server-assigned fields (id, createdAt) are not sent: an app that refuses unknown fields would refuse the body.
            for (const [k, v] of Object.entries<Schema>(schema.properties ?? {})) if (!v?.readOnly) out[k] = sample(v, k, depth + 1);
            // A confirmation field repeats the password it confirms (the new one where there are two), else the body is refused.
            const passwords = Object.keys(out).filter((k) => /pass/i.test(k));
            const confirms = passwords.filter((k) => CONFIRMS.test(k) && typeof out[k] === "string");
            const pw = passwords.find((k) => !confirms.includes(k) && /new/i.test(k)) ?? passwords.find((k) => !confirms.includes(k));
            if (pw) for (const k of confirms) out[k] = out[pw];
            return out;
        }
        default: {
            if (schema.format === "email" || /email/i.test(name)) return "qa+{{unique}}@example.com";
            if (schema.format === "date-time") return "2030-01-01T00:00:00Z";
            if (schema.format === "date") return "2030-01-01";
            if (schema.format === "uuid") return "123e4567-e89b-12d3-a456-426614174000";
            if (schema.format === "uri" || /url/i.test(name)) return "https://example.com";
            return fitLength(`test-${name}-{{unique}}`, schema);
        }
    }
}

/** A 409 saying a value is taken ("A product with this SKU already exists", "Email already taken"), not that something was already done. */
const TAKEN = /\b(?:already (?:exists?|taken|registered|in use)|(?:is|are) taken|duplicates?|(?:must be|not) unique|in use)\b/i;
const words = (field: string) => field.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase();

/**
 * A documented value the API says must be unique gets {{unique}}, so a rerun (or another test of the same run) does not meet the record the
 * last one made: a body field the endpoint's 409 names as taken, whose documented value is plain text or an email. A value with a pattern,
 * length limit, choices or another format stays as documented (it could no longer be valid).
 */
export function uniqueByDocument(ep: Pick<ApiEndpointModel, "spec">, body: unknown): unknown {
    const conflict = ep.spec?.responses.find((r) => r.status === "409")?.description ?? "";
    const props: Record<string, Schema> = (ep.spec?.requestBody?.schema as Schema | undefined)?.properties ?? {};
    if (!TAKEN.test(conflict) || !body || typeof body !== "object" || Array.isArray(body)) return body;
    const named = (k: string) => new RegExp(`\\b(?:${[k, words(k), words(k).replace(/ /g, "")].map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`, "i").test(conflict);
    const plain = (k: string) => { const p = props[k] ?? {}; return p.pattern === undefined && p.maxLength === undefined && p.enum === undefined && (p.format === undefined || p.format === "email"); };
    return Object.fromEntries(
        Object.entries(body as Record<string, unknown>).map(([k, v]) =>
            typeof v === "string" && v && !v.includes("{{") && named(k) && plain(k) ? [k, /^[^@\s]+@[^@\s]+$/.test(v) ? v.replace("@", "+{{unique}}@") : `${v}-{{unique}}`] : [k, v],
        ),
    );
}

/**
 * A body seen in the browser, with the exploration's own {{unique}} values (a time in ms) as {{unique}} again: sent as they were, they would
 * meet the record the exploration made. A password the discovery kept out ("[redacted]") becomes a made-up strong one: "[redacted]" itself
 * is refused by any password rule.
 */
export function observedBody(body: unknown): unknown {
    if (typeof body === "string") return body.replace(RUN_VALUE, "{{unique}}");
    if (Array.isArray(body)) return body.map(observedBody);
    if (body && typeof body === "object") return Object.fromEntries(Object.entries(body).map(([k, v]) => [k, v === REDACTED && /pass/i.test(k) ? "Pa55word-{{unique}}" : observedBody(v)]));
    return body;
}

function wrongTypeFor(schema: Schema): unknown {
    switch (schema.type) {
        case "integer":
        case "number":
            return "not-a-number";
        case "boolean":
            return "not-a-boolean";
        case "array":
            return "not-an-array";
        case "object":
            return "not-an-object";
        default:
            return 12345;
    }
}

export function fillPath(path: string, ep: ApiEndpointModel, override?: (name: string) => string | undefined): string | null {
    let ok = true;
    const out = path.replace(/\{([^}]+)\}/g, (_m, name: string) => {
        const o = override?.(name);
        if (o !== undefined) return o;
        const p = ep.spec?.parameters.find((x) => x.name === name && x.location === "path");
        const v = p?.example ?? p?.enum?.[0];
        if (v === undefined) ok = false;
        return String(v ?? "");
    });
    return ok ? out : null;
}

/**
 * A text id no record has. A UUID one is shaped as a UUID: the framework refuses any other text as malformed (400 or 422) before the record
 * is looked up, so the lookup (and a 404 the document gives for it, or a crash on a missing record) is never reached.
 */
const unknownText = (format?: string) => (format === "uuid" ? "00000000-0000-4000-8000-000000000000" : "does-not-exist-000");

/** A valid made-up value for a text with a documented format: "test" is refused as a date. */
const FORMATTED: Record<string, string> = { date: "2030-01-01", "date-time": "2030-01-01T00:00:00Z", uuid: "123e4567-e89b-12d3-a456-426614174000", email: "qa@example.com", uri: "https://example.com" };

export function queryFor(ep: ApiEndpointModel): Record<string, string> | undefined {
    const q: Record<string, string> = {};
    for (const p of ep.spec?.parameters ?? []) {
        if (p.location !== "query" || !p.required) continue;
        q[p.name] = String(p.example ?? p.enum?.[0] ?? (p.type === "integer" || p.type === "number" ? 1 : p.type === "boolean" ? true : (FORMATTED[p.format ?? ""] ?? "test")));
    }
    return Object.keys(q).length ? q : undefined;
}

/** A template's `{param}` parts each match one path part: /api/products/{slug} matches /api/products/blue-widget and /api/products/{{slug}}. */
export const templateMatches = (template: string, path: string) =>
    new RegExp(`^${template.replace(/\/+$/, "").split(/\{[^}]+\}/).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]+")}$`).test(path.replace(/\/+$/, ""));

/** Headers the run sets itself (credentials, content type): never filled in from the document. */
const RUN_HEADERS = /^(authorization|cookie|content-type|accept)$|api[-_]?key|token/i;

/**
 * Every request carries the required header parameters its operation documents (an Idempotency-Key, X-Tenant-Id): without them the
 * happy path is refused, and a negative case passes on that refusal. An idempotency key is new for every request, so two creates in one
 * test are two records; another header takes its documented example or first allowed value. A header the step sets itself stays.
 * A body for an operation that takes only a form (OAuth2's POST /token) says so in its Content-Type, so the script sends it form-encoded.
 */
export function withRequiredHeaders(specs: DraftSpec[], endpoints: ApiEndpointModel[]): DraftSpec[] {
    let n = 0;
    const operationOf = (method: string, path: string) =>
        endpoints.find((e) => e.method === method && e.path === path) ?? endpoints.find((e) => e.method === method && e.path.includes("{") && templateMatches(e.path, path));
    const documented = (p: OpenApiParameter) => (/idempotency/i.test(p.name) ? undefined : (p.example ?? p.enum?.[0]));
    return specs.map((spec) => ({
        ...spec,
        steps: spec.steps.map((step) => {
            if (step.action !== "request") return step;
            const own = Object.keys(step.headers ?? {}).map((h) => h.toLowerCase());
            const op = operationOf(step.method, step.path)?.spec;
            const params = (op?.parameters ?? []).filter((p) => p.location === "header" && p.required && !RUN_HEADERS.test(p.name) && !own.includes(p.name.toLowerCase()));
            const form = /x-www-form-urlencoded/i.test(op?.requestBody?.contentType ?? "") && !own.includes("content-type") && step.body !== null && typeof step.body === "object" && !Array.isArray(step.body);
            if (!params.length && !form) return step;
            if (params.length) n++;
            return { ...step, headers: { ...step.headers, ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}), ...Object.fromEntries(params.map((p) => [p.name, String(documented(p) ?? `test-{{unique}}-${n}`)])) } };
        }),
    }));
}

const req = (ep: ApiEndpointModel, path: string, extra: Partial<Extract<Step, { action: "request" }>> = {}, description = ""): Step => ({
    action: "request",
    method: ep.method as Extract<Step, { action: "request" }>["method"],
    path,
    auth: "default",
    description,
    ...extra,
});

function category(ep: ApiEndpointModel): string {
    const tag = ep.spec?.tags[0];
    if (tag) return `API · ${tag}`;
    const seg = ep.path.split("/").filter((s) => s && !s.startsWith("{") && !/^(api|v\d+)$/i.test(s))[0];
    return `API · ${seg ? seg[0]!.toUpperCase() + seg.slice(1) : "General"}`;
}

// ── Documented cases (C2) ────────────────────────────────────────────────────

/** Most documented cases per endpoint. They have their own cap, so the generic cases above stay exactly as they were. */
const MAX_DOCUMENTED = 6;
/** A body field that names another record: productId, owner_id. */
const REFERENCE = /^[a-z][a-zA-Z0-9]*(?:Id|_id)$/;
/** A sign-up address: each test needs a new account there, so the document's one example account is never its body. */
export const SIGN_UP = /\/(?:register|sign-?up)(?:\/|$)/i;
const SIGN_IN_LIKE = /\/(?:auth|login|signin|sign-in|token|oauth|session|logout|signout|sign-out)(?:\/|$)/i;

/** The first of these statuses the endpoint documents. */
const documentedStatus = (ep: ApiEndpointModel, ...codes: string[]): string | undefined => codes.find((c) => ep.spec?.responses.some((r) => r.status === c));
/** The document gives 404 and no 401/403: the API answers callers without credentials as if the record did not exist (GitHub style). */
const hidesAs404 = (ep: ApiEndpointModel) => documentedStatus(ep, "404") !== undefined && documentedStatus(ep, "401", "403") === undefined;
const responseOf = (ep: ApiEndpointModel, status: string) => ep.spec?.responses.find((r) => r.status === status);

/** Where a list answer holds its first record's id ("0.id", or "<the one array property>.0.id"), from the documented 2xx schema. */
function firstIdPath(ep: ApiEndpointModel): string | undefined {
    const s = ep.spec?.responses.find((r) => /^2/.test(r.status))?.schema as Schema | undefined;
    const withId = (items: Schema | undefined) => items?.type === "object" && items.properties?.id !== undefined;
    if (s?.type === "array") return withId(s.items) ? "0.id" : undefined;
    const arrays = Object.entries<Schema>(s?.type === "object" ? (s.properties ?? {}) : {}).filter(([, v]) => v.type === "array" && withId(v.items));
    return arrays.length === 1 ? `${arrays[0]![0]}.0.id` : undefined;
}

/** A request step that takes a real record id from a documented list endpoint into {{name}}. */
function idFromList(list: ApiEndpointModel, idPath: string, name: string): Step {
    return req(list, list.path, { query: queryFor(list), extract: { [name]: idPath } }, `Take a real id from GET ${list.path}`);
}

/**
 * The reference fields of a body, each with a step that takes a real id for it (productId → the first record of GET /products) when a
 * list endpoint documents its ids. Without one the field keeps a made-up value, which the application would refuse as unknown.
 */
export function referenceIds(props: Record<string, Schema>, endpoints: ApiEndpointModel[]): Array<{ field: string; step?: Step }> {
    const out: Array<{ field: string; step?: Step }> = [];
    for (const [field, schema] of Object.entries(props)) {
        if (!REFERENCE.test(field) || (schema.type !== undefined && schema.type !== "string") || schema.enum || schema.example !== undefined) continue;
        const resource = stripIdSuffix(field);
        const list = endpoints.find((e) => e.method === "GET" && !e.path.includes("{") && resourceName(e.path) === resource && firstIdPath(e));
        out.push({ field, ...(list ? { step: idFromList(list, firstIdPath(list)!, field) } : {}) });
    }
    return out;
}

/** The path of a record endpoint (/orders/{id}) with a real id from its own collection's list (GET /orders), when that documents its ids. */
function pathFromList(ep: ApiEndpointModel, endpoints: ApiEndpointModel[]): { path: string; step: Step } | undefined {
    const m = /^(.*)\/\{([^}]+)\}$/.exec(ep.path);
    if (!m || m[1]!.includes("{")) return undefined;
    const list = endpoints.find((e) => e.method === "GET" && e.path === m[1] && firstIdPath(e));
    return list ? { path: `${m[1]}/{{${m[2]}}}`, step: idFromList(list, firstIdPath(list)!, m[2]!) } : undefined;
}

/** Values that break one documented constraint of a field, with what they break. */
export function violations(schema: Schema): Array<{ what: string; value: unknown }> {
    const out: Array<{ what: string; value: unknown }> = [];
    if (schema.type === "integer" || schema.type === "number") {
        // An exclusive bound (3.1's number, or 3.0's flag on maximum / minimum) is itself outside the range: the bound is the case.
        const exMax = typeof schema.exclusiveMaximum === "number" ? schema.exclusiveMaximum : schema.exclusiveMaximum === true ? schema.maximum : undefined;
        const exMin = typeof schema.exclusiveMinimum === "number" ? schema.exclusiveMinimum : schema.exclusiveMinimum === true ? schema.minimum : undefined;
        if (typeof exMax === "number") out.push({ what: `at its exclusive maximum (${exMax})`, value: exMax });
        else if (typeof schema.maximum === "number") out.push({ what: `above its maximum (${schema.maximum})`, value: schema.maximum + 1 });
        if (typeof exMin === "number") out.push({ what: `at its exclusive minimum (${exMin})`, value: exMin });
        else if (typeof schema.minimum === "number") out.push({ what: `below its minimum (${schema.minimum})`, value: schema.minimum - 1 });
    }
    if (schema.type === "string" && !schema.enum) {
        if (typeof schema.minLength === "number" && schema.minLength > 0) out.push({ what: schema.minLength === 1 ? "empty" : `shorter than ${schema.minLength} characters`, value: "a".repeat(schema.minLength - 1) });
        if (typeof schema.maxLength === "number" && schema.maxLength <= 10_000) out.push({ what: `longer than ${schema.maxLength} characters`, value: "a".repeat(schema.maxLength + 1) });
        if (schema.format === "email") out.push({ what: "not an email address", value: "not-an-email" });
    }
    return out;
}

/** Words saying letter case does not matter ("not case-sensitive", "whatever the letter case", "differs only in letter case"). */
const IGNORES_CASE = /\b(?:not|in)[- ]?case[- ]?(?:sensitive|insensitive)|\bcase[- ]insensitive|\b(?:any|whatever the|regardless of(?: the)?|ignor\w*(?: the)?) letter case|\bonly in letter case/i;
/** Emails ignore letter case only where the API document (this endpoint, its conflict answer) or a requirement line about emails says so. */
const emailCaseStated = (ep: ApiEndpointModel, conflict: string, requirements = "") =>
    IGNORES_CASE.test(`${ep.summary ?? ""}\n${responseOf(ep, conflict)?.description ?? ""}`) || requirements.split(/\n/).some((line) => /e-?mail/i.test(line) && IGNORES_CASE.test(line));

/**
 * Lead decision (paid L4 C2 type cases): a value of the wrong type that the API accepts is a defect only where that refusal is stated:
 * a documented 4xx of the operation that speaks of types or of that field being invalid ("Invalid quantity"), or a requirement line that
 * says wrong types are refused. A generic "Invalid input" or "Missing title" does not say a number for a text field is refused.
 */
export const TYPE_UNSTATED = "type-unstated";
export function typeRefusalStated(ep: ApiEndpointModel, field: string, requirements = ""): boolean {
    const names = new RegExp(`\\b${field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
    const refusals = (ep.spec?.responses ?? []).filter((r) => /^4/.test(r.status)).map((r) => r.description ?? "");
    if (refusals.some((d) => /\btypes?\b/i.test(d) || (names.test(d) && /\b(?:invalid|wrong|must be)\b/i.test(d)))) return true;
    return requirements.split(/\n/).some((l) => /\b(?:wrong|invalid)\s+(?:value\s+)?types?\b|\btypes?\b[^.]{0,80}\b(?:refused|rejected)\b/i.test(l));
}

/** A wrong-type case with no stated refusal (TYPE_UNSTATED) that the API accepted: an expectation issue, said as such; else undefined. */
export function unstatedTypeAccepted(spec: { kind: string; tags: readonly string[]; steps: readonly Step[] }, run: { steps: ReadonlyArray<{ index: number; status: string }>; responses: ReadonlyArray<{ method: string; path: string; status: number }> }): string | undefined {
    if (spec.kind !== "api" || !spec.tags.includes(TYPE_UNSTATED)) return undefined;
    const failed = run.steps.find((s) => s.status === "failed");
    const step = failed ? spec.steps[failed.index] : undefined;
    if (!failed || step?.action !== "assertResponse" || step.check !== "statusClass" || step.expected !== "4xx") return undefined;
    const last = run.responses.slice(0, spec.steps.slice(0, failed.index + 1).filter((s) => s.action === "request").length).at(-1);
    if (!last || last.status < 200 || last.status >= 300) return undefined;
    return `Expectation issue, not an application defect: ${last.method} ${last.path} accepted a value of the wrong type (HTTP ${last.status}), and neither its API document nor a requirement states that such a request is refused.`;
}

/** The same address in other letter case, placeholders kept as they are. */
const otherCase = (v: string) => v.split(/(\{\{[^}]+\}\})/).map((part, i) => (i % 2 ? part : part.toUpperCase())).join("");

/** The application's sign-up endpoint: a documented POST to /register or /signup with a body that has a password. */
export function signUpOf(endpoints: ApiEndpointModel[]): ApiEndpointModel | undefined {
    return endpoints.find((e) => {
        const props = (e.spec?.requestBody?.schema as Schema | undefined)?.properties ?? {};
        return e.method === "POST" && SIGN_UP.test(e.path) && Object.keys(props).some((k) => /pass/i.test(k)) && e.spec!.responses.some((r) => /^2/.test(r.status));
    });
}

/** Steps that create and sign in a fresh account through the application's sign-up, or none when it has no documented one. */
export function freshAccountSteps(endpoints: ApiEndpointModel[]): Step[] {
    const signUp = signUpOf(endpoints);
    return signUp
        ? [req(signUp, signUp.path, { body: sample(signUp.spec!.requestBody!.schema as Schema) }, "Create a fresh account for this check"), resp("statusClass", "2xx", undefined, "The fresh account is created")]
        : [];
}

/**
 * A test that signs out, revokes a credential or changes a password (risky.ts endsSession) sends that call on a fresh account of its own
 * (signed up first, then its session alone: auth "none"), never with the shared token or account, which it would end for every other test.
 * With no documented sign-up such a test is not made.
 */
function onOwnAccount(specs: DraftSpec[], fresh: Step[]): DraftSpec[] {
    return specs.flatMap((s) => {
        if (!s.steps.some((x) => x.action === "request" && x.auth !== "none" && endsSession(x.method, x.path))) return [s];
        if (!fresh.length) return [];
        const steps = s.steps.map((x) => (x.action === "request" && endsSession(x.method, x.path) ? { ...x, auth: "none" as const } : x));
        return [{ ...s, steps: steps[0] === fresh[0] ? steps : [...fresh, ...steps] }];
    });
}

export function generateApiSpecs(endpoints: ApiEndpointModel[], opts: ApiGenOptions): ApiGenResult {
    const specs: DraftSpec[] = [];
    let skippedMutating = 0;
    const skipped: ApiGenResult["skipped"] = [];
    const capped: ApiGenResult["capped"] = [];
    // Documented cases run on an account of their own where the application has a sign-up, so leftovers of other tests cannot hide a defect.
    const signUp = signUpOf(endpoints);
    const freshSteps = freshAccountSteps(endpoints);

    for (const ep of endpoints) {
        // A GraphQL query reads like a GET, though it is sent as a POST.
        if (!SAFE.has(ep.method) && ep.graphql?.kind !== "query" && !opts.allowMutating) {
            skippedMutating++;
            continue;
        }
        const label = `${ep.method} ${ep.path}${ep.graphql ? ` ${ep.graphql.operation}` : ""}`;
        // A multipart body (a file upload) would go as JSON, which the API refuses: every case would fail or pass on that refusal.
        const streaming = streamingReason(ep) ?? (/^multipart\//i.test(ep.spec?.requestBody?.contentType ?? "") ? "a multipart form (a file upload): API tests cannot send one yet, so it is not tested here" : undefined);
        if (streaming) {
            skipped.push({ endpoint: label, reason: streaming });
            continue;
        }
        const cat = category(ep);
        const origin = ep.source === "openapi" ? ("openapi" as const) : ("network" as const);
        const body = ep.spec?.requestBody;
        const bodySchema = body?.schema as Schema | undefined;
        // The fields a client sends: a readOnly one (a server-assigned id) is ignored by a correct app, so no case may expect it refused.
        const props: Record<string, Schema> = Object.fromEntries(Object.entries<Schema>(bodySchema?.properties ?? {}).filter(([, v]) => !v?.readOnly));
        const required: string[] = (bodySchema?.required ?? []).filter((k: string) => !bodySchema?.properties?.[k]?.readOnly);
        const validBody = bodySchema ? (uniqueByDocument(ep, sample(bodySchema)) as Record<string, unknown>) : observedBody(ep.sampleRequestBody);
        const hasBody = ep.method !== "GET" && ep.method !== "HEAD" && validBody !== undefined;
        const pathParams = [...ep.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!);
        // Owner 2026-12-11: a change or delete goes only to a record the test created (the CRUD chain); here a record path gets only
        // the cases with an id that does not exist, never the document's example id (often a real record, such as user 1).
        const recordWrite = ["PUT", "PATCH", "DELETE"].includes(ep.method) && pathParams.length > 0;
        const filledPath = recordWrite ? null : ep.source === "openapi" ? fillPath(ep.path, ep) : (ep.examplePath ?? ep.path);
        const queryObj = queryFor(ep);
        const make = (title: string, type: TestSpec["type"], priority: TestSpec["priority"], steps: Step[], expected: string[], tags: string[]): DraftSpec => ({
            title: `${label}: ${title}`,
            description: ep.summary ?? "",
            kind: "api",
            category: cat,
            type,
            priority,
            preconditions: ep.requiresAuth ? ["A valid API credential is configured (API_TOKEN)"] : [],
            steps,
            expectedResults: expected,
            testData: {},
            tags: ["api", ...tags],
            source: { origin },
        });
        const local: Array<{ kind: CaseKind; spec: DraftSpec }> = [];
        const add = (kind: CaseKind, spec: DraftSpec) => local.push({ kind, spec });

        // Real ids instead of made-up ones: reference fields of the body, and a record path's id, from documented list endpoints.
        const references = hasBody ? referenceIds(props, endpoints) : [];
        const refs = references.filter((r): r is { field: string; step: Step } => r.step !== undefined);
        const unresolved = references.filter((r) => !r.step).map((r) => r.field);
        const realBody = refs.length && typeof validBody === "object" && validBody ? { ...(validBody as object), ...Object.fromEntries(refs.map((r) => [r.field, `{{${r.field}}}`])) } : validBody;
        // A sign-in succeeds only with a real account: its happy path signs in as the project's account. The other cases keep made-up
        // names, so their refused sign-ins never count against (or lock) that account.
        const keys = typeof realBody === "object" && realBody && !Array.isArray(realBody) ? Object.keys(realBody) : [];
        const signIn = ep.method === "POST" && SIGN_IN_LIKE.test(ep.path) && !SIGN_UP.test(ep.path) && !endsSession(ep.method, ep.path) && keys.some((k) => USERNAME_FIELD.test(k)) && keys.some((k) => PASSWORD_FIELD.test(k));
        const happyBody = signIn ? Object.fromEntries(Object.entries(realBody as object).map(([k, v]) => [k, USERNAME_FIELD.test(k) ? "{{credentials.username}}" : PASSWORD_FIELD.test(k) ? "{{credentials.password}}" : v])) : realBody;
        // A record path only for reads: a write would change (or delete) a record this test did not create.
        const listed = filledPath || !SAFE.has(ep.method) ? undefined : pathFromList(ep, endpoints);
        const happyPath = filledPath ?? listed?.path;
        const target = pathParams[0];
        const targetSpec = ep.spec?.parameters.find((p) => p.name === target);
        const missing = target ? fillPath(ep.path, ep, (n) => (n === target ? (targetSpec?.type === "string" ? unknownText(targetSpec.format) : "999999999") : undefined)) : null;

        // 1 ── Happy path. Not with a value discovery kept out of an observed body (a refresh token, a one-time code): "[redacted]" is refused.
        if (happyPath && !(origin === "network" && JSON.stringify(validBody ?? null).includes(JSON.stringify(REDACTED)))) {
            const documented2xx = ep.spec?.responses.find((r) => /^2/.test(r.status));
            const okSchema = documented2xx?.schema as Schema | undefined;
            const h = happyStatus(ep);
            const steps: Step[] = [
                ...(listed ? [listed.step] : []),
                ...refs.map((r) => r.step),
                req(ep, happyPath, { query: queryObj, ...(hasBody ? { body: happyBody } : {}) }, `Send a valid ${ep.method} request`),
                // The document's answer: a success, or the one status a call that never succeeds lists (documented-status.ts).
                resp(h.check, h.expected, undefined, h.check === "status" ? `Answers ${h.expected}, as documented` : "Request succeeds"),
            ];
            if (okSchema?.type === "object" || okSchema?.type === "array") {
                // The documented schema is the contract: when it can be attached, the real response is validated against it
                // as a whole. That supersedes the generic "is an object" / "contains <key>" steps, which would otherwise stop the
                // test with a bare message before the contract check can explain every difference (and rate it).
                const contract = opts.contractChecks !== false && ep.source === "openapi" && JSON.stringify(okSchema).length <= CONTRACT_MAX_SCHEMA_BYTES;
                if (contract) {
                    steps.push({ action: "assertResponse", check: "matchesSchema", schema: okSchema, description: "Response matches the documented schema" });
                } else {
                    steps.push(resp("jsonType", okSchema.type, undefined, `Response body is a JSON ${okSchema.type}`));
                    for (const key of (okSchema.required ?? []).slice(0, 4)) {
                        steps.push(resp("jsonPath", undefined, key, `Response contains "${key}"`));
                    }
                }
            } else if (ep.source === "network" && ep.responseSchema && (ep.responseSchema as Schema).type) {
                steps.push(resp("jsonType", (ep.responseSchema as Schema).type, undefined, "Response keeps its observed JSON shape"));
            }
            add(
                "happy",
                h.check === "status"
                    ? make(`answers its documented ${h.expected}`, "functional", "high", steps, [`Answers HTTP ${h.expected}, the only answer the API document lists`], ["happy-path"])
                    : make("succeeds with a valid request", "functional", "high", steps, ["Returns a successful response matching the documented contract"], ["happy-path"]),
            );
        }

        // 2 to 5 send real reference ids: a made-up one is refused as unknown, so the test would pass whatever the API checks.
        const refSteps = refs.map((r) => r.step);

        // 2 ── Unauthenticated access
        // Never on a made-up record id or reference: an API without the check answers 404 there, which the "4xx" step would pass.
        // An undocumented call the browser sent signed in with a cookie gets it too (owner 2026-12-18); its 2xx is only a "check this" finding.
        // Not on an observed sign-in, sign-up or sign-out (never a GET such as /auth/me): called without a session by design, so answering one is no finding.
        const publicByUse = origin === "network" && ep.method !== "GET" && (SIGN_IN_LIKE.test(ep.path) || SIGN_UP.test(ep.path));
        if ((ep.requiresAuth || (origin === "network" && ep.sentCookie && opts.signedIn)) && !publicByUse && happyPath && !unresolved.length) {
            add(
                "auth",
                make(
                    "rejects requests without credentials",
                    "security",
                    "high",
                    [
                        // A record path from the list: the list is read with credentials, then the record without them.
                        ...(listed ? [listed.step] : []),
                        ...refSteps,
                        req(ep, happyPath, { auth: "none", query: queryObj, ...(hasBody ? { body: realBody } : {}) }, "Send the request without credentials"),
                        // Any refusal up to 403: apps answer 401 or 403 whichever the document lists, and a 404 is not a refusal for missing credentials,
                        // unless the document gives 404 and no 401/403 (an API that hides a private record from callers without credentials).
                        resp("statusClass", "4xx", undefined, "Request is rejected"),
                        ...(hidesAs404(ep) ? [] : [resp("statusBelow", 404, undefined, "Refused for the missing credentials (HTTP 400 to 403), not as not found")]),
                    ],
                    ["401/403 style rejection when no credentials are supplied"],
                    ["auth"],
                ),
            );
        }

        const validates = hasBody && filledPath && !unresolved.length && typeof realBody === "object" && realBody;

        // 3 ── Missing required body fields
        if (validates && required.length) {
            for (const field of required.slice(0, 2)) {
                const partial = { ...(realBody as Record<string, unknown>) };
                delete partial[field];
                add(
                    "missing",
                    make(
                        `rejects a body missing required field "${field}"`,
                        "negative",
                        "medium",
                        [...refSteps, req(ep, filledPath!, { query: queryObj, body: partial }, `Omit "${field}"`), resp("statusClass", "4xx", undefined, "Validation error")],
                        ["Validation error (4xx) when a required field is absent"],
                        ["validation"],
                    ),
                );
            }
        }

        // 3b ── Paging (owner 2026-12-18): a list that documents a page size answers at most one record for size 1, and its next page
        // does not repeat the first page's record. Two reads; a failed relation on an accepted answer is a finding (validator.ts).
        const at = ep.spec?.parameters.find((p) => p.location === "query" && PAGE_AT.test(p.name) && (p.type === "integer" || p.type === "number"));
        // A bare "size" is a page size only next to a page number (Spring's page and size): alone it is as likely a shoe or image size.
        const size = ep.spec?.parameters.find((p) => p.location === "query" && PAGE_SIZE.test(p.name) && (p.type === "integer" || p.type === "number") && (!/^size$/i.test(p.name) || /^page/i.test(at?.name ?? "")) && (!p.enum || p.enum.includes(1)));
        const idPath = ep.method === "GET" && filledPath && size ? firstIdPath(ep) : undefined;
        const ids = idPath && listIdsPath(idPath);
        if (ids) {
            const one = { ...queryObj, [size!.name]: "1" };
            add(
                "paging",
                make(
                    `keeps its "${size!.name}" page size${at ? " and pages" : ""}`,
                    "functional",
                    "medium",
                    [
                        req(ep, filledPath!, { query: one, ...(at ? { extract: { pagingFirst: idPath } } : {}) }, `Ask for ${size!.name}=1`),
                        resp("statusClass", "2xx", undefined, "Request succeeds"),
                        { action: "assertResponse", check: "relation", expression: `count(${ids}) <= 1`, description: "At most one record comes back" },
                        ...(at
                            ? [
                                  // A page number counts from 0 or 1, so 2 is a later page either way; an offset of 1 skips the first record.
                                  req(ep, filledPath!, { query: { ...one, [at.name]: /^page/i.test(at.name) ? "2" : "1" } }, `Ask for the next page (${at.name})`),
                                  resp("statusClass", "2xx", undefined, "Request succeeds"),
                                  { action: "assertResponse" as const, check: "relation" as const, expression: `contains(${ids}, $pagingFirst) == false`, description: "The next page does not repeat the first page's record" },
                              ]
                            : []),
                    ],
                    ["At most one record per page of size 1", ...(at ? ["The next page holds another record"] : [])],
                    ["paging"],
                ),
            );
        }

        // 4 ── Wrong types
        if (validates) {
            // A form carries text only: a number sent for a text field arrives as valid text.
            const form = /x-www-form-urlencoded/i.test(body?.contentType ?? "");
            const typed = Object.entries(props).filter(([, s]) => s.type && !(form && s.type === "string")).slice(0, 2);
            for (const [field, schema] of typed) {
                add(
                    "wrongType",
                    make(
                        `rejects an invalid type for "${field}"`,
                        "negative",
                        "medium",
                        [
                            ...refSteps,
                            req(ep, filledPath!, { query: queryObj, body: { ...(realBody as object), [field]: wrongTypeFor(schema) } }, `Send ${JSON.stringify(wrongTypeFor(schema))} for ${field}`),
                            resp("statusClass", "4xx", undefined, "Validation error"),
                        ],
                        ["Type validation error (4xx)"],
                        typeRefusalStated(ep, field, opts.requirementsText) ? ["validation"] : ["validation", TYPE_UNSTATED],
                    ),
                );
            }
        }

        // 5 ── Boundary + injection on the first free-text field (body) or string/query param. An observed write has no documented
        // body, but its observed fields are enough here: these cases only expect no server error.
        const fields: Record<string, Schema> = bodySchema ? props : ((ep.requestSchema as Schema | undefined)?.properties ?? {});
        const strField = Object.entries(fields).find(([k, s]) => s.type === "string" && !s.enum && !s.format && !REFERENCE.test(k));
        const strQuery = ep.spec?.parameters.find((p) => p.location === "query" && p.type === "string" && !p.enum);
        if (filledPath && (strField || strQuery) && hasBody === Boolean(strField) && !unresolved.length && (!strField || (typeof realBody === "object" && realBody))) {
            const pre = strField ? refSteps : [];
            const withValue = (value: string): Partial<Extract<Step, { action: "request" }>> =>
                strField
                    ? { query: queryObj, body: { ...(realBody as object), [strField[0]]: value } }
                    : { query: { ...(queryObj ?? {}), [strQuery!.name]: value } };
            const name = strField?.[0] ?? strQuery!.name;
            add(
                "boundary",
                make(
                    `handles boundary values for "${name}" without a server error`,
                    "boundary",
                    "low",
                    [
                        ...pre,
                        req(ep, filledPath, withValue(""), "Empty string"),
                        resp("statusBelow", 500, undefined, "No server error"),
                        req(ep, filledPath, withValue("A".repeat(5000)), "5,000 character string"),
                        resp("statusBelow", 500, undefined, "No server error"),
                    ],
                    ["Server rejects or accepts boundary input gracefully (never 5xx)"],
                    ["boundary"],
                ),
            );
            add(
                "injection",
                make(
                    `handles injection payloads in "${name}" safely`,
                    "security",
                    "medium",
                    [
                        ...pre,
                        req(ep, filledPath, withValue(SQLI), "SQL injection payload"),
                        resp("statusBelow", 500, undefined, "No server error"),
                        req(ep, filledPath, withValue(XSS), "XSS payload"),
                        resp("statusBelow", 500, undefined, "No server error"),
                        // A payload echoed inside a JSON answer is data, not markup: the reflection check is for answers that may be HTML.
                        ...(answersJson(ep) ? [] : [resp("bodyNotContains", XSS, undefined, "Payload is not reflected unescaped")]),
                    ],
                    [answersJson(ep) ? "No 5xx for injection payloads" : "No 5xx and no unescaped reflection of injection payloads"],
                    ["security", "injection"],
                ),
            );
        }

        // 6 ── Unknown / malformed path ids
        if (target) {
            if (missing) {
                add(
                    "notFound",
                    make(
                        `returns 4xx for an unknown "${target}"`,
                        "negative",
                        "medium",
                        [req(ep, missing, { query: queryObj }, `Use a non-existent ${target}`), resp("statusClass", "4xx", undefined, "Not found / rejected")],
                        ["404-style response for an id that does not exist"],
                        ["not-found"],
                    ),
                );
            }
            if (targetSpec && (targetSpec.type === "integer" || targetSpec.type === "number")) {
                const bad = fillPath(ep.path, ep, (n) => (n === target ? "abc" : undefined));
                if (bad) {
                    add(
                        "nonNumeric",
                        make(
                            `rejects a non-numeric "${target}"`,
                            "negative",
                            "low",
                            [req(ep, bad, { query: queryObj }, `Use "abc" for ${target}`), resp("statusClass", "4xx", undefined, "Rejected")],
                            ["Malformed ids are rejected with 4xx"],
                            ["validation"],
                        ),
                    );
                }
            }
        }

        const ranked = byValue(local);
        specs.push(...onOwnAccount(ranked.slice(0, opts.maxPerEndpoint), freshSteps));
        if (ranked.length > opts.maxPerEndpoint) capped.push({ endpoint: label, titles: ranked.slice(opts.maxPerEndpoint).map((s) => s.title.slice(label.length + 2)) });

        // 7 ── Documented cases (C2): each request breaks one documented rule and expects the status the API document gives for it.
        // Only on endpoints that change data (they all send a body), so none runs with data changes off.
        if (SAFE.has(ep.method) || !filledPath || !hasBody || typeof realBody !== "object" || !realBody) continue;
        const documentedCases: DraftSpec[] = [];
        const before: Step[] = [...(ep === signUp || SIGN_IN_LIKE.test(ep.path) ? [] : freshSteps), ...refs.map((r) => r.step)];
        const expectStatus = (status: string): Step[] => {
            const schema = responseOf(ep, status)?.schema as Schema | undefined;
            const contract = opts.contractChecks !== false && ep.source === "openapi" && (schema?.type === "object" || schema?.type === "array") && JSON.stringify(schema).length <= CONTRACT_MAX_SCHEMA_BYTES;
            return [resp("status", Number(status), undefined, `Answered with the documented HTTP ${status}`), ...(contract ? [{ action: "assertResponse" as const, check: "matchesSchema" as const, schema, description: "The answer matches the documented schema" }] : [])];
        };
        const documentedCase = (title: string, status: string, steps: Step[]) =>
            make(title, "negative", "medium", [...before, ...steps, ...expectStatus(status)], [`HTTP ${status}${responseOf(ep, status)?.description ? ` (${responseOf(ep, status)!.description})` : ""}, as the API document says`], ["validation", "documented"]);
        // A made-up reference would be refused as unknown before the rule is checked: those cases wait for a real id.
        const invalid = unresolved.length ? undefined : documentedStatus(ep, "400", "422");
        if (invalid) {
            for (const [field, schema] of Object.entries(props)) {
                for (const v of violations(schema)) {
                    documentedCases.push(documentedCase(`rejects "${field}" ${v.what}`, invalid, [req(ep, filledPath, { query: queryObj, body: { ...realBody, [field]: v.value } }, `Send ${JSON.stringify(v.value).slice(0, 40)} for ${field}`)]));
                }
            }
        }
        const notFound = documentedStatus(ep, "404", "422");
        if (notFound) {
            for (const { field } of references.filter((r) => unresolved.every((u) => u === r.field))) {
                documentedCases.push(documentedCase(`rejects an unknown "${field}"`, notFound, [req(ep, filledPath, { query: queryObj, body: { ...realBody, [field]: unknownText(props[field]?.format) } }, `Use a ${field} that does not exist`)]));
            }
        }
        // A write whose document says a repeat adds to what is there (the cart's "adds to the line") accepts the repeat: no duplicate case.
        const conflict = ep.method === "POST" && !unresolved.length && refusesRepeat(ep) ? "409" : undefined;
        if (conflict) {
            const first = [req(ep, filledPath, { query: queryObj, body: realBody }, "Send a valid request"), resp("statusClass", "2xx", undefined, "The first one is accepted")];
            documentedCases.push(documentedCase("rejects the same request twice (a duplicate)", conflict, [...first, req(ep, filledPath, { query: queryObj, body: realBody }, "Send the same request again")]));
            const email = Object.entries(props).find(([k, v]) => v.type === "string" && (v.format === "email" || /email/i.test(k)) && typeof (realBody as Record<string, unknown>)[k] === "string");
            if (email && emailCaseStated(ep, conflict, opts.requirementsText)) {
                const again = { ...realBody, [email[0]]: otherCase((realBody as Record<string, string>)[email[0]]!) };
                documentedCases.push(documentedCase(`rejects an "${email[0]}" already used, in other letter case`, conflict, [...first, req(ep, filledPath, { query: queryObj, body: again }, `Send it again with "${email[0]}" in capitals`)]));
            }
        }
        specs.push(...onOwnAccount(documentedCases.slice(0, MAX_DOCUMENTED), freshSteps));
    }
    return { specs: withRequiredHeaders(specs, endpoints), skippedMutating, skipped, capped };
}
