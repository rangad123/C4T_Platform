/**
 * PF6, brief §8 "Responsiveness agent tests", the detection half: mobile horizontal overflow, broken navigation at mobile width, modal
 * overflow, image scaling, a layout breakpoint defect, and an application with no responsive defects. Plus the two infrastructure cases
 * the engine must never turn into findings: an app that does not answer, and a browser that will not start.
 *
 * Runs the real engine (`runResponsiveChecks`, src/engine/responsive) against a localhost fixture app (tests/fixtures/preflight/
 * responsive-app, one page per defect). Expected values come from the brief §4 (8 viewports, exact sizes, every finding fully described,
 * tested pages and viewports stated) and CONTRACT §7 (the responsive-report JSON; infrastructure goes in notTested, never in findings).
 * The pages are built so each defect exists only at the sizes named here; the expected sizes come from their CSS, not from a run.
 *
 * Launches Chromium, so under the browser lock:
 *   node scripts/with-lock.mjs browser -- npx vitest run tests/platform/preflight/preflight-e2e-responsive.test.ts
 * Fixture port 5871. No AI: the model double throws if called.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/config.js";
import { useChromium } from "../../../src/engine/discovery/browser.js";
import { runResponsiveChecks } from "../../../src/engine/responsive/index.js";

const PORT = 5871;
const BASE = `http://localhost:${PORT}`;
const APP = path.resolve(import.meta.dirname, "../../fixtures/preflight/responsive-app");
const SIZES: Record<string, [number, number]> = { "mobile-s": [320, 568], "mobile-m": [390, 844], "mobile-l": [430, 932], "tablet-p": [768, 1024], "tablet-l": [1024, 768], laptop: [1280, 800], "desktop-1440": [1440, 900], wide: [1920, 1080] };
const MOBILE = ["mobile-s", "mobile-m", "mobile-l"];
const LARGE = ["laptop", "desktop-1440", "wide"];
const SEVERITIES = ["critical", "high", "medium", "low"];

type Finding = { id: string; title: string; path: string; viewport: { id: string; width: number; height: number }; alsoAt?: Array<{ id: string; width: number; height: number }>; kind: string; observed: string; expected: string; actual: string; steps: string[]; evidence: string[]; severity: string; impact: string; confidence: string; remediation: string };
type Report = { version: 1; viewports: Array<{ id: string; width: number; height: number; isMobile: boolean; hasTouch: boolean }>; pages: Array<{ path: string; tested: string[]; notTested: Array<{ viewport: string; reason: string }> }>; findings: Finding[] };

const app = http.createServer((req, res) => {
    const p = (req.url ?? "/").split("?")[0]!.replace(/^\/+/, "") || "clean";
    const file = path.join(APP, p.endsWith(".svg") ? p : `${p}.html`);
    if (!file.startsWith(APP) || !fs.existsSync(file)) return (res.writeHead(404, { "content-type": "text/html" }), res.end("<!doctype html><title>Not found</title><h1>Not found</h1>"));
    res.writeHead(200, { "content-type": file.endsWith(".svg") ? "image/svg+xml" : "text/html" });
    res.end(fs.readFileSync(file));
});
const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "pf6-responsive-"));
const noAi = new Proxy({}, { get: (_t, k) => (k === "modelName" ? "none" : k === "usage" ? { inputTokens: 0, outputTokens: 0 } : () => Promise.reject(new Error("PF6: the responsive checks must not call the AI model"))) });
const events: Array<{ kind: string; message: string }> = [];
const ctx = () => ({ config: loadConfig({ DATA_DIR: tmp } as never), llm: noAi, emit: (e: { kind: string; message: string }) => void events.push(e), signal: new AbortController().signal }) as never;

async function check(paths: string[], o: { baseUrl?: string } = {}) {
    const saved: Array<{ kind: string; name: string; content: string }> = [];
    const shots: string[] = [];
    const returned = (await runResponsiveChecks(ctx(), {
        baseUrl: o.baseUrl ?? BASE,
        paths,
        headless: true,
        sink: {
            saveTextArtifact: async (kind: string, name: string, content: string) => void saved.push({ kind, name, content }),
            saveImageArtifact: async (_k: "screenshot", name: string) => (shots.push(name), name),
        },
    })) as unknown as Report;
    const artifact = saved.find((s) => s.kind === "responsive-report");
    expect(artifact, "the report is saved as a responsive-report artifact").toBeTruthy();
    const report = JSON.parse(artifact!.content) as Report;
    expect(report).toEqual(JSON.parse(JSON.stringify(returned)));
    return { report, shots };
}
const at = (r: Report, p: string, kinds: string[]) => r.findings.filter((f) => f.path === p && kinds.includes(f.kind));
/** Every size a defect was seen at: its own (smallest) viewport and the others where the same defect showed. */
const sizesOf = (fs_: Finding[]) => [...new Set(fs_.flatMap((f) => [f.viewport, ...(f.alsoAt ?? [])].map((v) => v.id)))].sort();
/** For a failure message: what the engine did find on that page. */
const seen = (r: Report, p: string) => JSON.stringify(r.findings.filter((f) => f.path === p).map((f) => [f.kind, sizesOf([f]).join(",")]));

/** Brief §4E: every finding says what, where, at what size, expected vs actual, how to reproduce, evidence, severity, impact, confidence, fix. */
function wellFormed(f: Finding, shots: string[]) {
    for (const v of f.alsoAt ?? []) expect(SIZES[v.id], v.id).toEqual([v.width, v.height]);
    for (const k of ["id", "title", "path", "observed", "expected", "actual", "impact", "remediation"] as const) expect(String(f[k] ?? "").trim(), `${f.kind} ${k}`).not.toBe("");
    expect(SIZES[f.viewport.id], f.viewport.id).toEqual([f.viewport.width, f.viewport.height]);
    expect(f.steps.length).toBeGreaterThan(0);
    expect(f.steps.join(" ")).toMatch(new RegExp(`${f.viewport.width}`));
    expect(f.evidence.length).toBeGreaterThan(0);
    for (const e of f.evidence) expect(shots, `${f.id}: evidence ${e} was saved`).toContain(e);
    expect(SEVERITIES).toContain(f.severity);
    expect(["high", "medium", "low"]).toContain(f.confidence);
}

let all: { report: Report; shots: string[] };
beforeAll(async () => {
    await new Promise<void>((r) => app.listen(PORT, "localhost", r));
    all = await check(["/clean", "/overflow", "/nav", "/modal", "/modal-onload", "/image", "/breakpoint"]);
}, 600_000);
afterAll(async () => {
    await new Promise((r) => app.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
});

describe("coverage is stated, at real sizes", () => {
    it("tests the brief's eight viewports at their exact sizes, phones and tablets with touch", () => {
        const v = Object.fromEntries(all.report.viewports.map((x) => [x.id, x]));
        for (const [id, [w, h]] of Object.entries(SIZES)) expect([id, v[id]?.width, v[id]?.height]).toEqual([id, w, h]);
        for (const id of MOBILE) expect([id, v[id]!.isMobile, v[id]!.hasTouch]).toEqual([id, true, true]);
        for (const id of LARGE) expect([id, v[id]!.isMobile]).toEqual([id, false]);
    });

    it("says, page by page, which viewports really ran", () => {
        for (const p of ["/clean", "/overflow", "/nav", "/modal", "/modal-onload", "/image", "/breakpoint"]) {
            const page = all.report.pages.find((x) => x.path === p);
            expect(page, p).toBeTruthy();
            expect([...page!.tested].sort()).toEqual(Object.keys(SIZES).sort());
            expect(page!.notTested).toEqual([]);
        }
    });

    it("every finding is fully described, at the size it was seen, with its screenshot saved", () => {
        expect(all.report.findings.length).toBeGreaterThan(0);
        for (const f of all.report.findings) wellFormed(f, all.shots);
    });
});

describe("responsive defects", () => {
    it("mobile horizontal overflow: found on phones, where the 600 px banner sticks out, and not on laptops", () => {
        const f = at(all.report, "/overflow", ["overflow-x", "offscreen"]);
        expect(sizesOf(f), seen(all.report, "/overflow")).toEqual(expect.arrayContaining(MOBILE));
        for (const id of [...LARGE, "tablet-p", "tablet-l"]) expect(sizesOf(f)).not.toContain(id);
    });

    it("broken navigation at mobile width: the menu button that opens nothing is found on phones, not on desktops", () => {
        const f = at(all.report, "/nav", ["nav-broken"]);
        // Interactions are tried at a representative phone size (brief §4C), so at least one phone, not every one.
        expect(sizesOf(f).some((id) => MOBILE.includes(id)), seen(all.report, "/nav")).toBe(true);
        for (const id of LARGE) expect(sizesOf(f)).not.toContain(id);
    });

    it("modal overflow: the 720 px dialog its button opens is cut off on phones, and fits on desktops", () => {
        const f = at(all.report, "/modal", ["modal-overflow"]);
        // Interactions are tried at a representative phone size (brief §4C), so at least one phone, not every one.
        expect(sizesOf(f).some((id) => MOBILE.includes(id)), seen(all.report, "/modal")).toBe(true);
        for (const id of LARGE) expect(sizesOf(f)).not.toContain(id);
    });

    it("modal overflow, open on arrival: a 720 px dialog shown with the page is cut off on phones too", () => {
        const f = at(all.report, "/modal-onload", ["modal-overflow"]);
        expect(sizesOf(f).some((id) => MOBILE.includes(id)), seen(all.report, "/modal-onload")).toBe(true);
        for (const id of LARGE) expect(sizesOf(f)).not.toContain(id);
        // One cause, one finding: the modal's backdrop covering the page is by design, not a "fixed box covers the page" finding too.
        expect(at(all.report, "/modal-onload", ["fixed-covers"])).toEqual([]);
    });

    it("image scaling: the squashed picture is found up to 600 px wide, and not where it keeps its shape", () => {
        const f = at(all.report, "/image", ["image-scaling", "media-overflow"]);
        expect(sizesOf(f), seen(all.report, "/image")).toEqual(expect.arrayContaining(MOBILE));
        for (const id of ["tablet-p", "tablet-l", ...LARGE]) expect(sizesOf(f)).not.toContain(id);
    });

    it("layout breakpoint defect: the columns break between 700 and 1100 px (tablets), not on phones or wide screens", () => {
        const f = at(all.report, "/breakpoint", ["breakpoint-transition", "overflow-x", "offscreen", "overlap"]);
        expect(sizesOf(f), seen(all.report, "/breakpoint")).toEqual(expect.arrayContaining(["tablet-p", "tablet-l"]));
        for (const id of [...MOBILE, ...LARGE]) expect(sizesOf(f)).not.toContain(id);
    });

    it("an application with no responsive defects: no findings at any size, and still a screenshot per size", () => {
        expect(all.report.findings.filter((f) => f.path === "/clean")).toEqual([]);
        expect(all.shots.length).toBeGreaterThanOrEqual(Object.keys(SIZES).length);
    });
});

describe("infrastructure is never a finding", () => {
    it("an app that does not answer: every size not tested, with a reason, and no findings", async () => {
        const { report } = await check(["/"], { baseUrl: "http://localhost:5872" });
        expect(report.findings).toEqual([]);
        const page = report.pages.find((p) => p.path === "/")!;
        expect(page.tested).toEqual([]);
        expect(page.notTested.map((n) => n.viewport).sort()).toEqual(Object.keys(SIZES).sort());
        for (const n of page.notTested) expect(n.reason.trim()).not.toBe("");
    }, 300_000);

    it("a browser that will not start: nothing tested, the reason kept, no findings, and the engine does not throw", async () => {
        const exe = path.join(tmp, "chrome-crash");
        fs.writeFileSync(exe, '#!/bin/sh\necho "pf6: browser crashed on start" >&2\nexit 1\n');
        fs.chmodSync(exe, 0o755);
        useChromium({ executablePath: exe });
        try {
            const { report } = await check(["/clean"]);
            expect(report.findings).toEqual([]);
            const page = report.pages.find((p) => p.path === "/clean")!;
            expect(page.tested).toEqual([]);
            expect(page.notTested.length).toBeGreaterThan(0);
            for (const n of page.notTested) expect(n.reason.trim()).not.toBe("");
        } finally {
            useChromium({});
        }
    }, 300_000);
});
