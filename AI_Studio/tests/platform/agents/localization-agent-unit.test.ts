/**
 * The Localization agent on the server side, without a browser: its catalogue entry (rule-based, one switch, web only), the settings it
 * keeps and how they are refused in words, what a run of it turns on, what preflight asks of it, and how the engine's configuration is built
 * from a job (nothing from a person's own configuration; private addresses only when the platform allows them).
 */
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, resolveConfig, runScan } from "@l10n/report";
import { L10N_REPORT_KIND, allowPrivateFor, doneEvent, localizationConfig, localizationPaths, maskedReport, reportJson, runLocalizationChecks, withoutScreenReaderText } from "../../../src/engine/localization/index.js";
import { BASELINE_NOT_CHOSEN, NEEDS_TWO_LOCALES, checkLocalizationSettings, type LocalizationSettings } from "../../../src/engine/localization/settings.js";
import { AGENT_REQUIREMENTS } from "../../../src/platform/preflight/requirements.js";
import { DEFAULT_JOB_OPTIONS } from "../../../src/platform/repo.js";
import { agentById, agentRunOptions, agentSettingKeys, agentsMatching, applyAgentChoice, parseAgentSettings, switchesFor, switchNeedsAgent, TESTING_AGENTS } from "../../../src/platform/testing-agents/agents.js";
import { ruleBasedRun, runsWithoutAi } from "../../../src/platform/testing-agents/rule-based.js";
import { modelFor } from "../../fixtures/checks-app.js";

const GOOD = { locales: ["en", "de-DE"], baselineLocale: "en", localeStrategy: "path" };

describe("the catalogue entry", () => {
    const a = agentById("localization")!;

    it("is a web agent that needs no AI model and turns on one switch", () => {
        expect(a).toMatchObject({ name: "Localization Testing Agent", available: true, platforms: ["web"], turnsOn: ["localizationChecks"], allows: [] });
        expect(a.checks.length).toBeGreaterThan(0);
        expect(TESTING_AGENTS.map((x) => x.id)).toContain("localization");
        expect(ruleBasedRun("localization")).toBe(true);
        expect(runsWithoutAi("localization", ["web"])).toBe(true);
        // A phone run still needs a model, as for every rule-based agent.
        expect(runsWithoutAi("localization", ["mobile"])).toBe(false);
        const ai = AGENT_REQUIREMENTS.localization.find((r) => r.id === "ai.provider")!;
        expect(ai.level).toBe("conditional");
    });

    it("wording: whole plain sentences, findings called something to review, no exclamation marks", () => {
        const text = [a.summary, a.description, ...a.checks, ...a.needs].join(" ");
        expect(text).not.toMatch(/!/);
        expect(a.description).toMatch(/something to review/);
        expect(a.summary).toMatch(/\.$/);
    });

    it("its switch is on only when the agent is chosen, and asking for it without the agent is refused naming it", () => {
        expect(switchesFor(["localization"]).localizationChecks).toBe("on");
        expect(switchesFor(["accessibility"]).localizationChecks).toBe("off");
        expect(applyAgentChoice({ ...DEFAULT_JOB_OPTIONS }, {}, ["localization"])).toMatchObject({ localizationChecks: true, functionalTests: false, accessibility: false });
        expect(applyAgentChoice({ ...DEFAULT_JOB_OPTIONS }, {}, ["accessibility"]).localizationChecks).toBeUndefined();
        expect(() => applyAgentChoice({ ...DEFAULT_JOB_OPTIONS }, { localizationChecks: true }, ["accessibility"])).toThrow(switchNeedsAgent("localizationChecks"));
        expect(switchNeedsAgent("localizationChecks")).toMatch(/Localization Testing Agent/);
    });

    it("a run of the agent crawls and checks: no test plan, its own switch only, the settings it was given kept", () => {
        const o = agentRunOptions("localization", { ...DEFAULT_JOB_OPTIONS, localizationSettings: GOOD as never }, {});
        expect(o).toMatchObject({ agentId: "localization", localizationChecks: true, functionalTests: false, accessibility: false, healthChecks: false, securityChecks: false, localizationSettings: GOOD });
        expect(o.planOnly).toBeUndefined();
        expect(o.variants).toBeUndefined();
    });

    it("an older project matches it only when its last exploration asked for the checks", () => {
        expect(agentsMatching({ localizationChecks: true }, ["web"])).toContain("localization");
        expect(agentsMatching({}, ["web"])).not.toContain("localization");
        expect(agentsMatching({ localizationChecks: true }, ["android"])).not.toContain("localization");
    });
});

describe("the settings", () => {
    it("are saved for this agent only, with the strategy defaulting to path", () => {
        expect(agentSettingKeys("localization")).toContain("localizationSettings");
        expect(agentSettingKeys("accessibility")).not.toContain("localizationSettings");
        expect(parseAgentSettings("localization", { localizationSettings: { locales: ["en", "fr"], baselineLocale: "en" } }).localizationSettings).toEqual({ locales: ["en", "fr"], baselineLocale: "en", localeStrategy: "path" });
        expect(() => parseAgentSettings("accessibility", { localizationSettings: GOOD })).toThrow(/no setting "localizationSettings"/);
    });

    it("refuse fewer than two languages and a source that is not among them, in plain sentences", () => {
        expect(checkLocalizationSettings({ locales: ["en"], baselineLocale: "en" })).toEqual({ ok: false, problem: NEEDS_TWO_LOCALES });
        expect(checkLocalizationSettings(undefined)).toEqual({ ok: false, problem: NEEDS_TWO_LOCALES });
        expect(checkLocalizationSettings({ locales: ["en", "de"], baselineLocale: "fr" })).toEqual({ ok: false, problem: BASELINE_NOT_CHOSEN });
        expect(checkLocalizationSettings({ locales: ["en", "EN"], baselineLocale: "en" })).toMatchObject({ ok: false, problem: "Each language can be chosen once." });
        expect(checkLocalizationSettings({ locales: ["en", "not a tag"], baselineLocale: "en" })).toMatchObject({ ok: false, problem: expect.stringMatching(/tag such as en, de-DE or pt-BR/) });
        expect(checkLocalizationSettings({ ...GOOD, localeStrategy: "selector" })).toMatchObject({ ok: false });
        expect(checkLocalizationSettings({ ...GOOD, extra: 1 })).toMatchObject({ ok: false });
        expect(checkLocalizationSettings(GOOD)).toMatchObject({ ok: true });
        for (const bad of [NEEDS_TWO_LOCALES, BASELINE_NOT_CHOSEN]) expect(bad).not.toMatch(/!/);
    });
});

describe("the engine configuration built from a job", () => {
    const saved = process.env.BLOCK_PRIVATE_TARGETS;
    afterEach(() => {
        if (saved === undefined) delete process.env.BLOCK_PRIVATE_TARGETS;
        else process.env.BLOCK_PRIVATE_TARGETS = saved;
    });

    it("carries the job's address, its host as the whole scope, and none of the engine's risky options", async () => {
        delete process.env.BLOCK_PRIVATE_TARGETS;
        const c = await localizationConfig("https://shop.example.test/en/?x=1", ["/", "/pricing"], { locales: ["en", "de"], baselineLocale: "en", localeStrategy: "path" });
        expect(c).toEqual({ url: "https://shop.example.test/en/?x=1", scope: ["shop.example.test"], allowPrivate: [], resourceHosts: "any-public", locales: ["en", "de"], baselineLocale: "en", localeStrategy: { kind: "path" }, pages: ["/", "/pricing"], explore: false, dataChangingAllowed: false });
        for (const k of ["pseudo", "resources", "aiReview", "auth", "browsers", "canonicalOrigin"]) expect(c).not.toHaveProperty(k);
        expect((await localizationConfig("https://shop.example.test/", [], { locales: ["en", "de"], baselineLocale: "en", localeStrategy: "query" })).localeStrategy).toEqual({ kind: "query", param: "lang" });
        expect((await localizationConfig("https://shop.example.test/", [], { locales: ["en", "de"], baselineLocale: "en", localeStrategy: "cookie" })).localeStrategy).toEqual({ kind: "cookie", name: "lang" });
    });

    it("allows the target's private address only when the platform allows private targets", async () => {
        delete process.env.BLOCK_PRIVATE_TARGETS;
        expect(await allowPrivateFor("http://127.0.0.1:4321/en/")).toEqual(["127.0.0.1:4321"]);
        expect(await allowPrivateFor("http://[::1]:8080/")).toEqual(["[::1]:8080"]);
        expect(await allowPrivateFor("https://93.184.216.34/")).toEqual([]);
        process.env.BLOCK_PRIVATE_TARGETS = "true";
        expect(await allowPrivateFor("http://127.0.0.1:4321/en/")).toEqual([]);
    });
});

describe("what the engine is given (l10n lane engine)", () => {
    const saved = process.env.BLOCK_PRIVATE_TARGETS;
    afterEach(() => {
        if (saved === undefined) delete process.env.BLOCK_PRIVATE_TARGETS;
        else process.env.BLOCK_PRIVATE_TARGETS = saved;
    });
    const PATH: LocalizationSettings = { locales: ["en", "de"], baselineLocale: "en", localeStrategy: "path" };

    it("engine-1: crawled pages of a site with the language in the address are given without it, once each", async () => {
        // The crawl of a /en/ + /de/ site records /en and /de/pricing; the engine puts the language in front itself (/de/en would not exist).
        const c = await localizationConfig("http://shop.example.test/en/", ["/en", "/de", "/en/pricing", "/DE/pricing", "/about", "/english"], PATH);
        expect(c.pages).toEqual(["/", "/pricing", "/about", "/english"]);
        // Another strategy keeps the paths as they are.
        expect((await localizationConfig("http://shop.example.test/", ["/en/pricing"], { ...PATH, localeStrategy: "query" })).pages).toEqual(["/en/pricing"]);
    });

    it("engine-2: a source language written in another case than the chosen one is the chosen one, so the engine accepts it", async () => {
        const r = checkLocalizationSettings({ locales: ["en-US", "de"], baselineLocale: "en-us" });
        expect(r).toMatchObject({ ok: true, settings: { baselineLocale: "en-US" } });
        if (!r.ok) return;
        expect(() => resolveConfig(fakeConfig(r.settings))).not.toThrow();
    });

    it("engine-3: a tag the engine would refuse at run time is refused when the settings are saved", () => {
        for (const bad of ["en-12", "en-x1", "ab-cd-ef-gh"]) expect(checkLocalizationSettings({ locales: ["en", bad], baselineLocale: "en" })).toMatchObject({ ok: false, problem: expect.stringMatching(/tag such as en, de-DE or pt-BR/) });
        expect(checkLocalizationSettings({ locales: ["en", "en-123", "sr-Latn-RS"], baselineLocale: "en" })).toMatchObject({ ok: true });
    });

    it("engine-4: a public target on a port other than 80 or 443 is named exactly, as the engine opens only those two ports otherwise", async () => {
        process.env.BLOCK_PRIVATE_TARGETS = "true";
        expect(await allowPrivateFor("https://93.184.216.34:8443/")).toEqual(["93.184.216.34:8443"]);
        expect(await allowPrivateFor("http://93.184.216.34:8080/")).toEqual(["93.184.216.34:8080"]);
        expect(await allowPrivateFor("https://93.184.216.34/")).toEqual([]);
        // The guard still keeps private addresses out, on any port.
        expect(await allowPrivateFor("http://127.0.0.1:4321/")).toEqual([]);
    });

    it("engine-5: the project's API address is in the scope, so the pages load their data as in the crawl", async () => {
        delete process.env.BLOCK_PRIVATE_TARGETS;
        const c = await localizationConfig("http://shop.example.test/", ["/"], PATH, "http://127.0.0.1:4555/api");
        expect(c.scope).toEqual(["shop.example.test", "127.0.0.1"]);
        expect(c.allowPrivate).toEqual(["127.0.0.1:4555"]);
        expect(() => resolveConfig(c)).not.toThrow();
        expect((await localizationConfig("http://shop.example.test/", ["/"], PATH, "http://shop.example.test/api")).scope).toEqual(["shop.example.test"]);
    });

    it("engine-6: files may load from any public host while pages stay on the scope, and the engine accepts that", async () => {
        const c = await localizationConfig("https://shop.example.test/en/", ["/"], PATH);
        expect(c.resourceHosts).toBe("any-public");
        const resolved = resolveConfig(c);
        expect(resolved.resourceHosts).toBe("any-public");
        expect(resolved.scope).toEqual(["shop.example.test"]);
    });
});

const fakeConfig = (s: { locales: string[]; baselineLocale: string }) => ({ url: "https://shop.example.test/", scope: ["shop.example.test"], locales: s.locales, baselineLocale: s.baselineLocale, explore: false });

describe("the report that is kept", () => {
    const finding = (over: Record<string, unknown> = {}) => ({
        id: "f1", fingerprint: "a".repeat(32), application: "x", category: "layout", subcategory: "overflow", method: "deterministic", detector: "checks/overflow@1", locale: "de", page: "https://x.test/de/?token=abc123def456ghi789",
        element: "p.price", severity: "minor", confidence: 0.8, description: "Text is cut off. Contact maria@example.org about it.", expected: "fits", actual: "cut off with secret hunter2-pass", evidence: [{ kind: "text", summary: "saw hunter2-pass", data: { text: "mail maria@example.org" } }],
        artifacts: [], reproduction: ["open the page, type hunter2-pass"], sourceRefs: [], firstDetected: "t", lastDetected: "t", status: "detected", verifications: [], triage: { review: true }, ...over,
    });
    const report = (findings: unknown[], errors: string[] = []) => ({ schemaVersion: 1, tool: { name: "l10n-scan", version: "0" }, scan: { target: "x", startedAt: "", endedAt: "", config: {}, environment: {}, coverage: {}, errors }, verdict: { counts: {} }, checkedScopes: [], findings }) as never;

    it("hides the run's secrets and personal details in the page's text, and leaves ids and fingerprints alone", () => {
        const r = maskedReport(report([finding()], ["page https://x.test/de/ failed for maria@example.org"]), ["hunter2-pass"]);
        const text = JSON.stringify(r);
        expect(text).not.toContain("hunter2-pass");
        expect(text).not.toContain("maria@example.org");
        expect(text).not.toContain("abc123def456ghi789");
        expect(r.findings[0]).toMatchObject({ id: "f1", fingerprint: "a".repeat(32), severity: "minor", locale: "de", detector: "checks/overflow@1" });
    });

    it("stays within the platform's text limit by leaving out the last findings and saying so", () => {
        const big = Array.from({ length: 400 }, (_, i) => finding({ id: `f${i}`, description: "x".repeat(20_000) }));
        const json = reportJson(report(big));
        expect(json.length).toBeLessThanOrEqual(3_500_000);
        const parsed = JSON.parse(json);
        expect(parsed.findings.length).toBeLessThan(400);
        expect(parsed.findings[0].id).toBe("f0");
        expect(parsed.scan.errors.join(" ")).toMatch(/left out because the report grew too large/);
    });
});

describe("a run that cannot start", () => {
    const events: string[] = [];
    const ctx = (signal?: AbortSignal) => ({ config: { HEADLESS: true }, emit: (e: { kind: string }) => events.push(e.kind), llm: {}, ...(signal ? { signal } : {}) }) as never;
    const sink = { saveTextArtifact: async () => { throw new Error("nothing may be saved"); } };

    it("says in words that two languages are needed, before anything opens", async () => {
        await expect(runLocalizationChecks(ctx(), { url: "http://127.0.0.1:9/", paths: ["/"], settings: { locales: ["en"], baselineLocale: "en" }, sink })).rejects.toThrow(`The localization checks did not run. ${NEEDS_TWO_LOCALES}`);
    });

    it("turns the engine's own refusal of the configuration into one sentence with every problem", async () => {
        await expect(runLocalizationChecks(ctx(), { url: "ftp://127.0.0.1/", paths: ["/"], settings: GOOD, sink })).rejects.toThrow(/^The localization checks could not start: .*url/);
    });

    it("is a cancelled job when it was stopped before it began", async () => {
        events.length = 0;
        await expect(runLocalizationChecks(ctx(AbortSignal.abort()), { url: "http://127.0.0.1:9/", paths: ["/"], settings: GOOD, sink })).rejects.toThrow("Job cancelled");
        expect(events).not.toContain("localization_started");
    });

    it("the engine rejects an invalid configuration with its own error type before it opens a browser", async () => {
        await expect(runScan({ config: { url: "http://127.0.0.1:1/", locales: ["en"] }, outDir: "/nonexistent-l10n-out" })).rejects.toBeInstanceOf(ConfigError);
        expect(L10N_REPORT_KIND).toBe("l10n-report");
    });
});

describe("round 8 (lane l10n)", () => {
    const PATH: LocalizationSettings = { locales: ["en", "de"], baselineLocale: "en", localeStrategy: "path" };
    const shop = (loggedIn: boolean) => {
        const m = modelFor("http://shop.example.test", [
            { path: "/", type: "home" },
            { path: "/item?id=4", type: "detail" },
            { path: "/#/basket", type: "cart" },
            { path: "/account", type: "account" },
            { path: "/dashboard/", type: "dashboard" },
        ]);
        return { ...m, authentication: { ...m.authentication, loggedIn } };
    };
    const opts = { maxPages: 20, perTypeScale: 1 };

    it("l10n-1: a page addressed by its query or its hash route is checked as itself, not as /item or the home page", async () => {
        const paths = localizationPaths(shop(false), { ...opts, signedIn: false });
        expect(paths).toEqual(expect.arrayContaining(["/", "/item?id=4", "/#/basket"]));
        expect(paths).not.toContain("/item");
        // The language in the query is the engine's to set: a crawled ?lang=en is given without it, the page's own query stays.
        expect((await localizationConfig("http://shop.example.test/", ["/item?id=4&lang=en", "/?lang=de", "/#/basket"], { ...PATH, localeStrategy: "query" })).pages).toEqual(["/item?id=4", "/", "/#/basket"]);
        expect((await localizationConfig("http://shop.example.test/en/", ["/en/#/basket", "/de/item?id=4"], PATH)).pages).toEqual(["/#/basket", "/item?id=4"]);
    });

    it("l10n-2: with a sign-in, the account and dashboard pages are checked too; without one they are left out", () => {
        const signedIn = localizationPaths(shop(true), { ...opts, signedIn: true });
        expect(signedIn).toEqual(expect.arrayContaining(["/account", "/dashboard/"]));
        const visitor = localizationPaths(shop(true), { ...opts, signedIn: false, gated: new Set(["/orders/"]) });
        expect(visitor).not.toContain("/account");
        expect(visitor).not.toContain("/dashboard/");
        // A page found behind the sign-in, named with or without its slash, and a page reached only through a journey are left out.
        const gated = localizationPaths(modelFor("http://shop.example.test", [{ path: "/", type: "home" }, { path: "/orders", type: "listing" }, { path: "/checkout", type: "checkout" }]), { ...opts, signedIn: false, gated: new Set(["/orders/"]), viaJourney: new Set(["/checkout"]) });
        expect(gated).toEqual(["/"]);
    });

    it("a sign-in-only hash view leaves out only itself, not / and the other hash views (review of PR #65)", () => {
        const paths = localizationPaths(modelFor("http://shop.example.test", [{ path: "/", type: "home" }, { path: "/#/basket", type: "cart" }, { path: "/#/admin", type: "listing" }, { path: "/about", type: "content" }]), { ...opts, signedIn: false, gated: new Set(["/#/admin"]) });
        expect([...paths].sort()).toEqual(["/", "/#/basket", "/about"]);
    });

    const finding = (over: Record<string, unknown> = {}) => ({
        id: "f1", fingerprint: "a".repeat(32), application: "x", category: "layout", subcategory: "overflow", method: "deterministic", detector: "checks/overflow@1", locale: "de", page: "https://x.test/de/",
        element: "p", severity: "minor", confidence: 0.8, description: "d", expected: "e", actual: "a", evidence: [], artifacts: [], reproduction: [], sourceRefs: [], firstDetected: "t", lastDetected: "t", status: "detected", verifications: [], triage: { review: false }, ...over,
    });
    const report = (findings: unknown[], extra: Record<string, unknown> = {}) => ({ schemaVersion: 1, tool: { name: "l10n-scan", version: "0" }, scan: { target: "https://x.test/en/", startedAt: "", endedAt: "", config: {}, environment: {}, coverage: {}, errors: [] }, verdict: { counts: {} }, checkedScopes: [], findings, ...extra }) as never;

    it("l10n-6: the report keeps no secret or personal detail in its re-checks, checked scopes, configuration or coverage", () => {
        const r = report([finding({ status: "unconfirmed", verifications: [{ at: "t", by: "l10n-scan static replay", method: "deterministic", result: "not-reproduced", evidence: [{ kind: "text", summary: "re-checked in a fresh context: it did not reappear (page.goto: failed at https://x.test/de/?token=abc123def456ghi789 for hunter2-pass)" }] }] })], {
            checkedScopes: ["checks/overflow|de|https://x.test/de/?token=abc123def456ghi789"],
        });
        const withRecord = { ...(r as any), scan: { ...(r as any).scan, config: { pages: ["/account?session=abc123def456ghi789"] }, coverage: { staticReplay: { unconfirmed: [{ element: 'a[href="mailto:maria@example.org"]', page: "https://x.test/de/?token=abc123def456ghi789" }] } } } };
        const text = JSON.stringify(maskedReport(withRecord, ["hunter2-pass"]));
        for (const secret of ["hunter2-pass", "abc123def456ghi789", "maria@example.org"]) expect(text).not.toContain(secret);
        expect(text).toContain("a".repeat(32));
    });

    it("l10n-7: the run log counts the findings to review as the Outcome tab does, and names every problem the scan reported", () => {
        const e = doneEvent(report([finding(), finding({ fingerprint: "b".repeat(32), subcategory: "not-checked" }), finding({ fingerprint: "c".repeat(32), subcategory: "check-error" })], {
            scan: { target: "x", startedAt: "", endedAt: "", config: {}, environment: {}, coverage: {}, errors: ["checks/overflow@1 did not run on https://x.test/de/: boom"] },
        }), 0);
        expect(e.message).toBe("Localization checks: 1 finding(s) to review, 1 problem(s) the scan reported.");
        expect(e.data).toMatchObject({ findings: 1, errors: 1 });
    });
});

describe("text kept for screen readers", () => {
    it("is not reported as cut off, while visible cut-off text still is", () => {
        const f = (id: string, subcategory: string, data: unknown) => ({ id, subcategory, evidence: [{ kind: "measurement", summary: "", data }] });
        const report = {
            findings: [
                f("skip link", "text-clipped", { clientWidth: 1, clientHeight: 1 }),
                f("in a hidden box", "clipped-by-ancestor", { clientWidth: 90, clientHeight: 20, clipRect: { left: 5, right: 6, top: 5, bottom: 6 } }),
                f("menu item", "text-clipped", { clientWidth: 120, clientHeight: 20 }),
                f("no measurement", "missing-translation", undefined),
            ],
        } as unknown as Parameters<typeof withoutScreenReaderText>[0];
        expect(withoutScreenReaderText(report).findings.map((x) => x.id)).toEqual(["menu item", "no measurement"]);
    });
});
