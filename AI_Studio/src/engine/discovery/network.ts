/**
 * API discovery from browser traffic: while the crawler walks the app, every fetch/XHR the page makes is folded into one
 * ApiEndpointModel per method + origin + path template. Nothing secret is kept: credential-like body fields and query
 * parameters are replaced before they are stored, because example paths and request bodies are replayed by generated tests.
 */
import type { Page, Request, Response } from "playwright";
import type { ApiEndpointModel } from "../understanding/app-model.js";

/** Path segments that are record ids: plain numbers, UUIDs and 24-hex object ids. */
const ID_SEGMENT = /^(\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24})$/i;
/**
 * Record codes: a short prefix in capitals or before a separator, then at least 3 digits (ORD-0042, INV10023, inv_10023). Lower case
 * without one is a name (sha256, h264, fy2024), and fewer digits are words like v2 or step-1.
 */
const RECORD_CODE = /^(?:[A-Z]{1,6}[-_]?|[a-z]{1,6}[-_])\d{3,12}$/;

/** One endpoint for /api/users/12 and /api/users/13: id segments become `{id}`. */
export function normalizeApiPath(pathname: string): string {
    return pathname.replace(/[^/]+/g, (segment) => (ID_SEGMENT.test(segment) || RECORD_CODE.test(segment) ? "{id}" : segment));
}

/**
 * Field and query-parameter names whose values are credentials or personal secrets. Short words only match the whole
 * name, so ordinary fields (postcode, author, spinner) keep their values. "pass" is not part of passengers, compass or bypass: a booking's
 * passenger list replayed as "[redacted]" is refused.
 */
const SECRET_NAME = /(?<!com|by)pass(?!eng)|secret|token|bearer|authoriz|api[-_]?key|session|signature|card|cvv|cvc|expir(?:y|ation)|^exp[-_]?(?:month|year)$|cookie|^(auth|sig|otp|totp|pin|code|jwt)$|(?:otp|totp|mfa|2fa|verification)[-_]?code/i;
/** A signed token (a JWT) is a credential whatever it is called: SimpleJWT's {"refresh": …}, Google sign-in's {"credential": …}, ?jwt=. */
const JWT_VALUE = /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/;
/**
 * A body field naming a card or session record by its id (cardId, card_id, sessionId: a kanban card, a booked class) is a reference, not a
 * secret (owner 2026-12-24): replayed as "[redacted]", every test of that write is refused. A name with another secret word (tokenId,
 * cardTokenId), all-lower "sessionid" (Django's session key) and query parameters (session_id there is a session token) stay redacted.
 */
const recordId = (name: string) => /(?:[a-z0-9]I[dD]|[_-][iI][dD])$/.test(name) && !SECRET_NAME.test(name.replace(/card|session/gi, ""));

/**
 * A coupon's "code" ({"code": "SAVE10"}) is kept, or the call that applies it could not be tested. "code" is also what one-time and OAuth
 * codes are called, so only when everything says coupon: the call's own address, a page and address that are not about signing in, no
 * field beside it that goes with such a code, and a value with letters in it (never only digits).
 */
const COUPON_ADDRESS = /coupon|promo|voucher|discount/i;
const SIGN_IN_ADDRESS = /auth|log[-_]?in|log[-_]?on|sign|sso|otp|mfa|2fa|factor|verif|token|session|passw|passcode|callback|invit|activat|regist|reset|recover|magic|sms|gift|(?:^|[^a-z])(?:pin|code)(?:[^a-z]|$)/i;
const BESIDE_ONE_TIME_CODE = /phone|mobile|e-?mail|state|grant|client|redirect|verifier|nonce|scope|challenge|otp|user|provider/i;
const COUPON_VALUE = /^(?=.*[a-z])[a-z0-9_-]{3,20}$/i;
type Keep = (name: string, value: unknown) => boolean;
const keepNothing: Keep = () => false;

/** Every field name in a JSON value. */
const fieldNames = (v: unknown): string[] => (v && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => [...(Array.isArray(v) ? [] : [k]), ...fieldNames(x)]) : []);

function couponCodes(u: URL, page: string, body: unknown): Keep {
    const names = [...u.searchParams.keys(), ...fieldNames(body)];
    if (!COUPON_ADDRESS.test(u.pathname) || SIGN_IN_ADDRESS.test(u.hostname + u.pathname) || SIGN_IN_ADDRESS.test(page) || names.some((n) => BESIDE_ONE_TIME_CODE.test(n) || (SECRET_NAME.test(n) && !/^code$/i.test(n) && !recordId(n)))) return keepNothing;
    return (name, value) => /^code$/i.test(name) && typeof value === "string" && COUPON_VALUE.test(value);
}

export const REDACTED = "[redacted]";
/** How far into a JSON body the redaction and the shape description go, and how many array items a sample keeps. */
const MAX_SAMPLE_DEPTH = 4;
const MAX_SAMPLE_ITEMS = 3;
const MAX_SHAPE_DEPTH = 3;

/** The query string of an address with every secret-looking parameter's value replaced ("" when there is none). */
export function redactQuery(u: URL, keep: Keep = keepNothing): string {
    const params = new URLSearchParams(u.search);
    for (const name of new Set(params.keys())) if ((SECRET_NAME.test(name) && !params.getAll(name).every((v) => keep(name, v))) || params.getAll(name).some((v) => JWT_VALUE.test(v))) params.set(name, "redacted");
    const text = params.toString();
    return text ? `?${text}` : "";
}

/** A copy of a JSON value that is safe to keep as a sample: secret fields replaced, arrays shortened. */
function sampleOf(value: unknown, keep: Keep, depth = 0): unknown {
    if (depth > MAX_SAMPLE_DEPTH || value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.slice(0, MAX_SAMPLE_ITEMS).map((item) => sampleOf(item, keep, depth + 1));
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, (SECRET_NAME.test(k) && !recordId(k) && !keep(k, v)) || (typeof v === "string" && JWT_VALUE.test(v)) ? REDACTED : sampleOf(v, keep, depth + 1)]));
}

/** A JSON-Schema-like description of a value's shape, as far as one example shows it. */
function shapeOf(value: unknown, depth = 0): Record<string, unknown> {
    if (depth > MAX_SHAPE_DEPTH) return {};
    if (Array.isArray(value)) return { type: "array", items: value.length ? shapeOf(value[0], depth + 1) : {} };
    if (value && typeof value === "object") {
        const properties: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) properties[k] = shapeOf(v, depth + 1);
        return { type: "object", properties };
    }
    return { type: typeof value };
}

/** The request body as JSON, or undefined when there is none or it is not JSON. */
function jsonBody(raw: string | null): unknown {
    if (!raw) return undefined;
    try {
        return JSON.parse(raw);
    } catch {
        return undefined;
    }
}

function graphqlOf(body: unknown, method: string): ApiEndpointModel["graphql"] {
    const b = body as { query?: unknown; operationName?: unknown; extensions?: unknown } | null;
    if (!b || typeof b !== "object") return undefined;
    // A persisted query (Apollo's automatic persisted queries) sends its name and the document's hash, not the document: a GET one is a
    // read (only queries are sent that way); a POST one may change data. Without this, every operation was one "POST /graphql".
    if (typeof b.query !== "string" && typeof b.operationName === "string" && b.operationName && /persistedQuery/.test(JSON.stringify(b.extensions ?? ""))) {
        return { operation: b.operationName.slice(0, 80), kind: method === "GET" ? "query" : "mutation" };
    }
    // A GraphQL document, not a search box's {"query": "shoes"}.
    if (typeof b.query !== "string" || !/^\s*(?:(?:query|mutation|subscription|fragment)\b[^{]*)?\{/.test(b.query)) return undefined;
    const doc = b.query;
    const operation = (typeof b.operationName === "string" && b.operationName) || /\b(?:query|mutation|subscription)\s+([A-Za-z_]\w*)/.exec(doc)?.[1] || /\{\s*([A-Za-z_]\w*)/.exec(doc)?.[1] || "query";
    // A query only when the document holds no other kind of operation, so one that may change data is never taken as a read.
    return { operation: operation.slice(0, 80), kind: /(?:^|[\s}])(?:mutation|subscription)\b/.test(doc) ? "mutation" : "query" };
}

const union = <T>(a: readonly T[] | undefined, b: readonly T[]): T[] => [...new Set([...(a ?? []), ...b])];

/**
 * Requests a framework makes to fetch the pages of the app itself, not calls to an API: Next.js (`?_rsc=` page payloads, `/_next/data/…`),
 * Remix (`?_data=`) and React Router 7 (`/products.data`), SvelteKit (`/products/__data.json`), Nuxt (`/about/_payload.json`) and Gatsby
 * (`/page-data/…`). They are fetch requests (a hover prefetch sends them too), and a page route often answers them with a redirect or a
 * page, so a test built from them expects a JSON API that does not exist.
 */
export function isFrameworkPageRequest(url: string): boolean {
    try {
        const u = new URL(url);
        return u.searchParams.has("_rsc") || u.searchParams.has("_data") || /^\/_next\/(data|image|static)\/|^\/page-data\/|\/(__data|_payload)\.json$|\.data$/.test(u.pathname);
    } catch {
        return false;
    }
}

/** An address that reads as an API's (/api/, /graphql, .json, ?format=): an XHR there is an API call whatever it answers. */
const apiAddress = (u: URL) => {
    const p = u.pathname.toLowerCase();
    return p.includes("/api/") || p.includes("/graphql") || p.endsWith(".json") || u.searchParams.has("format");
};

/** A GET of an address that names a file (outside /api/ and /graphql), answered as a static file server answers: byte ranges and a date. */
function isStaticFile(method: string, u: URL, headers: Record<string, string>): boolean {
    return method === "GET" && /\.[a-z0-9]{1,8}$/i.test(u.pathname) && !/\/api\/|\/graphql/i.test(u.pathname) && /\bbytes\b/i.test(headers["accept-ranges"] ?? "") && Boolean(headers["last-modified"]);
}

/** The request asked for JSON (axios and jQuery ask on every call, a write answered "204 No Content" too). */
const asksJson = (req: Request) => /\bapplication\/(?:[\w.-]+\+)?json\b/i.test(req.headers()["accept"] ?? "");

/**
 * Is this a call to an API? Every fetch() is (apart from a framework loading its own pages); an XHR only when its address
 * looks like one (/api/, /graphql, .json, ?format=), or (NetworkInterceptor) when it asks for or answers JSON. Images, scripts, documents
 * and the like never are.
 */
export function isApiRequest(url: string, resourceType: string): boolean {
    if ((resourceType !== "fetch" && resourceType !== "xhr") || isFrameworkPageRequest(url)) return false;
    let u: URL;
    try {
        u = new URL(url);
    } catch {
        return false;
    }
    return resourceType === "fetch" || apiAddress(u);
}

/** Fragments that look like client-side routes (#/active, #!/item/3); plain anchors (#top) do not. */
const HASH_ROUTE = /^#!?\//;

/** The route part of a fragment, normalised: "" for anchors and for the root routes "#/" and "#!/". */
export function routeHash(hash: string): string {
    if (!HASH_ROUTE.test(hash)) return "";
    const h = hash.replace(/\/+$/, "");
    return h === "#" || h === "#!" ? "" : h;
}

/**
 * The page an API call is tied to (`usedIn`): the page's path as the crawl gives it (path, query and hash route), so each view of a
 * hash-routed app, and each page of an app routed by a query value (index.php?route=account/order), has its own calls.
 */
export function pageKey(url: string): string {
    const u = new URL(url);
    return u.pathname + u.search + routeHash(u.hash);
}

/** Query parameters that pick the page itself on apps routed by query (index.php?route=account/order, Default.aspx?view=invoices). */
export const ROUTE_PARAM = /^(route|page|view|action|controller|module|section|tab|do|cmd|task|option|r)$/i;

/** A value that names a page (account/order, invoices, orders/42), not a page number, a cache-buster or a token (?page=2, ?r=a8f3c1). */
export const routeValue = (v: string) => !/^\d+$/.test(v) && v.split("/").every((seg) => /^[a-z_.-]*$/i.test(seg) || ID_SEGMENT.test(seg));

/**
 * Which page an address (or a path) shows: its path, the routing values of an app routed by query, and its hash route without the route's
 * own query. "/#/basket" and "/#/administration" are two pages, as are "?route=account/order" and "?route=account/login"; a search term,
 * a page number or a token in the query is not part of it.
 */
export function routePath(url: string): string {
    const u = new URL(url, "http://app.invalid");
    const route = [...u.searchParams].filter(([k, v]) => ROUTE_PARAM.test(k) && v && routeValue(v)).map(([k, v]) => `${k}=${v}`);
    return u.pathname + (route.length ? `?${route.join("&")}` : "") + routeHash(u.hash).split("?")[0];
}

/** Watches one page's traffic. `setCurrentPage` tells it which page the next calls belong to. */
export class NetworkInterceptor {
    private readonly endpoints = new Map<string, ApiEndpointModel>();
    /** Endpoints answered with a success (below 400) at least once: their example and shapes come from a success from then on. */
    private readonly answered = new Set<string>();
    private readonly otherHosts = new Set<string>();
    private readonly authSchemes = new Set<string>();
    /** WebSocket addresses (no query string: it can carry a token) and the pages that opened them. */
    private readonly sockets = new Map<string, Set<string>>();
    private origin = "";
    private pagePath = "/";
    /** The safe interaction going on now, and the API requests started since it began (method + path template). */
    private interaction: { control: string; requests: string[] } | null = null;

    /** From now until `endInteraction`, API requests the page starts are tied to this control. */
    beginInteraction(control: string): void {
        this.interaction = { control, requests: [] };
    }

    /** The API requests started since `beginInteraction`, at most 10; same-origin paths without their origin. */
    endInteraction(): Array<{ control: string; method: string; path: string }> {
        const done = this.interaction;
        this.interaction = null;
        return (done?.requests ?? []).map((r) => {
            const [method, path] = r.split(" ", 2) as [string, string];
            return { control: done!.control, method, path };
        });
    }

    private noteInteraction(req: Request): void {
        if (!this.interaction || this.interaction.requests.length >= 10 || !(isApiRequest(req.url(), req.resourceType()) || (req.resourceType() === "xhr" && asksJson(req) && !isFrameworkPageRequest(req.url())))) return;
        try {
            const u = new URL(req.url());
            const key = `${req.method()} ${u.origin === this.origin ? "" : u.origin}${normalizeApiPath(u.pathname)}`;
            if (!this.interaction.requests.includes(key)) this.interaction.requests.push(key);
        } catch {
            /* not an address */
        }
    }

    setCurrentPage(url: string): void {
        try {
            this.origin = new URL(url).origin;
            this.pagePath = pageKey(url);
        } catch {
            /* not an address: keep the last page */
        }
    }

    attach(page: Page): void {
        page.on("request", (req) => {
            this.noteHost(req);
            this.noteInteraction(req);
        });
        page.on("response", (res) => void this.record(res));
        page.on("websocket", (ws) => this.noteSocket(ws.url()));
    }

    private noteSocket(url: string): void {
        try {
            const u = new URL(url);
            if (u.protocol !== "ws:" && u.protocol !== "wss:") return;
            const key = `${u.origin.replace(/^http/, "ws")}${u.pathname}`;
            if (!this.sockets.has(key) && this.sockets.size >= 20) return;
            const pages = this.sockets.get(key) ?? new Set<string>();
            if (pages.size < 10) pages.add(this.pagePath);
            this.sockets.set(key, pages);
        } catch {
            /* not an address */
        }
    }

    /** The WebSocket endpoints the app's pages opened (live updates, chat, notifications). */
    getWebSockets(): Array<{ url: string; usedIn: string[] }> {
        return [...this.sockets].map(([url, pages]) => ({ url, usedIn: [...pages] }));
    }

    /** Hosts other than the application's that its pages talked to (fonts, analytics, payment providers...). */
    private noteHost(req: Request): void {
        if (!this.origin) return;
        try {
            const u = new URL(req.url());
            if (u.protocol.startsWith("http") && u.origin !== this.origin) this.otherHosts.add(u.host);
        } catch {
            /* data: and the like */
        }
    }

    private async record(res: Response): Promise<void> {
        const req = res.request();
        // application/json, and its +json kinds (JSON:API's vnd.api+json, problem+json).
        const type = res.headers()["content-type"] ?? "";
        const json = /^application\/(?:[\w.-]+\+)?json\b/i.test(type);
        // An XHR that asks for or answers JSON is an API call wherever it lives (axios sends XHRs: /v1/orders, /rest/..., admin-ajax.php).
        if (!isApiRequest(res.url(), req.resourceType()) && !((json || asksJson(req)) && req.resourceType() === "xhr" && !isFrameworkPageRequest(res.url()))) return;
        let u: URL;
        try {
            u = new URL(res.url());
        } catch {
            return;
        }
        // A page fetched by script is a page load, not an API call: a Next.js server action (sent to the page's own address), and a page's
        // HTML (Turbo Drive, a hover prefetch) at an address that is not an API's. An API that answers an HTML error page stays.
        if (req.headers()["next-action"] || (/^text\/html\b/i.test(type) && !apiAddress(u))) return;
        // A file the server sends as it is, fetched by script (a translation file /locales/en/translation.json, a runtime config.json, an
        // icon): byte ranges and a last-modified date are a static file server's answer, not an API's. Tests of it test the file server, and
        // it carries the session cookie like any same-origin call, so a "rejects requests without credentials" check would flag a public file.
        if (isStaticFile(req.method(), u, res.headers())) return;
        // The page this call belongs to: read before the body is awaited, by which time the crawl may be on the next page.
        const pagePath = this.pagePath;
        let body: unknown;
        if (json) body = await res.json().catch(() => undefined);
        const method = req.method();
        const path = normalizeApiPath(u.pathname);
        const sent = jsonBody(req.postData());
        const keep = couponCodes(u, pagePath, sent);
        // Every GraphQL operation is an endpoint of its own: one /graphql address carries reads and writes alike.
        const graphql = graphqlOf(sent ?? { query: u.searchParams.get("query"), operationName: u.searchParams.get("operationName"), extensions: u.searchParams.get("extensions") }, method);
        const key = `${method} ${u.origin}${path}${graphql ? `#${graphql.operation}` : ""}`;
        const headers = req.headers();
        // headers() leaves cookies out; allHeaders() has them.
        const cookie = Boolean((await req.allHeaders().catch((): Record<string, string> => ({})))["cookie"]);
        const authorization = headers["authorization"];
        if (authorization) this.authSchemes.add(authorization.split(" ")[0]!.toLowerCase());
        const before = this.endpoints.get(key);
        // A success's example and shapes are not replaced by an error's (a 404 for a gone record, a 401 once the session ended): tests
        // replay the example path and expect the success's shape. Until a success is seen, the first example and the latest shapes stand.
        const ok = res.status() < 400;
        const take = ok || !this.answered.has(key);
        const firstOk = ok && !this.answered.has(key);
        if (ok) this.answered.add(key);
        this.endpoints.set(key, {
            method,
            path,
            ...(graphql ? { graphql } : {}),
            origin: u.origin,
            statuses: union(before?.statuses, [res.status()]),
            responseSchema: body && take ? shapeOf(body) : before?.responseSchema,
            requestSchema: sent === undefined || !take ? before?.requestSchema : shapeOf(sent),
            sampleRequestBody: sent === undefined || !take ? before?.sampleRequestBody : sampleOf(sent, keep),
            examplePath: (firstOk ? undefined : before?.examplePath) ?? u.pathname + redactQuery(u, keep),
            queryParams: union(before?.queryParams, [...u.searchParams.keys()]),
            requiresAuth: before?.requiresAuth || Boolean(authorization || headers["x-api-key"]) || undefined,
            sentCookie: before?.sentCookie || cookie || undefined,
            // A GET only: a POST that streams its answer (a chat reply) ends, and can be tested.
            ...(before?.stream || (ok && method === "GET" && /^text\/event-stream\b/i.test(type)) ? { stream: true } : {}),
            source: "network",
            usedIn: union(before?.usedIn, [pagePath]),
        });
    }

    getDiscoveredEndpoints(): ApiEndpointModel[] {
        return [...this.endpoints.values()];
    }

    getExternalHosts(): string[] {
        return [...this.otherHosts];
    }

    /** Authorization schemes the app sent (bearer, basic...), lower case. */
    getAuthSchemes(): string[] {
        return [...this.authSchemes];
    }
}
