/** Where probeOpenApi looks for an API document: the framework defaults, and under the API's base path before its origin. */
import { describe, expect, it } from "vitest";
import { probeOpenApi } from "../../../src/engine/api/openapi.js";

const DOC = JSON.stringify({ openapi: "3.0.0", info: { title: "t", version: "1" }, paths: { "/api/orders": { get: { responses: { 200: { description: "ok" } } } } } });
/** A request context that serves the document at one address only, and records every address asked. */
const serving = (at: string) => {
    const asked: string[] = [];
    return { asked, ctx: { get: async (url: string) => (asked.push(url), { ok: () => url === at, text: async () => DOC }) } as never };
};

describe("the OpenAPI document search", () => {
    it("finds the defaults of ASP.NET Core, NestJS and Quarkus", async () => {
        for (const path of ["/swagger/v1/swagger.json", "/api-json", "/q/openapi"]) {
            const r = serving(`https://h.test${path}`);
            expect((await probeOpenApi(r.ctx, "https://h.test"))?.url, path).toBe(`https://h.test${path}`);
        }
    });

    it("looks under the API's base path first, then at its origin", async () => {
        const under = serving("https://h.test/backend/openapi.json");
        expect((await probeOpenApi(under.ctx, "https://h.test/backend/"))?.url).toBe("https://h.test/backend/openapi.json");
        expect(under.asked).toEqual(["https://h.test/backend/openapi.json"]);
        const atOrigin = serving("https://h.test/openapi.json");
        expect((await probeOpenApi(atOrigin.ctx, "https://h.test/backend"))?.url).toBe("https://h.test/openapi.json");
        expect(atOrigin.asked.every((u) => u.startsWith("https://h.test/"))).toBe(true);
    });
});
