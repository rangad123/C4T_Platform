/**
 * HTTP reuse (knowledge-cache Phase 2, design §6): the analysis's OpenAPI download is a conditional GET whose "not modified" answer reuses
 * what was processed; validators are kept only when the answer may be stored and only for the stored fingerprint; a new processor version
 * processes again; an exploration tries the last known spec address first, on its own origin only. In-memory database, local object store,
 * a scripted spec server (no network).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { probeOpenApi } from "../../../src/engine/api/openapi.js";
import { AppAnalysis, fetchOpenApi, type AnalysisInputs } from "../../../src/platform/knowledge/app-analysis.js";
import { AppIntelStore } from "../../../src/platform/knowledge/app-intel-store.js";
import { Db } from "../../../src/platform/db/db.js";
import { conditionalHeaders, openApiHintOf, validatorsOf } from "../../../src/platform/knowledge/http-reuse.js";
import { createObjectStore, type ObjectStore } from "../../../src/platform/storage/object-store.js";

const at = "2026-11-28T09:00:00.000Z";
const URL_ = "https://shop.test/openapi.json";
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const spec = (paths: string[]) => JSON.stringify({ openapi: "3.0.0", info: { title: "Shop", version: "1" }, paths: Object.fromEntries(paths.map((p) => [p, { get: { responses: { "200": { description: "ok" } } } }])) });

/** A spec server: answers 304 when asked with the current ETag, else 200 with the text and the headers set. Records what it was asked. */
function specServer() {
    const s = { text: spec(["/api/orders"]), headers: { etag: '"v1"' } as Record<string, string>, asked: [] as Array<Record<string, string>>, notModified: 0 };
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
        const h = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
        s.asked.push(h);
        if (h["if-none-match"] && h["if-none-match"] === s.headers.etag) {
            s.notModified++;
            return new Response(null, { status: 304 });
        }
        return new Response(s.text, { status: 200, headers: s.headers });
    }) as unknown as typeof fetch;
    return { s, fetchImpl };
}

let db: Db;
let objects: ObjectStore;
let intel: AppIntelStore;
const PID = "p1";

beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-http-reuse-"));
    dirs.push(dir);
    db = new Db(":memory:");
    db.run("INSERT INTO users (id, email, name, created_at, role, status) VALUES (?,?,?,?,?,?)", "u-1", "one@people.example", "One", at, "owner", "active");
    db.run("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES (?,?,?,?,?)", PID, "u-1", "Shop", at, at);
    objects = createObjectStore({ artifactsDir: dir });
    intel = new AppIntelStore(db.sql, () => at);
});

const only = (fetchImpl: typeof fetch): AnalysisInputs => ({ openapi: { ref: URL_, read: (v) => fetchOpenApi(URL_, fetchImpl, undefined, v) }, requirements: [], tests: { cases: [], scripts: [] }, repositories: [] });
const analyse = (fetchImpl: typeof fetch, processorVersion?: number) => new AppAnalysis({ sql: db.sql, store: objects, now: () => at, ...(processorVersion ? { processorVersion } : {}) }).run(PID, only(fetchImpl));
const endpoints = async () => (await intel.latest(PID))!.model.endpoints.map((e) => e.path).sort();

describe("which answers may keep their validators", () => {
    const res = (headers: Record<string, string>, status = 200) => new Response(status === 304 ? null : "{}", { status, headers });
    it("keeps a plain 200's ETag and Last-Modified", () => {
        expect(validatorsOf(res({ etag: '"a"', "last-modified": "Wed, 01 Jan 2025 00:00:00 GMT" }))).toEqual({ etag: '"a"', lastModified: "Wed, 01 Jan 2025 00:00:00 GMT" });
        expect(validatorsOf(res({ etag: '"a"', vary: "Accept-Encoding, accept", "cache-control": "no-cache, max-age=0" }))).toEqual({ etag: '"a"', lastModified: null });
    });
    it("keeps none for no-store, private, a Vary on anything else, another status, or no validator", () => {
        expect(validatorsOf(res({ etag: '"a"', "cache-control": "no-store" }))).toBeNull();
        expect(validatorsOf(res({ etag: '"a"', "cache-control": "max-age=60, private" }))).toBeNull();
        expect(validatorsOf(res({ etag: '"a"', vary: "Cookie" }))).toBeNull();
        expect(validatorsOf(res({ etag: '"a"', vary: "Accept-Encoding, Authorization" }))).toBeNull();
        expect(validatorsOf(res({ etag: '"a"', vary: "*" }))).toBeNull();
        expect(validatorsOf(res({ etag: '"a"' }, 203))).toBeNull();
        expect(validatorsOf(res({}))).toBeNull();
    });
    it("asks with If-None-Match and If-Modified-Since, and nothing without validators", () => {
        expect(conditionalHeaders({ etag: '"a"', lastModified: "T" })).toEqual({ "if-none-match": '"a"', "if-modified-since": "T" });
        expect(conditionalHeaders(null)).toEqual({});
    });
});

describe("the analysis's OpenAPI download", () => {
    it("a 304 reuses the processed document: nothing is processed and no version is added", async () => {
        const { s, fetchImpl } = specServer();
        expect((await analyse(fetchImpl)).processed).toEqual([`openapi ${URL_}`]);
        expect(await intel.validators(PID, "openapi", URL_)).toEqual({ etag: '"v1"', lastModified: null });
        const again = await analyse(fetchImpl);
        expect(s.asked[1]).toMatchObject({ "if-none-match": '"v1"' });
        expect(s.notModified).toBe(1);
        expect(again).toMatchObject({ changed: false, processed: [], failed: [] });
        expect(await endpoints()).toEqual(["/api/orders"]);
        expect((await intel.latest(PID))!.version).toBe(1);
    });

    it("a changed document (new ETag) is processed, and its validators replace the old ones", async () => {
        const { s, fetchImpl } = specServer();
        await analyse(fetchImpl);
        s.text = spec(["/api/orders", "/api/users"]);
        s.headers = { etag: '"v2"' };
        expect(await analyse(fetchImpl)).toMatchObject({ changed: true, processed: [`openapi ${URL_}`] });
        expect(await endpoints()).toEqual(["/api/orders", "/api/users"]);
        expect(await intel.validators(PID, "openapi", URL_)).toEqual({ etag: '"v2"', lastModified: null });
    });

    it("the same text under a new ETag processes nothing and keeps the new ETag", async () => {
        const { s, fetchImpl } = specServer();
        await analyse(fetchImpl);
        s.headers = { etag: '"v1b"' };
        expect(await analyse(fetchImpl)).toMatchObject({ changed: false, processed: [] });
        expect(await intel.validators(PID, "openapi", URL_)).toEqual({ etag: '"v1b"', lastModified: null });
    });

    for (const [why, headers] of [
        ["no-store", { etag: '"v1"', "cache-control": "no-store" }],
        ["Vary: Cookie", { etag: '"v1"', vary: "Cookie" }],
    ] as const) {
        it(`keeps no validator for ${why}, so the next download asks for the whole document`, async () => {
            const { s, fetchImpl } = specServer();
            s.headers = { ...headers };
            await analyse(fetchImpl);
            expect(await intel.validators(PID, "openapi", URL_)).toBeNull();
            await analyse(fetchImpl);
            expect(s.asked[1]!["if-none-match"]).toBeUndefined();
            expect(s.notModified).toBe(0);
        });
    }

    it("a 200 that drops its ETag clears the kept one, and a new text never keeps the old fingerprint's validators", async () => {
        const { s, fetchImpl } = specServer();
        await analyse(fetchImpl);
        s.text = spec(["/api/carts"]);
        s.headers = {};
        await analyse(fetchImpl);
        expect(await intel.validators(PID, "openapi", URL_)).toBeNull();
        // Even when the store is written outside an analysis: a new fingerprint drops what was kept for the old one.
        const fp = (await intel.sources(PID))[0]!.fingerprint;
        await intel.setValidators(PID, "openapi", URL_, fp, { etag: '"x"', lastModified: null });
        await intel.upsertSource(PID, { kind: "openapi", ref: URL_, status: "processed", fingerprint: "sha256:other" });
        expect(await intel.validators(PID, "openapi", URL_)).toBeNull();
    });

    it("a 304 to a request that sent no validators is a failure, not a reuse", async () => {
        const fetchImpl = (async () => new Response(null, { status: 304 })) as unknown as typeof fetch;
        const r = await analyse(fetchImpl);
        expect(r.failed).toEqual([expect.objectContaining({ kind: "openapi", error: expect.stringContaining("answered 304") })]);
        // The same from a reader that says "not modified" when nothing it could reuse was kept.
        const own = await new AppAnalysis({ sql: db.sql, store: objects, now: () => at }).run(PID, { ...only(fetchImpl), openapi: { ref: URL_, read: async () => ({ notModified: true }) } });
        expect(own.failed).toEqual([expect.objectContaining({ kind: "openapi", error: expect.stringContaining("answered 304") })]);
    });

    it("a new processor version processes the document again, without asking with validators of the old one", async () => {
        const { s, fetchImpl } = specServer();
        await analyse(fetchImpl);
        expect((await analyse(fetchImpl, 2)).processed).toEqual([`openapi ${URL_}`]);
        expect(s.asked[1]!["if-none-match"]).toBeUndefined();
        // From then on the same version reuses again.
        expect((await analyse(fetchImpl, 2)).processed).toEqual([]);
        expect(s.notModified).toBe(1);
    });
});

describe("the spec location hint", () => {
    const DOC = spec(["/api/orders"]);
    const request = (servesAt: string) => {
        const asked: string[] = [];
        return {
            asked,
            ctx: { get: async (url: string) => (asked.push(url), { ok: () => url === servesAt, text: async () => DOC }) } as never,
        };
    };

    it("is tried first on the app's origin, so a known spec takes one GET", async () => {
        const r = request("https://shop.test/api/v1/openapi.json");
        expect((await probeOpenApi(r.ctx, "https://shop.test", undefined, "https://shop.test/api/v1/openapi.json"))?.url).toBe("https://shop.test/api/v1/openapi.json");
        expect(r.asked).toEqual(["https://shop.test/api/v1/openapi.json"]);
    });

    it("never sends the request to another origin, and an explicit address still wins", async () => {
        const other = request("https://shop.test/openapi.json");
        await probeOpenApi(other.ctx, "https://shop.test", undefined, "https://elsewhere.test/openapi.json");
        expect(other.asked.some((u) => u.startsWith("https://elsewhere.test"))).toBe(false);
        expect(other.asked[0]).toBe("https://shop.test/openapi.json");
        const explicit = request("https://shop.test/spec.json");
        await probeOpenApi(explicit.ctx, "https://shop.test", "https://shop.test/spec.json", "https://shop.test/api/v1/openapi.json");
        expect(explicit.asked).toEqual(["https://shop.test/spec.json"]);
    });

    it("a hint that no longer answers falls back to the usual places", async () => {
        const r = request("https://shop.test/openapi.json");
        expect((await probeOpenApi(r.ctx, "https://shop.test", undefined, "https://shop.test/gone.json"))?.url).toBe("https://shop.test/openapi.json");
        expect(r.asked).toEqual(["https://shop.test/gone.json", "https://shop.test/openapi.json"]);
    });

    it("comes from the project's latest model", () => {
        expect(openApiHintOf({ getLatestAppModel: () => ({ openApi: { url: "https://shop.test/v3/api-docs" } }) as never }, PID)).toBe("https://shop.test/v3/api-docs");
        expect(openApiHintOf({ getLatestAppModel: () => null }, PID)).toBeUndefined();
    });
});
