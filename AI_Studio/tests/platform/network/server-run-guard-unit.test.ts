/**
 * A test run on the platform itself, with BLOCK_PRIVATE_TARGETS=true: the run's requests go through the platform's address guard
 * (engine/discovery/guard-proxy.ts), as the platform's own browsers and a runner that refuses private addresses already do. The step check
 * in a generated script judges only the address a step names, so a redirect hop or a page's own request to a private address would
 * otherwise be followed. No browser: the script uses Playwright's API client only, which takes the same proxy as the browser.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { runScripts } from "../../../src/engine/validation/runner.js";

// A service on this machine's loopback: private to the server, the kind of address a test must not reach with private targets blocked.
let hits = 0;
const inside = http.createServer((_req, res) => {
    hits++;
    res.end("inside");
});
let url = "";
beforeAll(async () => {
    await new Promise<void>((done) => inside.listen(0, "127.0.0.1", done));
    url = `http://127.0.0.1:${(inside.address() as AddressInfo).port}/meta-data`;
});
afterAll(() => new Promise<void>((done) => inside.close(() => done())));

const BLOCK = process.env.BLOCK_PRIVATE_TARGETS;
afterEach(() => {
    if (BLOCK === undefined) delete process.env.BLOCK_PRIVATE_TARGETS;
    else process.env.BLOCK_PRIVATE_TARGETS = BLOCK;
    hits = 0;
});

const run = async () => {
    const content = `import { test, expect } from "@playwright/test";
test("asks the service on the server's network", async ({ request }) => {
    const r = await request.get(${JSON.stringify(url)}, { maxRedirects: 0 });
    expect(\`\${r.status()} \${await r.text()}\`).toBe("200 inside");
});
`;
    const [r] = await runScripts(loadConfig({}).scratchDir, [{ testId: "API-901", filename: "API-901.spec.ts", content }], { baseUrl: "https://app.example/", headless: true }, { workers: 1 });
    return r!;
};

describe("a test run on the platform with private targets blocked", () => {
    it("never reaches a private address, whatever the script asks for", async () => {
        process.env.BLOCK_PRIVATE_TARGETS = "true";
        const r = await run();
        expect(hits).toBe(0);
        expect(r.status).toBe("failed");
        // The guard's own answer: refused before anything was sent on.
        expect(r.error ?? "").toContain("403");
    }, 120_000);

    it("is unchanged with private targets allowed", async () => {
        delete process.env.BLOCK_PRIVATE_TARGETS;
        const r = await run();
        expect(r.status, r.error).toBe("passed");
        expect(hits).toBe(1);
    }, 120_000);
});
