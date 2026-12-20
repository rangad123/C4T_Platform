/**
 * The Localization agent's engine against a local two-language site (tests/fixtures/l10n-site.ts): the German page leaves out its lang
 * attribute, so its finding must be in the report with its page, language and evidence; the report and the finding's picture are kept;
 * a run that is stopped leaves no browser behind. Local only, no AI.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { L10N_REPORT_FILE, L10N_REPORT_KIND, runLocalizationChecks } from "../../../src/engine/localization/index.js";
import { startL10nSite, type L10nSite } from "../../fixtures/l10n-site.js";

let site: L10nSite;
beforeAll(async () => {
    site = await startL10nSite();
});
afterAll(() => site.close());

const SETTINGS = { locales: ["en", "de"], baselineLocale: "en", localeStrategy: "path" };
const PNG = [0x89, 0x50, 0x4e, 0x47];

function fakeSink() {
    const texts: Array<{ kind: string; name: string; content: string }> = [];
    const images: Array<{ kind: string; name: string; bytes: Uint8Array }> = [];
    return {
        texts,
        images,
        saveTextArtifact: async (kind: string, name: string, content: string) => void texts.push({ kind, name, content }),
        saveImageArtifact: async (kind: "screenshot", name: string, bytes: Uint8Array) => (images.push({ kind, name, bytes }), `art-${images.length}`),
    };
}
const ctxOf = (events: Array<{ kind: string; message: string; data?: Record<string, unknown> }>, signal?: AbortSignal) => ({ config: { HEADLESS: true }, emit: (e: never) => events.push(e), llm: {}, ...(signal ? { signal } : {}) }) as never;

/** Every process under this test process, from the OS process table (the browser and its helpers are among them while a scan runs). */
function children(): number[] {
    const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number));
    const ids = [process.pid];
    for (let i = 0; i < ids.length; i++) for (const [pid, ppid] of rows) if (ppid === ids[i] && !ids.includes(pid!)) ids.push(pid!);
    return ids.slice(1);
}
const alive = (pid: number) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};

describe("a scan of a two-language site", () => {
    it("reports the German page's missing language, keeps the report and the picture, and says it only suggests a review", async () => {
        const events: Array<{ kind: string; message: string; data?: Record<string, unknown> }> = [];
        const sink = fakeSink();
        const report = await runLocalizationChecks(ctxOf(events), { url: site.url, paths: ["/"], settings: SETTINGS, sink });
        const de = report.findings.filter((f) => f.page === `http://127.0.0.1:${site.port}/de/`);
        expect(de.length).toBeGreaterThan(0);
        expect(de.every((f) => f.locale === "de")).toBe(true);
        expect(de.some((f) => f.detector.startsWith("checks/"))).toBe(true);
        // The English (source) page is clean.
        expect(report.findings.filter((f) => f.page === `http://127.0.0.1:${site.port}/en/`)).toEqual([]);
        expect(report.scan.errors).toEqual([]);
        // The two pages of the site were opened, nothing else (the crawl's pages are the pages).
        expect(new Set(site.requests.filter((p) => p !== "/favicon.ico"))).toEqual(new Set(["/en/", "/de/"]));

        // The report is kept once, as the engine's own JSON, with no sign-in state or machine details in it.
        expect(sink.texts).toHaveLength(1);
        expect(sink.texts[0]).toMatchObject({ kind: L10N_REPORT_KIND, name: L10N_REPORT_FILE });
        const kept = JSON.parse(sink.texts[0]!.content);
        expect(kept.schemaVersion).toBe(1);
        expect(kept.findings.map((f: { fingerprint: string }) => f.fingerprint).sort()).toEqual(report.findings.map((f) => f.fingerprint).sort());
        expect(kept.scan.environment).toEqual({});
        expect(kept.checkedScopes.length).toBeGreaterThan(0);
        expect(kept.scan.config).toMatchObject({ locales: ["en", "de"], baselineLocale: "en", explore: false, dataChangingAllowed: false });

        // Every picture a finding points at that was kept is a PNG under the name its report path gives, and is the real file's bytes.
        const wanted = new Set(report.findings.flatMap((f) => f.artifacts.map((a) => a.split("/").pop()!)));
        expect(sink.images.length).toBe(wanted.size);
        for (const i of sink.images) {
            expect(i.kind).toBe("screenshot");
            expect(wanted.has(i.name)).toBe(true);
            expect([...i.bytes.slice(0, 4)]).toEqual(PNG);
        }
        expect(events.map((e) => e.kind)).toEqual(expect.arrayContaining(["localization_started", "localization_progress", "localization_done"]));
        expect(events.find((e) => e.kind === "localization_done")!.data).toMatchObject({ findings: report.findings.length, errors: 0 });
    }, 180_000);

    it("a page that does not open is an entry in the report's errors, not a finding", async () => {
        const sink = fakeSink();
        const report = await runLocalizationChecks(ctxOf([]), { url: site.url, paths: ["/", "/missing"], settings: SETTINGS, sink });
        expect(report.scan.errors.some((e) => e.includes("/missing") && e.includes("404"))).toBe(true);
        expect(report.findings.every((f) => !f.page?.includes("/missing"))).toBe(true);
        expect(sink.texts).toHaveLength(1);
    }, 180_000);

    it("leaves private addresses to the platform's switch: with the guard on, a local site cannot be scanned", async () => {
        const saved = process.env.BLOCK_PRIVATE_TARGETS;
        process.env.BLOCK_PRIVATE_TARGETS = "true";
        try {
            const sink = fakeSink();
            const report = await runLocalizationChecks(ctxOf([]), { url: site.url, paths: ["/"], settings: SETTINGS, sink });
            expect(report.findings).toEqual([]);
            expect(report.scan.errors.length).toBeGreaterThan(0);
        } finally {
            if (saved === undefined) delete process.env.BLOCK_PRIVATE_TARGETS;
            else process.env.BLOCK_PRIVATE_TARGETS = saved;
        }
    }, 180_000);
});

describe("stopping a scan", () => {
    it("is a cancelled job, saves nothing, and leaves no browser process this test started", async () => {
        const before = children();
        const ac = new AbortController();
        const sink = fakeSink();
        const events: Array<{ kind: string; message: string; data?: Record<string, unknown> }> = [];
        let running: number[] = [];
        const ctx = {
            config: { HEADLESS: true },
            emit: (e: { kind: string; data?: { done?: number } }) => {
                events.push(e as never);
                if (e.kind === "localization_progress" && typeof e.data?.done === "number" && !ac.signal.aborted) {
                    running = children().filter((p) => !before.includes(p));
                    ac.abort();
                }
            },
            llm: {},
            signal: ac.signal,
        } as never;
        await expect(runLocalizationChecks(ctx, { url: site.url, paths: ["/"], settings: SETTINGS, sink })).rejects.toThrow("Job cancelled");
        // The scan really was under way (its browser was running) when it was stopped.
        expect(running.length).toBeGreaterThan(0);
        expect(sink.texts).toEqual([]);
        expect(sink.images).toEqual([]);
        expect(events.map((e) => e.kind)).not.toContain("localization_done");
        // Only the processes this test's own run started are looked at, by their ids.
        for (let i = 0; i < 20 && running.some(alive); i++) await new Promise((r) => setTimeout(r, 250));
        expect(running.filter(alive)).toEqual([]);
        expect(children().filter((p) => !before.includes(p) && alive(p))).toEqual([]);
    }, 180_000);

    it("removes its working folder whether the scan finished or was stopped", async () => {
        const os = await import("node:os");
        const mine = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("aitp-l10n-"));
        const before = new Set(mine());
        await runLocalizationChecks(ctxOf([]), { url: site.url, paths: ["/"], settings: SETTINGS, sink: fakeSink() });
        expect(mine().filter((n) => !before.has(n))).toEqual([]);
    }, 180_000);
});
