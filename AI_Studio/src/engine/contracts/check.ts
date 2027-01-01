/**
 * API contract checks: does a real response match what the API's own documentation says it returns? (no LLM)
 *
 * `CONTRACT_HELPER_SOURCE` is a small, dependency-free JSON-Schema-subset validator, plain JavaScript. The API
 * generator pastes it verbatim into every script that contains a `matchesSchema` check (so a downloaded script runs
 * on its own), and `loadContractRuntime()` compiles the same text for tests, so the script and the engine agree.
 *
 * Supported: type (incl. integer, and "null" / nullable), enum, required, properties, additionalProperties:false,
 * items, minimum / maximum (and exclusive bounds), minLength / maxLength, pattern, format (date-time, date, email, uuid).
 * oneOf / anyOf: the response matches one of the documented forms, or the nearest form's worst difference is reported (Q6);
 * allOf: every part holds. The parser marks a oneOf / anyOf node "x-aitp-lossy" (its own keywords are only the first form's copy,
 * for the readers that need one shape), so only its forms are judged; an older stored node without its forms is skipped.
 * A type the parser only guessed from the fields ("x-aitp-guessed") allows null: the document names no type.
 *
 * Severity per line: a missing required field or a wrong type breaks clients -> high; a value outside the documented
 * enum / length / range / pattern -> medium; a wrong format or an undocumented extra field (only when the schema
 * forbids them) -> low.
 */

/** First words of every contract failure; the finding classifier keys on it. */
export const CONTRACT_FAILURE_PREFIX = "API contract check failed:";

/** Schema nodes larger than this are not attached to a test (keeps stored specs and scripts small). */
export const CONTRACT_MAX_SCHEMA_BYTES = 20_000;
export const CONTRACT_MAX_LINES = 6;

export const CONTRACT_HELPER_SOURCE = String.raw`const CONTRACT_PREFIX = ${JSON.stringify(CONTRACT_FAILURE_PREFIX)};
const CONTRACT_MAX_LINES = ${CONTRACT_MAX_LINES};
const CONTRACT_FORMATS = {
    "date-time": /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:?\d{2})$/,
    "date": /^\d{4}-\d{2}-\d{2}$/,
    "email": /^[^@\s]+@[^@\s]+\.[^@\s]+$/,
    "uuid": /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
};
function contractTypeOf(v) {
    if (v === null) return "null";
    if (Array.isArray(v)) return "array";
    if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
    return typeof v;
}
function contractShow(v) {
    const s = JSON.stringify(v);
    return s === undefined ? String(v) : s.length > 40 ? s.slice(0, 37) + "..." : s;
}
const CONTRACT_RANK = { high: 0, medium: 1, low: 2 };
function contractWalk(value, schema, path, out, depth) {
    if (!schema || typeof schema !== "object" || depth > 6) return;
    // shortcut: a value matching several oneOf forms passes, as anyOf would; documents with overlapping forms are common, and that is
    // a documentation problem, not a response one.
    const forms = [schema.oneOf, schema.anyOf].find((f) => Array.isArray(f) && f.length);
    if (forms) {
        const tries = forms.map((f) => { const o = []; contractWalk(value, f, path, o, depth + 1); return o; });
        if (!tries.some((o) => o.length === 0)) {
            // The nearest form has the fewest differences; a field it requires and the response lacks counts twice (the response is
            // more likely the form whose fields it has).
            const far = (o) => o.length + o.filter((x) => / is missing, but /.test(x[1])).length;
            const nearest = tries.reduce((a, b) => (far(b) < far(a) ? b : a)).sort((a, b) => CONTRACT_RANK[a[0]] - CONTRACT_RANK[b[0]]);
            out.push([nearest[0][0], path + ": matches none of the " + forms.length + " documented forms; nearest: " + nearest[0][1]]);
        }
    }
    if (schema["x-aitp-lossy"]) return;
    if (Array.isArray(schema.allOf)) for (const part of schema.allOf) contractWalk(value, part, path, out, depth + 1);
    const t = contractTypeOf(value);
    const types = [].concat(schema.type || []).filter(Boolean);
    const nullable = schema.nullable === true || schema["x-aitp-guessed"] === true || types.indexOf("null") >= 0;
    const named = types.filter((x) => x !== "null");
    if (value === null) {
        if (named.length && !nullable) out.push(["high", path + ": is null, but the documentation says " + named.join(" or ")]);
        return;
    }
    // A schema that names only "null" refuses every other value.
    if (named.length ? !named.some((x) => x === t || (x === "number" && t === "integer")) : types.length > 0) {
        out.push(["high", path + ": expected " + (named.join(" or ") || "null") + ", got " + t]);
        return;
    }
    if (Array.isArray(schema.enum) && schema.enum.length && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
        out.push(["medium", path + ": " + contractShow(value) + " is not one of the documented values (" + schema.enum.map(String).join(", ") + ")"]);
    }
    if (t === "string") {
        // Lengths count characters (code points), as the schema defines them: an emoji is one, not two.
        const chars = Array.from(value).length;
        if (typeof schema.minLength === "number" && chars < schema.minLength) out.push(["medium", path + ": is shorter than the documented minimum of " + schema.minLength + " characters"]);
        if (typeof schema.maxLength === "number" && chars > schema.maxLength) out.push(["medium", path + ": is longer than the documented maximum of " + schema.maxLength + " characters"]);
        if (typeof schema.pattern === "string") {
            let re = null;
            // Read with Unicode semantics, as schema validators read it ("\p{L}" is any letter, not the text "p{L}"); a pattern valid only
            // without them is read as written, and an invalid documented pattern says nothing about the response.
            try { re = new RegExp(schema.pattern, "u"); } catch (e) { try { re = new RegExp(schema.pattern); } catch (e2) { /* invalid */ } }
            if (re && !re.test(value)) out.push(["medium", path + ": " + contractShow(value) + " does not match the documented pattern"]);
        }
        const fmt = CONTRACT_FORMATS[schema.format];
        if (fmt && !fmt.test(value)) out.push(["low", path + ": " + contractShow(value) + " is not a valid " + schema.format]);
    }
    if (t === "integer" || t === "number") {
        if (typeof schema.minimum === "number" && value < schema.minimum) out.push(["medium", path + ": " + value + " is below the documented minimum of " + schema.minimum]);
        if (typeof schema.maximum === "number" && value > schema.maximum) out.push(["medium", path + ": " + value + " is above the documented maximum of " + schema.maximum]);
        // An exclusive bound is OpenAPI 3.1's number, or 3.0's flag on minimum / maximum: the bound itself is outside the range.
        const exMin = typeof schema.exclusiveMinimum === "number" ? schema.exclusiveMinimum : schema.exclusiveMinimum === true ? schema.minimum : undefined;
        const exMax = typeof schema.exclusiveMaximum === "number" ? schema.exclusiveMaximum : schema.exclusiveMaximum === true ? schema.maximum : undefined;
        // One line per value: the minimum's (or maximum's) own line already says it is out of range.
        if (typeof exMin === "number" && value <= exMin && !(value < schema.minimum)) out.push(["medium", path + ": " + value + " is not above the documented exclusive minimum of " + exMin]);
        if (typeof exMax === "number" && value >= exMax && !(value > schema.maximum)) out.push(["medium", path + ": " + value + " is not below the documented exclusive maximum of " + exMax]);
    }
    if (t === "array" && schema.items) {
        for (let i = 0; i < Math.min(value.length, 20); i++) contractWalk(value[i], schema.items, path + "[" + i + "]", out, depth + 1);
    }
    if (t === "object") {
        const props = schema.properties || {};
        for (const key of schema.required || []) {
            // A required writeOnly field (a password) is required in requests only.
            if (!(key in value) && !(props[key] && props[key].writeOnly === true)) out.push(["high", path + "." + key + ": is missing, but the documentation marks it required"]);
        }
        for (const key of Object.keys(props)) if (key in value) contractWalk(value[key], props[key], path + "." + key, out, depth + 1);
        if (schema.additionalProperties === false) {
            for (const key of Object.keys(value)) if (!(key in props)) out.push(["low", path + "." + key + ": is not documented (the documentation allows no extra fields)"]);
        }
    }
}

/** Validate a response body against its documented schema; throws one line per mismatch (worst first). */
function contractAssert(json, schema, status) {
    // A 204 or 205 answer has no body by definition (a PUT documented "200 with the record, or 204"): there is nothing to compare.
    if (json === undefined && (status === 204 || status === 205)) return;
    const out = [];
    if (json === undefined) out.push(["high", "response: the body is not JSON, but the documentation describes a JSON body"]);
    else contractWalk(json, schema, "response", out, 0);
    if (out.length === 0) return;
    // The same mismatch in every element of a list is one problem, not twenty.
    const seen = new Set();
    const unique = out.filter((o) => { const k = o[0] + o[1].replace(/\[\d+\]/g, "[]"); if (seen.has(k)) return false; seen.add(k); return true; });
    unique.sort((a, b) => CONTRACT_RANK[a[0]] - CONTRACT_RANK[b[0]]);
    const lines = unique.slice(0, CONTRACT_MAX_LINES).map((o) => "- [" + o[0] + "] " + o[1].replace(/\[\d+\]/g, "[]"));
    if (unique.length > CONTRACT_MAX_LINES) lines.push("- [low] ...and " + (unique.length - CONTRACT_MAX_LINES) + " more");
    throw new Error(CONTRACT_PREFIX + " " + unique.length + (unique.length === 1 ? " difference" : " differences") + " between the response and its documentation\n" + lines.join("\n"));
}
`;

export interface ContractRuntime {
    contractAssert(json: unknown, schema: unknown, status?: number): void;
}

let runtime: ContractRuntime | undefined;

/** The exact helper the generated scripts carry, compiled for use inside the engine and in tests. */
export function loadContractRuntime(): ContractRuntime {
    runtime ??= new Function(`${CONTRACT_HELPER_SOURCE}\nreturn { contractAssert };`)() as ContractRuntime;
    return runtime;
}

/** How to fix, in plain words (appended to a finding's reason). */
export const CONTRACT_ADVICE =
    "Either change the API so its responses match the documentation, or update the documentation to describe what the API really returns. Clients written from the documentation break when they differ.";

export const CONTRACT_BASIS = "response differs from the API documentation";
