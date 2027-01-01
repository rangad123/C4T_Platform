/**
 * OpenAPI 3.x / Swagger 2.x ingestion.
 *
 * TypeScript port of ai-testing-agent's `spec_ingestion.py` (MIT, Copyright (c) 2026 dannicolau7,
 * https://github.com/dannicolau7/ai-testing-agent). Same behaviour: local `$ref` resolution,
 * path-level + operation-level parameter merging, OpenAPI 3 `requestBody` and Swagger 2 body
 * parameters, per-status response schemas, security scheme resolution, base URL from
 * `servers` / `host+basePath`. Differences: operates on already-fetched JSON/YAML text, returns
 * the platform's `ApiEndpointModel`, and adds probing of well-known spec URLs.
 */
import { parse as parseYaml } from "yaml";
import type { APIRequestContext } from "playwright";
import type { ApiEndpointModel, OpenApiOperation, OpenApiParameter } from "../understanding/app-model.js";
import { SIGN_UP } from "./test-specs.js";
import { statusNumber } from "./documented-status.js";

type Json = Record<string, any>;

const HTTP_METHODS = ["get", "post", "put", "patch", "delete", "head", "options"];

export interface ParsedOpenApi {
    version: string;
    title: string;
    baseUrl: string;
    operations: ApiEndpointModel[];
}

export function parseSpecText(text: string): Json {
    const trimmed = text.trim();
    const doc = trimmed.startsWith("{") ? JSON.parse(trimmed) : parseYaml(trimmed);
    if (!doc || typeof doc !== "object") throw new Error("Spec did not parse to an object");
    return doc as Json;
}

function resolveRef(spec: Json, ref: string): Json {
    if (!ref.startsWith("#/")) return {};
    let node: any = spec;
    for (const raw of ref.slice(2).split("/")) {
        const part = raw.replace(/~1/g, "/").replace(/~0/g, "~");
        node = node && typeof node === "object" ? node[part] : undefined;
        if (node === undefined) return {};
    }
    return node && typeof node === "object" ? node : {};
}

export function resolveObj(spec: Json, obj: any): Json {
    if (obj && typeof obj === "object" && "$ref" in obj) return resolveRef(spec, obj.$ref);
    return obj && typeof obj === "object" ? obj : {};
}

/** Fully dereference a schema to a bounded depth (guards circular refs), keeping `required`. */
export function deref(spec: Json, schema: any, depth = 0): Json {
    if (!schema || typeof schema !== "object") return {};
    // Cut to "anything": keeping only a type would drop nullable/enum/format and turn a $ref into "object", which the checker then flags.
    if (depth > 4) return {};
    const s = resolveObj(spec, schema);
    const out: Json = { ...s };
    delete out.$ref;
    // One shape for every reader: Swagger 2's "x-nullable" and OpenAPI 3.1's ["integer", "null"] become a type plus nullable, so a made-up
    // value is an integer (not text) and a null the document allows is no contract difference.
    const types = Array.isArray(s.type) ? (s.type as unknown[]).filter((t) => t !== "null") : undefined;
    if (types?.length === 1) out.type = types[0];
    if (s["x-nullable"] === true || (types && types.length < s.type.length)) out.nullable = true;
    // OpenAPI 3.1 schemas give examples as a list ("example" is deprecated there): the first is the example every reader takes.
    if (out.example === undefined && Array.isArray(s.examples) && s.examples.length) out.example = s.examples[0];
    // A schema that lists fields (or items) but names no type describes an object (or a list): the readers switch on the type, and a
    // made-up body would otherwise be a text. Marked as a guess ("x-aitp-guessed"): such a document allows null too (contracts/check.ts).
    if (out.type === undefined && (s.properties || s.items)) Object.assign(out, { type: s.properties ? "object" : "array", "x-aitp-guessed": true });
    if (s.allOf) {
        // Every part at once: their fields and required names joined, and their other keywords kept (an allOf around one reference
        // keeps its type, enum or format, rather than becoming an object; a part's "no extra fields" then means none beyond all parts').
        // shortcut: a part that is a oneOf / anyOf makes the whole node judged by its forms alone; split them if such documents turn up.
        const { allOf, ...own } = s;
        const parts = [...allOf, own].map((p: Json) => deref(spec, p, depth + 1));
        const merged: Json = Object.assign({}, ...parts);
        // Every part holds, so one that names its type makes the type no guess.
        if (parts.some((p) => p.type !== undefined && !p["x-aitp-guessed"])) delete merged["x-aitp-guessed"];
        const properties = Object.assign({}, ...parts.map((p) => p.properties ?? {}));
        const required = [...new Set(parts.flatMap((p) => p.required ?? []))];
        if (Object.keys(properties).length || required.length) Object.assign(merged, { type: merged.type ?? "object", properties, required });
        return merged;
    }
    if (s.oneOf || s.anyOf) {
        const key = s.oneOf ? "oneOf" : "anyOf";
        const forms = (s[key] as Json[]).map((f) => deref(spec, f, depth + 1));
        // The first form stands for the node wherever one shape is read (request bodies, ids, diffs), marked "x-aitp-lossy"; the
        // contract check judges the response against every form.
        return { ...forms[0], ...(s.description ? { description: s.description } : {}), "x-aitp-lossy": true, [key]: forms };
    }
    if (s.properties) {
        out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, deref(spec, v, depth + 1)]));
    }
    if (s.items) out.items = deref(spec, s.items, depth + 1);
    return out;
}

function mergeParameters(spec: Json, pathParams: any[], opParams: any[]): Json[] {
    const op = opParams.map((p) => resolveObj(spec, p)).filter((p) => p.name);
    const keys = new Set(op.map((p) => `${p.name}:${p.in}`));
    const path = pathParams.map((p) => resolveObj(spec, p)).filter((p) => p.name && !keys.has(`${p.name}:${p.in}`));
    return [...path, ...op];
}

function parseParameters(spec: Json, params: Json[]): OpenApiParameter[] {
    return params
        .filter((p) => p.in !== "body" && p.in !== "formData")
        .map((raw) => {
            const schema = deref(spec, raw.schema ?? {});
            return {
                name: raw.name,
                location: raw.in ?? "query",
                required: Boolean(raw.required) || raw.in === "path",
                type: schema.type ?? raw.type ?? "string",
                ...((schema.format ?? raw.format) ? { format: schema.format ?? raw.format } : {}),
                enum: schema.enum ?? raw.enum,
                // A parameter's named examples ({ examples: { one: { value } } }) count as its example too.
                example: schema.example ?? raw.example ?? Object.values<Json>(raw.examples ?? {}).map((e) => resolveObj(spec, e).value).find((v) => v !== undefined) ?? schema.default ?? raw.default,
            };
        });
}

/**
 * The schema with a documented body example: an object's values go to its fields (a field's own example wins), so a field the example
 * leaves out is still made up and a sign-in field still takes the project's account (workflows.ts); any other example is the whole body's.
 */
function withExample(schema: Json, example: unknown): Json {
    if (!example || typeof example !== "object" || Array.isArray(example) || !schema.properties) return schema.example === undefined ? { ...schema, example } : schema;
    const given = example as Json;
    return { ...schema, properties: Object.fromEntries(Object.entries<Json>(schema.properties).map(([k, v]) => [k, k in given && v?.example === undefined ? { ...v, example: given[k] } : v])) };
}

function parseRequestBody(spec: Json, op: Json, params: Json[], path: string, listed: boolean): OpenApiOperation["requestBody"] {
    const rb = op.requestBody ? resolveObj(spec, op.requestBody) : undefined;
    if (rb?.content) {
        const entries = Object.entries<Json>(rb.content);
        const preferred = entries.find(([ct]) => ct.includes("json")) ?? entries[0];
        if (preferred && preferred[1]?.schema) {
            const media = preferred[1];
            const schema = deref(spec, media.schema);
            // The media type's documented example (or its first named one) holds the values the API expects: tests send them, not
            // made-up ones the app must refuse (bench-practice-3: {"code":"SAVE10"}, not "test-code-…"). Not for a resource the path also
            // reads (`listed`): its creates keep made-up unique values, or every create after the first repeats the example's key.
            const example = media.example ?? Object.values<Json>(media.examples ?? {}).map((e) => resolveObj(spec, e).value).find((v) => v !== undefined);
            return { required: Boolean(rb.required), contentType: preferred[0], schema: example === undefined || listed || SIGN_UP.test(path) ? schema : withExample(schema, example) };
        }
    }
    const bodyParam = params.find((p) => p.in === "body");
    if (bodyParam) {
        return { required: Boolean(bodyParam.required), contentType: "application/json", schema: deref(spec, bodyParam.schema ?? {}) };
    }
    // Swagger 2 form fields (formData parameters): a form body, file fields make it multipart.
    const fields = params.filter((p) => p.in === "formData");
    if (!fields.length) return undefined;
    // A form field's own keywords (type, enum, format, default, maxLength) are its schema.
    const properties = Object.fromEntries(fields.map((p) => [p.name, Object.fromEntries(Object.entries(p).filter(([k]) => !["name", "in", "required"].includes(k)))]));
    const required = fields.filter((p) => p.required).map((p) => p.name as string);
    const consumes = [op.consumes ?? spec.consumes].flat();
    const multipart = fields.some((p) => p.type === "file") || (consumes.includes("multipart/form-data") && !consumes.includes("application/x-www-form-urlencoded"));
    return { required: required.length > 0, contentType: multipart ? "multipart/form-data" : "application/x-www-form-urlencoded", schema: { type: "object", properties, required } };
}

function parseResponses(spec: Json, op: Json): OpenApiOperation["responses"] {
    // Swagger 2 names an answer's media type in "produces" (the operation's, else the document's), not per response.
    const produces = [op.produces ?? spec.produces].flat().find((t): t is string => typeof t === "string");
    return Object.entries<any>(op.responses ?? {}).map(([status, raw]) => {
        const r = resolveObj(spec, raw);
        // The JSON media type first, as for request bodies: ASP.NET's Swashbuckle lists text/plain first and Petstore application/xml.
        const entries = Object.entries<Json>(r.content ?? {});
        const media = [...entries.filter(([ct]) => /json/i.test(ct)), ...entries];
        let schema: Json | undefined;
        const withSchema = media.find(([, m]) => m?.schema);
        if (withSchema) schema = deref(spec, withSchema[1].schema);
        if (!schema && r.schema) schema = deref(spec, r.schema);
        const contentType = media[0]?.[0] ?? (r.schema && produces ? produces : undefined);
        return { status: String(status), description: r.description ?? "", schema, ...(contentType ? { contentType } : {}) };
    });
}

function securityNames(op: Json, global: any[]): string[] {
    const reqs = op.security ?? global ?? [];
    return reqs.flatMap((r: any) => (r && typeof r === "object" ? Object.keys(r) : []));
}

function baseUrlOf(spec: Json, specUrl: string): string {
    const first = Array.isArray(spec.servers) ? spec.servers[0] : undefined;
    // A server address may hold variables ({env}, {version}): each is replaced by its default, or the address is not an address.
    const server = typeof first?.url === "string" ? first.url.replace(/\{([^}]+)\}/g, (m: string, name: string) => String(first.variables?.[name]?.default ?? m)) : undefined;
    if (server) {
        try {
            return new URL(server, specUrl).toString().replace(/\/$/, "");
        } catch {
            /* fall through */
        }
    }
    if (spec.host) {
        const scheme = spec.schemes?.[0] ?? "https";
        return `${scheme}://${spec.host}${spec.basePath ?? ""}`.replace(/\/$/, "");
    }
    // Swagger 2 with no host: the API is on the host that served the spec, under basePath.
    return `${new URL(specUrl).origin}${spec.swagger && typeof spec.basePath === "string" ? spec.basePath : ""}`.replace(/\/$/, "");
}

export function parseOpenApi(spec: Json, specUrl: string): ParsedOpenApi {
    const version = spec.openapi ? `openapi ${spec.openapi}` : spec.swagger ? `swagger ${spec.swagger}` : "unknown";
    const baseUrl = baseUrlOf(spec, specUrl);
    const origin = new URL(baseUrl).origin;
    const basePath = new URL(baseUrl).pathname.replace(/\/$/, "");
    const operations: ApiEndpointModel[] = [];

    for (const [path, item] of Object.entries<any>(spec.paths ?? {})) {
        if (!item || typeof item !== "object") continue;
        for (const method of HTTP_METHODS) {
            const raw = item[method];
            if (!raw || typeof raw !== "object") continue;
            const op = resolveObj(spec, raw);
            const merged = mergeParameters(spec, item.parameters ?? [], op.parameters ?? []);
            const requestBody = parseRequestBody(spec, op, merged, path, Boolean(item.get));
            const detail: OpenApiOperation = {
                operationId: op.operationId,
                tags: op.tags ?? [],
                parameters: parseParameters(spec, merged),
                requestBody,
                responses: parseResponses(spec, op),
                security: securityNames(op, spec.security),
            };
            operations.push({
                method: method.toUpperCase(),
                path: basePath + path,
                origin,
                statuses: detail.responses.map((r) => statusNumber(r.status)).filter((n) => Number.isFinite(n)),
                queryParams: detail.parameters.filter((p) => p.location === "query").map((p) => p.name),
                // An empty requirement ({}) means anonymous calls are allowed too (as contracts/diff.ts reads it).
                requiresAuth: detail.security.length > 0 && !(op.security ?? spec.security ?? []).some((r: any) => r && typeof r === "object" && Object.keys(r).length === 0),
                source: "openapi",
                summary: op.summary ?? op.description,
                spec: detail,
                usedIn: [],
            });
        }
    }
    return { version, title: spec.info?.title ?? "API", baseUrl, operations };
}

const CANDIDATE_PATHS = [
    "/openapi.json",
    "/openapi.yaml",
    "/swagger.json",
    "/swagger.yaml",
    "/v3/api-docs",
    "/v2/api-docs",
    "/api-docs",
    "/api/openapi.json",
    "/api/swagger.json",
    "/api/v1/openapi.json",
    "/docs/openapi.json",
    "/.well-known/openapi.json",
    // Framework defaults: ASP.NET Core (Swashbuckle), NestJS, Quarkus, Django REST framework, express-openapi.
    "/swagger/v1/swagger.json",
    "/api-json",
    "/api/docs-json",
    "/q/openapi",
    "/api/schema/",
    "/api-docs.json",
];

/**
 * Try an explicit spec URL first, then well-known locations. Returns the first valid spec found. `hint` (where the project's spec was
 * last found) is tried before the well-known locations, only on this origin; it saves the guessing, never the fetch. `base` is the
 * API's origin, or its base address (https://h/backend): then each location is tried under that path first, then at the origin.
 */
export async function probeOpenApi(
    request: APIRequestContext,
    base: string,
    explicitUrl?: string,
    hint?: string,
): Promise<{ url: string; parsed: ParsedOpenApi } | null> {
    const origin = new URL(base).origin;
    const under = new URL(base).pathname.replace(/\/+$/, "");
    const known = [...(under ? CANDIDATE_PATHS.map((p) => origin + under + p) : []), ...CANDIDATE_PATHS.map((p) => origin + p)];
    const onOrigin = hint && URL.canParse(hint) && new URL(hint).origin === origin ? hint : undefined;
    const candidates = explicitUrl ? [explicitUrl] : onOrigin ? [onOrigin, ...known.filter((u) => u !== onOrigin)] : known;
    for (const url of candidates) {
        try {
            const res = await request.get(url, { timeout: 6_000, failOnStatusCode: false });
            if (!res.ok()) continue;
            const doc = parseSpecText(await res.text());
            if (!doc.openapi && !doc.swagger) continue;
            if (!doc.paths || Object.keys(doc.paths).length === 0) continue;
            return { url, parsed: parseOpenApi(doc, url) };
        } catch {
            /* not a spec at this URL */
        }
    }
    return null;
}
