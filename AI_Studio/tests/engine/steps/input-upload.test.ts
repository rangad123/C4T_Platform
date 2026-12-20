/**
 * The input check's file-upload probe, really executed in Chromium against a local app: an .html upload served back as a web page
 * fails (high), one served as a download passes, a field whose accept list excludes .html but takes it is noted (low), a refused
 * upload passes, and without data changes nothing is uploaded at all.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { loadInputRuntime } from "../../../src/engine/inputs/checks.js";
import { formIsProbeable, generateInputSpecs, parseInputReason } from "../../../src/engine/inputs/specs.js";
import { bootstrap, type Platform } from "../../../src/platform/bootstrap.js";
import { buildServer } from "../../../src/platform/server.js";
import { Worker } from "../../../src/platform/worker.js";

const PORT = 5430;
const BASE = `http://127.0.0.1:${PORT}`;
const posts: Record<string, string[]> = {};
let downloads = 0;

const shell = (body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Files</title></head><body><h1>Files</h1>${body}</body></html>`;
const uploadForm = (action: string, extra = "", accept = "") =>
    `<form action="${action}" method="post" enctype="multipart/form-data">${extra}<input type="file" name="doc"${accept ? ` accept="${accept}"` : ""} required><button type="submit">Upload</button></form>`;

const PAGES: Record<string, string> = {
    "/html": uploadForm("/upload-html", '<input type="text" name="title" required>'),
    "/attach": uploadForm("/upload-attach"),
    "/accept": uploadForm("/upload-attach", "", "image/*"),
    "/refuse": uploadForm("/upload-refuse", "", ".png"),
    "/refuse-200": uploadForm("/upload-refuse-200", "", "image/*"),
    "/echo": uploadForm("/upload-echo", '<input type="email" name="email" required>'),
};

const app = http.createServer((req, res) => {
    const p = new URL(req.url ?? "/", BASE).pathname;
    const send = (status: number, body: string, headers: Record<string, string> = { "content-type": "text/html; charset=utf-8" }) => {
        res.writeHead(status, headers);
        res.end(body);
    };
    if (req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
            (posts[p] ??= []).push(body);
            if (p === "/upload-refuse") return send(415, shell("<p>Only PNG images.</p>"));
            // Refused the way many server-rendered forms do it: 200, the form again with an error.
            if (p === "/upload-refuse-200") return send(200, shell(`<p>Only images.</p>${PAGES["/refuse-200"]}`));
            const link = p === "/upload-html" || p === "/upload-echo" ? "/files/c4t-probe.html" : "/download/c4t-probe.html";
            // The e-mail the probe typed, echoed as a link before the uploaded file's.
            const echo = p === "/upload-echo" ? '<p>From <a href="mailto:c4t-probe@example.test">c4t-probe@example.test</a></p>' : "";
            send(200, shell(`${echo}<p>Uploaded <a href="${link}">c4t-probe.html</a></p>`));
        });
        return;
    }
    const stored = '<p data-c4t-upload-probe>c4t upload probe</p>';
    if (p === "/files/c4t-probe.html") return send(200, stored, { "content-type": "text/html; charset=utf-8" });
    if (p === "/download/c4t-probe.html") downloads++;
    if (p === "/download/c4t-probe.html") return send(200, stored, { "content-type": "text/html; charset=utf-8", "content-disposition": 'attachment; filename="c4t-probe.html"' });
    send(200, shell(PAGES[p] ?? "<p>ok</p>"));
});

let browser: Browser;
let platform: Platform;
let worker: Worker;
let server: Awaited<ReturnType<typeof buildServer>>;
let dataDir: string;

beforeAll(async () => {
    await new Promise<void>((r) => app.listen(PORT, "127.0.0.1", r));
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    browser = await chromium.launch();
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aitp-input-upload-"));
    platform = bootstrap(loadConfig({ DATA_DIR: dataDir, LLM_PROVIDER: "anthropic" }));
    server = await buildServer(platform);
    worker = new Worker(platform, 200);
    worker.start();
}, 60_000);
afterAll(async () => {
    await worker?.stop();
    await server?.close();
    platform?.db.close();
    await browser?.close();
    await new Promise((r) => app.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
});

/** The check's failure message on a page, or "" when it passes. */
async function check(p: string, mode: string): Promise<string> {
    const page = await browser.newPage();
    try {
        await page.goto(BASE + p);
        await loadInputRuntime().inputAssert(page, mode);
        return "";
    } catch (e) {
        return String((e as Error).message);
    } finally {
        await page.close();
    }
}

describe("file upload probe", () => {
    it("fails (high) when the uploaded .html file is served back from the site as a web page", async () => {
        const msg = await check("/html", "all");
        expect(msg).toContain("Input handling check failed:");
        expect(msg).toContain("- [high] In the form with the “title” field, an uploaded .html file is served back as a web page from your site (/files/c4t-probe.html), so an upload could run in visitors’ browsers. Serve uploads as downloads or from a separate domain.");
        expect(parseInputReason(msg)).toBe("high");
        // One upload of the harmless marker file, with the required text field filled; the text probes are stopped by the required file.
        expect(posts["/upload-html"]).toHaveLength(1);
        expect(posts["/upload-html"]![0]).toContain('filename="c4t-probe.html"');
        expect(posts["/upload-html"]![0]).toContain("<p data-c4t-upload-probe>c4t upload probe</p>");
        expect(posts["/upload-html"]![0]).not.toContain("<script");
    }, 120_000);

    it("finds the uploaded file's link also after a mailto: link with the probe's e-mail", async () => {
        const msg = await check("/echo", "all");
        expect(msg).toContain("an uploaded .html file is served back as a web page from your site (/files/c4t-probe.html)");
        expect(posts["/upload-echo"]).toHaveLength(1);
    }, 120_000);

    it("passes when the upload is served as a download", async () => {
        expect(await check("/attach", "all")).toBe("");
        expect(posts["/upload-attach"]).toHaveLength(1);
        // Read once for its headers, never opened in the browser.
        expect(downloads).toBe(1);
    }, 120_000);

    it("notes (low) a field that says it does not take .html but accepts one", async () => {
        const msg = await check("/accept", "all");
        expect(msg).toContain("- [low] In the form with the “doc” field, it accepted a file type the field says it does not take (an .html file; the field says “image/*”)");
        expect(msg).not.toContain("[high]");
    }, 120_000);

    it("passes when the app refuses the file, also with a 200 answer that shows an error", async () => {
        // Image fields also get the harmless SVG (owner decision 8, security-10): one .html and one .svg upload, both refused.
        expect(await check("/refuse", "all")).toBe("");
        expect(posts["/upload-refuse"]!.map((b) => /filename="([^"]+)"/.exec(b)?.[1])).toEqual(["c4t-probe.html", "c4t-image-probe.svg"]);
        expect(await check("/refuse-200", "all")).toBe("");
        expect(posts["/upload-refuse-200"]!.map((b) => /filename="([^"]+)"/.exec(b)?.[1])).toEqual(["c4t-probe.html", "c4t-image-probe.svg"]);
    }, 120_000);

    it("uploads nothing when data changes are off", async () => {
        const before = Object.values(posts).flat().length;
        for (const p of Object.keys(PAGES)) expect(await check(p, "safe")).toBe("");
        expect(Object.values(posts).flat().length).toBe(before);

        const file = { type: "file", name: "doc", required: true };
        const form = { purpose: "other", method: "post", fields: [file] } as never;
        expect(formIsProbeable(form, false)).toBe(false);
        expect(formIsProbeable(form, true)).toBe(true);
        const page = { url: `${BASE}/attach`, path: "/attach", title: "Files", type: "other", depth: 0, status: 200, headings: [], forms: [form], components: [], links: [], aria: "", text: "", apiCalls: [], revealed: [], consoleErrors: [] };
        const model = { origin: BASE, authentication: { loggedIn: false, required: false, mechanisms: [] }, pages: [page] } as never;
        expect(generateInputSpecs(model, { maxPages: 5, allowMutating: false })).toEqual([]);
        expect(generateInputSpecs(model, { maxPages: 5, allowMutating: true })[0]!.steps.at(-1)).toMatchObject({ check: "inputHandling", expected: "all" });
    }, 120_000);

    it("runs from the generated script and becomes a high finding", async () => {
        const call = async (method: "GET" | "POST", url: string, payload?: unknown) => {
            const res = await server.inject({ method, url, payload: payload as never });
            return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
        };
        const projectId = (await call("POST", "/api/projects", { name: "Uploads" })).body.id;
        const spec = { title: "Upload page", kind: "web", category: "Input handling", type: "input", priority: "medium", source: { origin: "input-check" }, steps: [{ action: "navigate", url: "/html" }, { action: "assert", check: "inputHandling", expected: "all" }] };
        const res = await call("POST", `/api/projects/${projectId}/specs`, { specs: [spec], baseUrl: BASE });
        expect(res.status).toBe(202);
        for (let i = 0; i < 600; i++) {
            const j = (await call("GET", `/api/test-generation/${res.body.jobId}`)).body;
            if (["COMPLETED", "PARTIALLY_COMPLETED", "FAILED"].includes(j.status)) break;
            await new Promise((r) => setTimeout(r, 500));
        }
        const [t] = (await call("GET", `/api/projects/${projectId}/tests`)).body as Array<{ validationStatus: string; validationReason: string; severity: { severity: string } }>;
        expect(t!.validationStatus).toBe("NEEDS_REVIEW");
        expect(t!.validationReason).toContain("an uploaded .html file is served back as a web page from your site");
        expect(t!.severity.severity).toBe("high");
    }, 300_000);
});
