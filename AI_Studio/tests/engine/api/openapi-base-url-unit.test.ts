/** Where an API document says its endpoints live: server variables and a Swagger 2 basePath with no host. */
import { describe, expect, it } from "vitest";
import { parseOpenApi } from "../../../src/engine/api/openapi.js";

const paths = { "/users": { get: { responses: { 200: { description: "ok" } } } } };
const where = (spec: object, at: string) => parseOpenApi({ paths, ...spec }, at).operations.map((o) => o.origin + o.path);

describe("the API address of a document", () => {
    it("uses the default of each server variable", () => {
        expect(where({ openapi: "3.0.0", servers: [{ url: "https://{env}.h.test/v1", variables: { env: { default: "api" } } }] }, "https://h.test/openapi.json")).toEqual(["https://api.h.test/v1/users"]);
        expect(where({ openapi: "3.0.0", servers: [{ url: "https://h.test/{version}", variables: { version: { default: "v2" } } }] }, "https://h.test/openapi.json")).toEqual(["https://h.test/v2/users"]);
    });

    it("puts a Swagger 2 basePath on the host that served the document when it names no host", () => {
        expect(where({ swagger: "2.0", basePath: "/api/v1" }, "https://h.test/swagger.json")).toEqual(["https://h.test/api/v1/users"]);
    });
});
