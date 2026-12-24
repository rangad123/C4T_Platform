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
 * name, so ordinary fields (postcode, author, spinner) keep their values.
 */
const SECRET_NAME = /pass(word)?|secret|token|bearer|authoriz|api[-_]?key|session|signature|card|cvv|cvc|expir(?:y|ation)|^exp[-_]?(?:month|year)$|cookie|^(auth|sig|otp|pin|code)$/i;
/**
 * A body field naming a card or session record by its id (cardId, card_id, sessionId: a kanban card, a booked class) is a reference, not a
 * secret (owner 2026-12-24): replayed as "[redacted]", every test of that write is refused. A name with another secret word (tokenId,
 * cardTokenId), all-lower "sessionid" (Django's session key) and query parameters (session_id there is a session token) stay redacted.
 */
const recordId = (name: string) => /(?:[a-z0-9]I[dD]|[_-][iI][dD])$/.test(name) && !SECRET_NAME.test(name.replace(/card|session/gi, ""));

export const REDACTED = "[redacted]";
/** How far into a JSON body the redaction and the shape description go, and how many array items a sample keeps. */
const MAX_SAMPLE_DEPTH = 4;
const MAX_SAMPLE_ITEMS = 3;
const MAX_SHAPE_DEPTH = 3;

/** The query string of an address with every secret-looking parameter's value replaced ("" when there is none). */
export function redactQuery(u: URL): string {
    const params = new URLSearchParams(u.search);
    for (const name of new Set(params.keys())) if (SECRET_NAME.test(name)) params.set(name, "redacted");
    const text = params.toString();
    return text ? `?${text}` : "";
}

/** A copy of a JSON value that is safe to keep as a sample: secret fields replaced, arrays shortened. */
function sampleOf(value: unknown, depth = 0): unknown {
    if (depth > MAX_SAMPLE_DEPTH || value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.slice(0, MAX_SAMPLE_ITEMS).map((item) => sampleOf(item, depth + 1));
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_NAME.test(k) && !recordId(k) ? REDACTED : sampleOf(v, depth + 1)]));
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

function graphqlOf(body: unknown): ApiEndpointModel["graphql"] {
    const b = body as { query?: unknown; operationName?: unknown } | null;
    // A GraphQL document, not a search box's {"query": "shoes"}.
    if (!b || typeof b !== "object" || typeof b.query !== "string" || !/^\s*(?:(?:query|mutation|subscription|fragment)\b[^{]*)?\{/.test(b.query)) return undefined;
    const doc = b.query;
    const operation = (typeof b.operationName === "string" && b.operationName) || /\b(?:query|mutation|subscription)\s+([A-Za-z_]\w*)/.exec(doc)?.[1] || /\{\s*([A-Za-z_]\w*)/.exec(doc)?.[1] || "query";
    // A query only when the document holds no other kind of operation, so one that may change data is never taken as a read.
    return { operation: operation.slice(0, 80), kind: /(?:^|[\s}])(?:mutation|subscription)\b/.test(doc) ? "mutation" : "query" };
}

const union = <T>(a: readonly T[] | undefined, b: readonly T[]): T[] => [...new Set([...(a ?? []), ...b])];

/**
 * Requests a framework makes to fetch the pages of the app itself, not calls to an API: Next.js (`?_rsc=` page payloads, `/_next/data/…`),
 * and Remix (`?_data=`). They are fetch requests, and a page route often answers them with a redirect or a page, so a test built from them
 * expects a JSON API that does not exist.
 */
export function isFrameworkPageRequest(url: string): boolean {
    try {
        const u = new URL(url);
        return u.searchParams.has("_rsc") || u.searchParams.has("_data") || /^\/_next\/(data|image|static)\//.test(u.pathname);
    } catch {
        return false;
    }
}

/**
 * Is this a call to an API? Every fetch() is (apart from a framework loading its own pages); an XHR only when its address
 * looks like one (/api/, /graphql, .json, ?format=), or (NetworkInterceptor.record) when it answers JSON. Images, scripts, documents and
 * the like never are.
 */
export function isApiRequest(url: string, resourceType: string): boolean {
    if ((resourceType !== "fetch" && resourceType !== "xhr") || isFrameworkPageRequest(url)) return false;
    let u: URL;
    try {
        u = new URL(url);
    } catch {
        return false;
    }
    if (resourceType === "fetch") return true;
    const p = u.pathname.toLowerCase();
    return p.includes("/api/") || p.includes("/graphql") || p.endsWith(".json") || u.searchParams.has("format");
}

/** Fragments that look like client-side routes (#/active, #!/item/3); plain anchors (#top) do not. */
const HASH_ROUTE = /^#!?\//;

/** The route part of a fragment, normalised: "" for anchors and for the root routes "#/" and "#!/". */
export function routeHash(hash: string): string {
    if (!HASH_ROUTE.test(hash)) return "";
    const h = hash.replace(/\/+$/, "");
    return h === "#" || h === "#!" ? "" : h;
}

/** The page an API call is tied to (`usedIn`): the path plus the hash route, so each view of a hash-routed app has its own calls. */
export function pageKey(url: string): string {
    const u = new URL(url);
    return u.pathname + routeHash(u.hash);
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
        if (!this.interaction || this.interaction.requests.length >= 10 || !isApiRequest(req.url(), req.resourceType())) return;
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
        const json = /^application\/(?:[\w.-]+\+)?json\b/i.test(res.headers()["content-type"] ?? "");
        // An XHR that answers JSON is an API call wherever it lives (axios sends XHRs: /v1/orders, /rest/..., admin-ajax.php).
        if (!isApiRequest(res.url(), req.resourceType()) && !(json && req.resourceType() === "xhr" && !isFrameworkPageRequest(res.url()))) return;
        // The page this call belongs to: read before the body is awaited, by which time the crawl may be on the next page.
        const pagePath = this.pagePath;
        let body: unknown;
        if (json) body = await res.json().catch(() => undefined);
        let u: URL;
        try {
            u = new URL(res.url());
        } catch {
            return;
        }
        const method = req.method();
        const path = normalizeApiPath(u.pathname);
        const sent = jsonBody(req.postData());
        // Every GraphQL operation is an endpoint of its own: one /graphql address carries reads and writes alike.
        const graphql = graphqlOf(sent ?? { query: u.searchParams.get("query"), operationName: u.searchParams.get("operationName") });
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
            sampleRequestBody: sent === undefined || !take ? before?.sampleRequestBody : sampleOf(sent),
            examplePath: (firstOk ? undefined : before?.examplePath) ?? u.pathname + redactQuery(u),
            queryParams: union(before?.queryParams, [...u.searchParams.keys()]),
            requiresAuth: before?.requiresAuth || Boolean(authorization || headers["x-api-key"]) || undefined,
            sentCookie: before?.sentCookie || cookie || undefined,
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
