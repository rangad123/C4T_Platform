/**
 * The command line's view of a project (round 9). A stand-in API client or platform on a port, no real platform and no browser.
 *  - pipelines-1: the test cases `ai-test run --analyze` writes are not run (docs/features/integrations/ci.md), so a run whose only tests
 *    are those cases says so, not "Mobile tests need an emulator", which sent a web team looking for a phone problem.
 *  - pipelines-2: `--project <name>` of an archived project finds it: the run is refused with the platform's own sentence (archived, who
 *    restores it), not "A project named … already exists" from trying to make a second one, and its tests can still be exported.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCli } from "../../src/cli/args.js";
import type { ApiClient } from "../../src/cli/client.js";
import { exportCommand } from "../../src/cli/export.js";
import { collectTests, nothingRan } from "../../src/cli/model.js";
import { runCommand } from "../../src/cli/run.js";
import { PROJECT_ARCHIVED } from "../../src/platform/projects/folders.js";

const written = { id: "t1", testId: "WEB-001", title: "Checkout", suite: "Web", kind: "web", type: "functional", priority: "high", validationStatus: "PENDING", validationReason: null, severity: null, attempts: 0 };

function client(madeHere: string[]): ApiClient {
    const routes: Record<string, unknown> = {
        "GET /projects/p1/tests": [written],
        "GET /projects/p1/tests?jobId=j1": madeHere.map((id) => ({ id })),
        "GET /projects/p1/runs/j1": { heldBack: [] },
    };
    return {
        json: async (method, path) => {
            const key = `${method} ${path}`;
            if (!(key in routes)) throw new Error(`unexpected call ${key}`);
            return routes[key] as never;
        },
        bytes: async () => Buffer.alloc(0),
    };
}

describe("an analysis whose test cases were written and not run", () => {
    it("says the analysis wrote them and did not run them", async () => {
        const tests = await collectTests(client(["t1"]), "p1", { files: false, jobId: "j1" });
        expect(tests[0]).toMatchObject({ outcome: "not_run", reason: expect.stringContaining("Written by this analysis and not run") });
        const none = nothingRan(tests);
        expect(none).toContain("Written by this analysis and not run");
        expect(none).not.toContain("emulator");
    });

    it("an older test this run did not touch is still just not run in this run", async () => {
        const tests = await collectTests(client([]), "p1", { files: false, jobId: "j1" });
        expect(tests[0]).toMatchObject({ outcome: "not_run", reason: "Not run in this run." });
    });
});

let close: (() => void) | undefined;
afterEach(() => close?.());

/** A platform whose only project, "Shop", is archived: the list leaves it out unless asked to include archived ones, as server.ts does. */
async function archivedShop() {
    const seen: string[] = [];
    const shop = { id: "p1", name: "Shop", archived_at: "2026-12-01T00:00:00.000Z" };
    const routes: Record<string, [number, unknown]> = {
        "GET /api/projects": [200, []],
        "GET /api/projects?archived=include": [200, [shop]],
        "POST /api/projects": [409, { error: "A project named “Shop” already exists in this organisation. Choose another name." }],
        "POST /api/projects/p1/validation": [409, { error: PROJECT_ARCHIVED }],
        "GET /api/projects/p1/specs": [200, { specs: [{ testId: "WEB-001", title: "Checkout" }] }],
    };
    const server = http.createServer((req, res) => {
        const key = `${req.method} ${req.url}`;
        seen.push(key);
        req.resume();
        const [code, body] = routes[key] ?? [404, { error: "Not found" }];
        res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    close = () => server.close();
    return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen };
}

const io = { env: {}, out: () => undefined, err: () => undefined };

describe("a project that is archived", () => {
    it("a run says the project is archived, and no second project of that name is tried", async () => {
        const p = await archivedShop();
        const parsed = parseCli(["run", "--server", p.url, "--project", "Shop"]);
        if (parsed.command !== "run") throw new Error("not a run");
        await expect(runCommand(parsed.args, io)).rejects.toThrow(PROJECT_ARCHIVED);
        expect(p.seen).not.toContain("POST /api/projects");
    });

    it("its tests can still be exported", async () => {
        const p = await archivedShop();
        const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cli-r9-")), "tests.json");
        const parsed = parseCli(["export", "--server", p.url, "--project", "Shop", "--out", out]);
        if (parsed.command !== "export") throw new Error("not an export");
        expect(await exportCommand(parsed.args, io)).toBe(0);
        expect(JSON.parse(fs.readFileSync(out, "utf8")).specs).toHaveLength(1);
        fs.rmSync(path.dirname(out), { recursive: true, force: true });
    });
});
