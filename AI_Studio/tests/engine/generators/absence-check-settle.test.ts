/**
 * r4-flaky-2: a check that something is absent (notText, hidden, a count of 0) passes the moment it first looks. Right after a click that
 * saves, the next page has committed but its own request (a single-page app's data, a slow network) has not answered yet: the check saw
 * an empty page and passed, so the bug that page then shows was missed on a slow run and found on a fast one. The page now settles first
 * (load, then a quiet network, at most 5 s), as the health and accessibility checks already do.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderWithAdapter } from "../../../src/engine/frameworks/index.js";
import { TestSpecSchema, type TestSpec } from "../../../src/engine/spec/schema.js";
import { runScripts, type RunEnv } from "../../../src/engine/validation/runner.js";

const PORT = 9846;
const BASE = `http://127.0.0.1:${PORT}`;
const html = (body: string) => `<!doctype html><html lang="en"><head><title>Shop</title></head><body><main>${body}</main></body></html>`;
// The saved page asks for its numbers at once; they answer after 1.5 s with the bug ("NaN") and the stored markup kept as markup.
const SAVED = html(`<h1>Saved</h1><p id="out">Loading</p><script>fetch("/api/saved").then((r) => r.text()).then((t) => { document.getElementById("out").innerHTML = t; });</script>`);

const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", BASE);
    if (u.pathname === "/save" && req.method === "POST") {
        res.writeHead(303, { location: "/saved" });
        return void res.end();
    }
    if (u.pathname === "/api/saved") {
        setTimeout(() => {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end('Total: NaN <i data-probe="1" onmouseover="void 0">probe</i>');
        }, 1500);
        return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(u.pathname === "/saved" ? SAVED : html(`<form action="/save" method="POST"><button>Save</button></form>`));
});

const spec = (testId: string, checks: unknown[]): TestSpec =>
    TestSpecSchema.parse({ testId, kind: "web", title: "Save", steps: [{ action: "navigate", url: "/" }, { action: "click", locator: { by: "role", role: "button", value: "Save" } }, ...checks] });
const env: RunEnv = { baseUrl: BASE, headless: true };
let scratch: string;

beforeAll(async () => {
    fs.mkdirSync(path.join(process.cwd(), ".validation"), { recursive: true });
    scratch = fs.mkdtempSync(path.join(process.cwd(), ".validation", "k-absence-"));
    await new Promise<void>((r) => server.listen(PORT, "127.0.0.1", r));
});
afterAll(async () => {
    await new Promise((r) => server.close(r));
    fs.rmSync(scratch, { recursive: true, force: true });
});

describe("absence checks wait for the page to settle", () => {
    it("finds what the page shows once its own request answers", async () => {
        const tests = [
            spec("ABS-001", [{ action: "assert", check: "notText", locator: { by: "css", value: "body" }, expected: "NaN", source: "expected:1" }]),
            // The stored-markup check's own shape (security/functional.ts storedInjectionSpec): a short pause, then a count of 0.
            spec("ABS-002", [{ action: "wait", ms: 500 }, { action: "assert", check: "count", locator: { by: "css", value: "[data-probe][onmouseover]" }, expected: 0, source: "expected:1" }]),
            spec("ABS-003", [{ action: "assert", check: "hidden", expected: "NaN", source: "expected:1" }]),
        ];
        const runs = await runScripts(
            scratch,
            tests.map((t) => {
                const r = renderWithAdapter(t, "playwright", { baseUrl: BASE });
                return { testId: t.testId, filename: r.filename, content: r.content, framework: "playwright" };
            }),
            env,
            { workers: 3 },
        );
        expect(runs.map((r) => [r.testId, r.status])).toEqual([
            ["ABS-001", "failed"],
            ["ABS-002", "failed"],
            ["ABS-003", "failed"],
        ]);
    }, 120_000);
});
