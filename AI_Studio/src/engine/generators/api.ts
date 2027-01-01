/**
 * Spec → API test (Playwright `APIRequestContext`).
 *
 * Test scenarios themselves come from the OpenAPI/network pipeline in ../api. This renderer
 * deliberately targets Playwright's request fixture instead of pytest (used by ai-testing-agent)
 * so web and API tests run on the single Node validator with one toolchain.
 *
 * Multi-request workflows: a request step's `extract` stores response values in the script's
 * `data` object, so later `{{name}}` placeholders (paths, query, headers, bodies and assertion
 * expectations) resolve to them at runtime.
 */
import { endsOwnSession, riskyGateLine, sessionEndLine } from "../validation/risky.js";
import { describeStep, placeholdersIn, repeatOf, type Step, type TestSpec } from "../spec/schema.js";
import type { RenderContext, RenderedScript, ScriptGenerator } from "./types.js";
import { captures, dbCheckCall, dbCheckSetup, knownBugLine, relationCall, testDetails } from "./playwright.js";
import { dataDeclaration, dataRowsFor, dataSetDeclaration, expr, fileHeader, lit, ROW_SETUP, rowTitle, scriptFilename } from "./render-utils.js";
import { CLEANUP_HELPER_SOURCE, canCreateRecords, cleanupScriptSource, deleteOperationsOfSpec, mergeOperations } from "../cleanup/helper.js";
import { CONTRACT_HELPER_SOURCE } from "../contracts/check.js";
import { RELATION_HELPER_SOURCE } from "../validation/relation.js";
import { PARALLEL_HELPER_SOURCE } from "../api/concurrency.js";
import { DRIFT_HELPER_SOURCE } from "../contracts/drift.js";
import { API_NOT_SIGNED_IN } from "../evidence/failure-facts.js";
import { ACCESS_API_HELPER_SOURCE, ACCESS_HELPER_SOURCE } from "../identity/access.js";
import { LATENCY_HELPER_SOURCE, LATENCY_TEST_TIMEOUT_MS } from "../performance/latency.js";
import { isLoadStep, LOAD_CALL_SOURCE, LOAD_HELPER_SOURCE, normalizeLoadBudgets } from "../performance/load.js";
import { HELD_HELPER_SOURCE, SECURITY_HELPER_SOURCE, isSecurityCheck } from "../security/checks.js";
import { assertCredentialsStayHome, CREDENTIAL_ORIGIN_HELPER_SOURCE } from "../spec/credential-origin.js";
import { RUN_ADDRESS_HELPER_SOURCE, RUN_ADDRESS_IMPORT } from "../spec/run-address.js";
import { CLEANUP_IMPORTS, TLS_IMPORT } from "./node-imports.js";

const HELPERS = `
${CREDENTIAL_ORIGIN_HELPER_SOURCE}
${RUN_ADDRESS_HELPER_SOURCE}
type Call = { status: number; headers: Record<string, string>; text: string; json: unknown; url: string; sent: Record<string, string>; setCookies: string[] };

/** Every response is recorded and attached to the report, so failures can be classified factually. */
const responses: Array<{ method: string; path: string; status: number }> = [];
/** Full responses, in order: the passive security checks judge every response a test received. */
const calls: Call[] = [];
test.afterEach(async ({}, testInfo) => {
    await testInfo.attach("responses", { body: JSON.stringify(responses), contentType: "application/json" });
});

async function call(
    request: APIRequestContext,
    method: string,
    path: string,
    opts: { query?: Record<string, string>; headers?: Record<string, string>; body?: unknown; auth: boolean; tpl?: string },
): Promise<Call> {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    const target = await allowedAddress(path, API_BASE_URL);
    // A passive security check accepts a bad certificate (IGNORE_HTTPS_ERRORS), so it never sends the stored token or header.
    if (opts.auth && !IGNORE_HTTPS_ERRORS) {
        // The stored token and header only ever go to the API's own site (a redirect or a changed address cannot send them elsewhere).
        assertOwnOrigin(target, API_BASE_URL);
        if (process.env.API_TOKEN) headers["Authorization"] = \`Bearer \${process.env.API_TOKEN}\`;
        if (process.env.API_AUTH_HEADER) {
            const i = process.env.API_AUTH_HEADER.indexOf(":");
            if (i > 0) headers[process.env.API_AUTH_HEADER.slice(0, i).trim()] = process.env.API_AUTH_HEADER.slice(i + 1).trim();
        }
    }
    // A form endpoint (its API document takes application/x-www-form-urlencoded only) gets the fields form-encoded, not as JSON.
    const type = Object.entries(headers).find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "";
    const form = /x-www-form-urlencoded/i.test(type) && opts.body !== null && typeof opts.body === "object" && !Array.isArray(opts.body)
        ? Object.fromEntries(Object.entries(opts.body as object).map(([k, v]) => [k, v !== null && typeof v === "object" ? JSON.stringify(v) : v]))
        : undefined;
    const res = await request.fetch(target, {
        method,
        headers,
        params: opts.query,
        ...(form ? { form } : { data: opts.body === undefined ? undefined : (opts.body as object) }),
        failOnStatusCode: false,
        maxRedirects: 0,
        ignoreHTTPSErrors: IGNORE_HTTPS_ERRORS,
    });
    const text = await res.text();
    let json: unknown;
    try { json = JSON.parse(text); } catch { json = undefined; }
    // Drift: only the SHAPE of a successful GET body (types, never values) is attached; other methods report their status alone.
    // tpl: the path as the test wrote it ("/products/{{productId}}"), so drift keys a slug or code id as the same operation each run.
    responses.push({ method, path, ...(opts.tpl ? { tpl: opts.tpl } : {}), status: res.status(), ...(DRIFT_OBSERVE ? { obs: method.toUpperCase() === "GET" && res.status() >= 200 && res.status() < 300 ? driftObserve(json) : null } : {}) });
    const out: Call = {
        status: res.status(),
        headers: res.headers(),
        text,
        json,
        url: target,
        sent: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
        setCookies: res.headersArray().filter((h) => h.name.toLowerCase() === "set-cookie").map((h) => h.value),
    };
    calls.push(out);
    return out;
}

function at(json: unknown, path: string): unknown {
    return path.split(".").filter(Boolean).reduce<unknown>((acc, key) => {
        if (acc === null || acc === undefined) return undefined;
        return (acc as Record<string, unknown>)[key];
    }, json);
}

function typeOf(v: unknown): string {
    return Array.isArray(v) ? "array" : v === null ? "null" : typeof v;
}

/**
 * What an answer holds, by field name only ("data.accessToken, data.user"), two levels deep: the values may be the token the capture was
 * looking for or a person's details, and this text goes into the run's error and to repair.
 */
function fieldsOf(json: unknown): string {
    if (json === undefined) return "the answer is not JSON";
    const names: string[] = [];
    const walk = (v: unknown, prefix: string, depth: number): void => {
        if (v === null || typeof v !== "object" || depth > 2) return;
        for (const [k, x] of Object.entries(Array.isArray(v) ? v.slice(0, 1) : v)) {
            if (names.length >= 20) return;
            names.push(prefix + k);
            walk(x, prefix + k + ".", depth + 1);
        }
    };
    walk(json, "", 1);
    return names.length ? "its fields: " + names.join(", ") : "the answer is " + (Array.isArray(json) ? "an empty list" : json !== null && typeof json === "object" ? "an empty object" : "a " + typeOf(json));
}

/** Workflow capture: keep a response value for later {{name}} placeholders; fail loudly if it is absent. */
function capture(res: Call, name: string, path: string): string {
    const v = at(res.json, path);
    if (v === undefined || v === null || v === "") {
        throw new Error(\`Could not capture "\${name}": no value at "\${path}" in the HTTP \${res.status} response (\${fieldsOf(res.json)})\`);
    }
    return typeof v === "object" ? JSON.stringify(v) : String(v);
}

/** Never send a request built from a value no earlier step captured (e.g. /things/undefined). */
function need(...names: string[]): void {
    const missing = names.filter((n) => data[n] === undefined);
    if (missing.length) throw new Error(\`No value for \${missing.map((n) => "{{" + n + "}}").join(", ")}: no earlier step captured it (extract) and testData does not define it\`);
}`;

/** C1 sign-in for API calls; only in scripts that send a request with the project's credentials (see withSignInHook). */
const API_SIGN_IN_SOURCE = `/**
 * Signing in for API calls when the run has no API token or header (C1): the script signs in for itself, once per test, in a browser of
 * its own (the access checks' sign-in helper), and its API calls use that browser's cookies. The username and password come from the
 * environment only (TEST_USERNAME / TEST_PASSWORD, or TEST_<ACCOUNT>_* for a named account), never from the script. With a token or
 * header, or with no sign-in, nothing happens and the calls are exactly as before.
 */
let apiBrowser: Browser | undefined;
let apiSession: { test: string; request?: APIRequestContext } | undefined;
test.afterAll(async () => { await apiBrowser?.close().catch(() => undefined); });
/** Why the calls go unsigned, kept with the run: the first line only (the lines after it can quote what was typed). */
async function apiUnsigned(why: string): Promise<undefined> {
    const note = ${JSON.stringify(API_NOT_SIGNED_IN)} + why.split("\\n")[0].replace("“project-sign-in-from-settings”", "the project's account").slice(0, 300);
    console.log("AITP: " + note);
    await test.info().attach("notes", { body: JSON.stringify([note]), contentType: "application/json" });
    return undefined;
}
async function apiSignedIn(): Promise<APIRequestContext | undefined> {
    if (process.env.API_TOKEN || process.env.API_AUTH_HEADER) return undefined;
    const testId = test.info().testId;
    if (apiSession?.test === testId) return apiSession.request;
    // The shared helper reads TEST_<NAME>_*: the project's own account gets a name longer than any test account's (24 characters at most).
    const as = API_SIGN_IN_AS || "project-sign-in-from-settings";
    if (!API_SIGN_IN_AS) {
        if (!process.env.TEST_USERNAME || !process.env.TEST_PASSWORD) return (apiSession = { test: testId }).request;
        process.env.TEST_PROJECT_SIGN_IN_FROM_SETTINGS_USERNAME = process.env.TEST_USERNAME;
        process.env.TEST_PROJECT_SIGN_IN_FROM_SETTINGS_PASSWORD = process.env.TEST_PASSWORD;
        process.env.TEST_PROJECT_SIGN_IN_FROM_SETTINGS_TOTP_SECRET = process.env.TEST_TOTP_SECRET ?? "";
    }
    apiSession = { test: testId };
    const use = test.info().project.use as { headless?: boolean; channel?: string; launchOptions?: Record<string, unknown>; proxy?: { server: string } };
    let context: BrowserContext;
    try {
        apiBrowser ??= await chromium.launch({ headless: use.headless !== false, ...(use.channel ? { channel: use.channel } : {}), ...(use.launchOptions ?? {}) });
        // The sign-in never accepts a bad certificate, a passive check's included (T4): a password goes only over a trusted connection.
        context = await apiBrowser.newContext({ ignoreHTTPSErrors: false, serviceWorkers: "block", ...(use.proxy ? { proxy: use.proxy } : {}), ...accessSaved(as) });
    } catch (e) {
        // No browser to sign in with (a runner that has not fetched one): a named account says so; the project's own account goes unsigned, as before C1.
        if (API_SIGN_IN_AS) throw e;
        return apiUnsigned("no browser could be started (" + String((e as Error)?.message ?? e).split("\\n")[0] + ")");
    }
    const page = await context.newPage();
    try {
        await accessSignIn(page, process.env.BASE_URL ?? API_BASE_URL, as);
    } catch (e) {
        // A named account was asked for: say why it could not be used. The project's own account: the calls go unsigned, as before C1.
        await context.close().catch(() => undefined);
        if (API_SIGN_IN_AS) throw e;
        return apiUnsigned(String((e as Error)?.message ?? e));
    } finally {
        await page.close().catch(() => undefined);
    }
    apiSession.request = context.request;
    return apiSession.request;
}
// shortcut: no one-time codes here (a script may not import node:crypto, which the code helper needs); give the helper an allowed home when a project needs it.
function totpCode() {
    throw new Error("Signing in for the API calls asks for a one-time code, which API tests cannot enter yet. Save an API token for the project instead.");
}
`;

/**
 * The `call()` of a script that sends credentials: signed in when the run has no token (API_SIGN_IN_SOURCE). Others are unchanged.
 * `held`: a script with a cookie check also keeps, on each signed-in call, the cookies its session holds (secHeld, security/checks.ts).
 */
function withSignInHook(helpers: string, held: boolean): string {
    const anchor = "    const res = await request.fetch(target, {";
    const pushed = "    calls.push(out);";
    const type = "setCookies: string[] };";
    if (!helpers.includes(anchor) || !helpers.includes(pushed) || !helpers.includes(type)) throw new Error("The API script helpers changed: update the sign-in hook in generators/api.ts");
    const signed = helpers.replace(anchor, () => "    // No API token or header for this run, but a sign-in: the call is made signed in (C1). Calls without credentials keep the plain context.\n    const via = opts.auth ? ((await apiSignedIn()) ?? request) : request;\n    const res = await via.fetch(target, {");
    if (!held) return signed;
    return signed
        .replace(type, () => "setCookies: string[]; held?: string[] };")
        .replace(pushed, () => "    // Sign-in set the session's cookies, not this answer: the cookie check judges what the session holds too.\n    if (via !== request) out.held = secHeld((await via.storageState()).cookies, target);\n" + pushed);
}

/** The script's `call()` with the hooks it needs; a script that needs none is byte-for-byte the plain helpers. */
function withHooks(helpers: string, o: { cleanup: boolean; signs: boolean; held: boolean }): string {
    const signed = o.signs ? withSignInHook(helpers, o.held) : helpers;
    return o.cleanup ? withCleanupHook(signed) : signed;
}

/** A named test account to sign in as (testData.signInAs, an account name as the project's accounts have), or "" for the project's own. */
function signInAs(spec: TestSpec): string {
    const name = spec.testData.signInAs ?? "";
    if (name && !/^[a-z][a-z0-9_-]{0,23}$/.test(name)) throw new Error(`"${name}" is not a test account name (lower-case letters, digits, - or _)`);
    return name;
}

/**
 * A script that can POST also notes the records it creates (see ../cleanup/helper.ts): `call()` reports every response to
 * `cleanupObserve`. Scripts that cannot create records are byte-for-byte what they were before this feature.
 */
function withCleanupHook(helpers: string): string {
    const anchor = "    calls.push(out);\n    return out;";
    if (!helpers.includes(anchor)) throw new Error("The API script helpers changed: update the cleanup hook in generators/api.ts");
    return helpers.replace(anchor, () => "    calls.push(out);\n    cleanupObserve(method, path, out);\n    return out;");
}

/** T4's rule: only passive security checks accept a bad certificate (IGNORE_HTTPS_ERRORS in a script); every other script, and its sign-in, does not. */
export const ignoresHttpsErrors = (spec: Pick<TestSpec, "source">): boolean => spec.source.origin === "security-check";

/** Interpolate {{vars}} inside an arbitrary JSON body into a JS expression. */
export function jsonExpr(value: unknown): string {
    if (typeof value === "string") return expr(value);
    if (Array.isArray(value)) return `[${value.map(jsonExpr).join(", ")}]`;
    if (value && typeof value === "object") {
        return `{ ${Object.entries(value as Record<string, unknown>)
            .map(([k, v]) => `${lit(k)}: ${jsonExpr(v)}`)
            .join(", ")} }`;
    }
    return JSON.stringify(value) ?? "undefined";
}

export function recordExpr(rec: Record<string, string> | undefined): string {
    if (!rec) return "undefined";
    return `{ ${Object.entries(rec)
        .map(([k, v]) => `${lit(k)}: ${expr(v)}`)
        .join(", ")} }`;
}

/** Every string inside a request (path, query, headers, body), for placeholder scanning. */
function requestStrings(step: Extract<Step, { action: "request" }>): string[] {
    const out = [step.path, ...Object.values(step.query ?? {}), ...Object.values(step.headers ?? {})];
    const walk = (v: unknown): void => {
        if (typeof v === "string") out.push(v);
        else if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === "object") Object.values(v).forEach(walk);
    };
    walk(step.body);
    return out;
}

const hasPlaceholder = (v: unknown): v is string => typeof v === "string" && placeholdersIn(v).length > 0;

/** Placeholders that only exist once a step has captured them (not builtins, not declared testData). */
const isRuntimeVar = (name: string, declared: Set<string>) => name !== "unique" && !repeatOf(name) && !name.startsWith("credentials.") && !name.startsWith("env.") && !declared.has(name);

/** The `call(...)` expression of a request step (also used to repeat it for latency measurements). */
function callExpr(step: Extract<Step, { action: "request" }>): string {
    const tpl = step.path.includes("{{") ? `, tpl: ${lit(step.path)}` : "";
    return `call(request, ${lit(step.method)}, ${expr(step.path)}, { query: ${recordExpr(step.query)}, headers: ${recordExpr(step.headers)}, body: ${step.body === undefined ? "undefined" : jsonExpr(step.body)}, auth: ${step.auth === "default"}${tpl} })`;
}

/**
 * `declared` = the spec's testData keys (always present in `data`); `prev` = the nearest earlier request step. A value nothing captured
 * stops the step (need) instead of becoming "": a request to /things/undefined, or a check that "contains" the empty string.
 */
function renderStep(step: Step, declared: Set<string>, prev?: Extract<Step, { action: "request" }>): string {
    const strings = step.action === "request" ? requestStrings(step) : step.action === "assertResponse" && typeof step.expected === "string" ? [step.expected] : [];
    const uses = [...new Set(strings.flatMap(placeholdersIn))].filter((n) => isRuntimeVar(n, declared));
    return `${uses.length ? `need(${uses.map(lit).join(", ")});\n        ` : ""}${stepLine(step, prev)}`;
}

/** A leaked sign-in secret checked again: gone, empty and masked are all fixed (security/functional.ts sensitiveFieldSpecs, which names its source). */
const isSecretGone = (s: Step) => s.action === "assertResponse" && s.check === "jsonType" && s.expected === "undefined" && Boolean(s.path && s.source);

function stepLine(step: Step, prev?: Extract<Step, { action: "request" }>): string {
    switch (step.action) {
        case "request": {
            if (step.parallel !== undefined) {
                if (step.extract) throw new Error("A request sent several times at once cannot remember values (its answer is a summary)");
                return `last = await parallelCall(${Number(step.parallel)}, () => ${callExpr(step)});`;
            }
            return `last = await ${callExpr(step)};${captures(step.extract)}`;
        }
        case "assertResponse": {
            const exp = step.expected;
            // Expectations may reference captured values ({{productId}}); expr() resolves them at runtime.
            const text = (v: typeof exp) => expr(String(v ?? ""));
            switch (step.check) {
                case "status":
                    return `expect(last.status).toBe(${Number(exp)});`;
                case "statusClass":
                    return `expect(Math.floor(last.status / 100)).toBe(${Number(String(exp).charAt(0))});`;
                case "jsonPath":
                    if (exp === undefined) return `expect(at(last.json, ${lit(step.path ?? "")})).toBeDefined();`;
                    // Captured values are strings while the JSON value may be a number: compare as text.
                    if (hasPlaceholder(exp)) return `expect(String(at(last.json, ${lit(step.path ?? "")}))).toBe(${expr(exp)});`;
                    return `expect(at(last.json, ${lit(step.path ?? "")})).toEqual(${JSON.stringify(exp)});`;
                case "jsonType": {
                    if (isSecretGone(step)) return `expect(heldType(last.json, ${JSON.stringify(step.path!.split("."))})).toBe("undefined");`;
                    const target = step.path ? `at(last.json, ${lit(step.path)})` : "last.json";
                    return `expect(typeOf(${target})).toBe(${lit(String(exp))});`;
                }
                case "header":
                    return `expect(last.headers[${lit((step.path ?? "").toLowerCase())}] ?? "").toContain(${text(exp)});`;
                case "bodyContains":
                    return `expect(last.text).toContain(${text(exp)});`;
                case "statusBelow":
                    return `expect(last.status).toBeLessThan(${Number(exp)});`;
                case "bodyNotContains":
                    return `expect(last.text).not.toContain(${text(exp)});`;
                case "statusDenied":
                    return `accessStatusAssert(last, ${lit(typeof exp === "string" ? exp : "{}")});`;
                case "latency":
                    if (!prev) throw new Error("A latency check needs a request step before it");
                    // 22 requests one after another: in the default 60 s test limit an endpoint answering in 3 s ran out of time instead of being reported as slow.
                    return `test.setTimeout(Math.max(test.info().timeout, ${LATENCY_TEST_TIMEOUT_MS}));\n        await latencyAssert(() => ${callExpr(prev)}, ${lit(typeof exp === "string" ? exp : "")}, (name, body) => test.info().attach(name, { body, contentType: "application/json" }), last.status);`;
                case "load":
                    // Load checks only ever send GET, and the numbers are clamped here too (the helper clamps them again when it runs).
                    if (!prev || prev.method !== "GET") throw new Error("A load check needs a GET request step before it (load checks never send anything else)");
                    return `await loadAssert(() => loadCall(request, ${expr(prev.path)}, { query: ${recordExpr(prev.query)}, headers: ${recordExpr(prev.headers)}, auth: ${prev.auth === "default"} }), ${lit(normalizeLoadBudgets(exp))}, (name, body) => test.info().attach(name, { body, contentType: "application/json" }), last.status, { lockKey: new URL(API_BASE_URL).host });`;
                case "matchesSchema":
                    return `contractAssert(last.json, ${JSON.stringify(step.schema ?? {})}, last.status);`;
                case "relation":
                    return relationCall(step);
                case "dbCheck":
                    return dbCheckCall(step);
                case "securityHeaders":
                case "cookieFlags":
                case "corsPolicy":
                case "noExposedFiles":
                case "noInfoDisclosure":
                case "tlsCertificate":
                case "openRedirect":
                    // Judged over every response of the test (`calls`), see ../security/checks.ts.
                    return `await secAssert(calls, ${lit(step.check)}, ${exp === undefined ? "undefined" : lit(String(exp))}, (name, body) => test.info().attach(name, { body, contentType: "application/json" }));`;
            }
            return "";
        }
        default:
            throw new Error(`Step "${step.action}" is not valid in an API test`);
    }
}

export const apiGenerator: ScriptGenerator = {
    framework: "playwright-api",
    kind: "api",
    executable: true,
    render(spec: TestSpec, ctx: RenderContext): RenderedScript {
        // A data-driven spec (testData.dataSet) is rendered once per row: the row's columns are values of `data` too.
        const dataRows = dataRowsFor(spec, ctx);
        // A load check is bounded per test: one load step, and never once per data row (that would multiply the requests).
        const hasLoad = spec.steps.some(isLoadStep);
        if (spec.steps.filter(isLoadStep).length > 1) throw new Error("A test can contain only one load check (each one sends up to 300 requests)");
        if (hasLoad && dataRows) throw new Error("A load check cannot be data-driven (it would be repeated for every row)");
        const declared = new Set([...Object.keys(spec.testData), ...(dataRows?.columns ?? [])]);
        // Stored sign-in details only go to the API's own site. Refused here too, so no path (import, recording, plain English, generation)
        // can render a script that sends them anywhere else.
        assertCredentialsStayHome(spec, ctx);
        const steps = spec.steps
            .map((step, i) => {
                const title = `${i + 1}. ${describeStep(step)}`;
                const prev = spec.steps.slice(0, i).reverse().find((s): s is Extract<Step, { action: "request" }> => s.action === "request");
                // A sign-out on the test's own session goes without the shared credentials, so it ends only that session (risky.ts).
                const sent = step.action === "request" && endsOwnSession(spec.steps, i) ? { ...step, auth: "none" as const } : step;
                return `    await test.step(${lit(title)}, async () => {\n        ${renderStep(sent, declared, prev)}\n    });`;
            })
            .join("\n");
        // Passive security checks look at the application's own origin (BASE_URL, not a separate API base), and
        // accept a bad certificate so one broken certificate does not hide every other finding: the TLS check reports it.
        const passive = ignoresHttpsErrors(spec);
        const security = spec.steps.some((s) => s.action === "assertResponse" && isSecurityCheck(s.check));
        // Data-changing tests remove what they create (the DELETE operations come from the API description and from the test itself).
        const cleanup = canCreateRecords(spec);
        // A script that sends the project's credentials signs in for itself when its run has no API token (C1, API_SIGN_IN_SOURCE).
        // Not a load check: its requests go through loadCall, which takes the token only.
        const signs = !hasLoad && spec.steps.some((s) => s.action === "request" && s.auth === "default");
        const helpers = withHooks(HELPERS, { cleanup, signs, held: spec.steps.some((s) => s.action === "assertResponse" && s.check === "cookieFlags") });
        // An API at the site's own address follows BASE_URL when API_BASE_URL is not set (as the platform's runs set it), so a download
        // pointed at another site with BASE_URL alone does not keep calling the API of the site it was made for.
        const apiIsSite = !ctx.apiBaseUrl || ctx.apiBaseUrl.replace(/\/+$/, "") === ctx.baseUrl.replace(/\/+$/, "");
        const cleanupSource = cleanup ? cleanupScriptSource({ testId: spec.testId, ops: mergeOperations(ctx.deleteOps, deleteOperationsOfSpec(spec)), signedIn: signs }) : "";
        const content = `${fileHeader(spec, "Playwright API")}
import { test, expect, ${signs ? "chromium, type Browser, type BrowserContext, " : ""}type APIRequestContext } from "@playwright/test";
${RUN_ADDRESS_IMPORT}${security ? TLS_IMPORT : ""}${cleanup ? CLEANUP_IMPORTS : ""}
const API_BASE_URL = ${passive ? `process.env.BASE_URL ?? ${lit(ctx.baseUrl)}` : `process.env.API_BASE_URL ?? ${apiIsSite ? "process.env.BASE_URL ?? " : ""}${lit(ctx.apiBaseUrl ?? ctx.baseUrl)}`};
const IGNORE_HTTPS_ERRORS = ${passive};
const DRIFT_OBSERVE = ${!passive};
${signs ? `/** The named test account the API calls sign in as when there is no token ("" = the project's own account). */\nconst API_SIGN_IN_AS = ${lit(signInAs(spec))};\n` : ""}${dataRows ? dataSetDeclaration(spec, dataRows) : dataDeclaration(spec, true)}
${helpers}
${signs || spec.steps.some((s) => s.action === "assertResponse" && s.check === "statusDenied") ? `// The sign-in and access helpers' pages are not this API test's evidence: no screenshot or recording of them is kept.\ntest.use({ screenshot: "off", video: "off" });\n` : ""}${DRIFT_HELPER_SOURCE}${security ? `\n${SECURITY_HELPER_SOURCE}` : ""}${spec.steps.some(isSecretGone) ? `\n${HELD_HELPER_SOURCE}` : ""}${spec.steps.some((s) => s.action === "assertResponse" && s.check === "matchesSchema") ? `\n${CONTRACT_HELPER_SOURCE}` : ""}${spec.steps.some((s) => s.action === "assertResponse" && s.check === "relation") ? `\n${RELATION_HELPER_SOURCE}` : ""}${dbCheckSetup(spec.steps).helper}${spec.steps.some((s) => s.action === "request" && s.parallel !== undefined) ? `\n${PARALLEL_HELPER_SOURCE}` : ""}${spec.steps.some((s) => s.action === "assertResponse" && s.check === "latency") ? `\n${LATENCY_HELPER_SOURCE}` : ""}${hasLoad ? `\n${LOAD_HELPER_SOURCE}${LOAD_CALL_SOURCE}` : ""}${spec.steps.some((s) => s.action === "assertResponse" && s.check === "statusDenied") ? `\n${ACCESS_API_HELPER_SOURCE}` : ""}${signs ? `\n${API_SIGN_IN_SOURCE}${ACCESS_HELPER_SOURCE}` : ""}${cleanup ? `\n${CLEANUP_HELPER_SOURCE}${cleanupSource}` : ""}

${dataRows ? "for (const [rowIndex, row] of ROWS.entries()) {\n" : ""}test(${dataRows ? rowTitle(spec) : lit(`${spec.testId}: ${spec.title}`)}, ${testDetails(spec)}, async ({ request }) => {
${knownBugLine(spec, ctx)}${riskyGateLine(spec)}${sessionEndLine(spec)}${dataRows ? `    ${ROW_SETUP}\n    // Each row is judged on its own responses.\n    responses.length = 0;\n    calls.length = 0;\n` : ""}    ${hasLoad ? "// A load check runs for about 10 seconds (twice at most), may wait its turn behind another load check, and waits for slow answers: far more than the default time limit.\n    test.setTimeout(180_000);\n    " : ""}let last!: Call;
${dbCheckSetup(spec.steps).start}${steps}
});
${dataRows ? "}\n" : ""}`;
        return { framework: "playwright-api", filename: scriptFilename(spec), content, language: "typescript" };
    },
};
