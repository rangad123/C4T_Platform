/**
 * The per-endpoint limit keeps one case of each kind before a second of any kind, and says what it left out (AI_STUDIO.md P2-#2).
 * Pure: npx vitest run -c vitest.fast.config.ts tests/engine/api/api-case-cap-unit.test.ts
 */
import { describe, expect, it } from "vitest";
import { parseOpenApi } from "../../../src/engine/api/openapi.js";
import { generateApiSpecs } from "../../../src/engine/api/test-specs.js";

const DOC = {
    openapi: "3.1.0",
    info: { title: "Lists", version: "1" },
    paths: {
        "/api/lists/{id}/items": {
            post: {
                summary: "Add an item",
                security: [{ bearerAuth: [] }],
                parameters: [{ name: "id", in: "path", required: true, example: 1, schema: { type: "integer" } }],
                requestBody: {
                    content: { "application/json": { schema: { type: "object", required: ["name", "qty"], properties: { name: { type: "string" }, qty: { type: "integer" } } } } },
                },
                responses: { 201: { description: "Created" } },
            },
        },
    },
    components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } } },
};

describe("per-endpoint case limit", () => {
    const gen = generateApiSpecs(parseOpenApi(DOC as never, "http://lists.test/openapi.json").operations, { allowMutating: true, maxPerEndpoint: 6 });
    const ep = "POST /api/lists/{id}/items";

    it("keeps injection and not-found ahead of a second missing or wrong-type field", () => {
        expect(gen.specs.map((s) => s.title.slice(ep.length + 2))).toEqual([
            "succeeds with a valid request",
            "rejects requests without credentials",
            'handles injection payloads in "name" safely',
            'returns 4xx for an unknown "id"',
            'rejects a body missing required field "name"',
            'rejects an invalid type for "name"',
        ]);
    });

    it("reports the cases the limit left out", () => {
        expect(gen.capped).toEqual([
            {
                endpoint: ep,
                titles: ['handles boundary values for "name" without a server error', 'rejects a non-numeric "id"', 'rejects a body missing required field "qty"', 'rejects an invalid type for "qty"'],
            },
        ]);
    });
});
