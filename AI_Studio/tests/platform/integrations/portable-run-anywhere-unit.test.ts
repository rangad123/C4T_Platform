/**
 * A downloaded test behaves as on the platform when run elsewhere (audit r4-export): its API calls follow BASE_URL, data it generates is
 * tagged anew on every run, the README names only the settings a tester sets and says which checks need the platform, and a JSON export
 * imports into another project with its shared elements and reusable steps.
 *
 * Pure unit test (no browser): node node_modules/vitest/vitest.mjs run tests/platform/integrations/portable-run-anywhere-unit.test.ts
 */
import { describe, expect, it } from "vitest";
import { renderScript } from "../../../src/engine/generators/index.js";
import { TestSpecSchema, type TestSpec } from "../../../src/engine/spec/schema.js";
import { RUN_TAG } from "../../../src/engine/cleanup/helper.js";
import { envNames, exportContent, playwrightConfig, portableFiles, type ExportScript } from "../../../src/platform/custom-scripts/portable-export.js";
import { specImportBody } from "../../../web/src/features/imports/imports.js";

const spec = (raw: Record<string, unknown>): TestSpec => TestSpecSchema.parse(raw);
const MADE_FOR = "https://shop.example.test";

/** The value of `const <name> = <expression>;` in a script, with this process environment. */
function constValue(content: string, name: string, env: Record<string, string>): unknown {
    const line = new RegExp(`^const ${name} = (.+);$`, "m").exec(content);
    if (!line) throw new Error(`no const ${name}`);
    return new Function("process", `return ${line[1]};`)({ env });
}

describe("API tests follow BASE_URL when their API is the site's own", () => {
    const api = spec({ testId: "API-001", title: "The list answers", kind: "api", steps: [{ action: "request", method: "GET", path: "/api/products" }, { action: "assertResponse", check: "status", expected: 200 }] });

    it("BASE_URL alone (the README's example) moves the API calls to that site", () => {
        const content = renderScript(api, "playwright-api", { baseUrl: MADE_FOR }).content;
        expect(constValue(content, "API_BASE_URL", { BASE_URL: "https://staging.example.test" })).toBe("https://staging.example.test");
        expect(constValue(content, "API_BASE_URL", { BASE_URL: "https://staging.example.test", API_BASE_URL: "https://api.staging.example.test" })).toBe("https://api.staging.example.test");
        expect(constValue(content, "API_BASE_URL", {})).toBe(MADE_FOR);
    });

    it("an API on its own address keeps it until API_BASE_URL says otherwise", () => {
        const content = renderScript(api, "playwright-api", { baseUrl: MADE_FOR, apiBaseUrl: "https://api.example.test" }).content;
        expect(constValue(content, "API_BASE_URL", { BASE_URL: "https://staging.example.test" })).toBe("https://api.example.test");
    });
});

describe("generated data is tagged anew on every run", () => {
    const signUp = spec({
        testId: "WEB-002",
        title: "A new visitor can create an account",
        kind: "web",
        testData: { runTag: "qa1b2c", email: "new-qa1b2c@example.test" },
        steps: [
            { action: "navigate", url: "/signup" },
            { action: "fill", locator: { by: "label", value: "Email" }, value: "{{email}}" },
            { action: "click", locator: { by: "role", role: "button", value: "Create account" } },
            { action: "assert", check: "text", locator: { by: "role", role: "status" }, expected: "Welcome new-qa1b2c@example.test" },
        ],
    });

    it("the values typed and checked use the run's tag; without one, the tag the platform rendered", () => {
        const content = renderScript(signUp, "playwright", { baseUrl: MADE_FOR, runTag: "qa9z8y" }).content;
        expect(constValue(content, "RUN_TAG", { AITP_RUN_TAG: "qa4k4k" })).toBe("qa4k4k");
        expect(constValue(content, "RUN_TAG", {})).toBe("qa9z8y");
        expect(content).toContain('"email": `new-${RUN_TAG}@example.test`');
        expect(content).toContain("toContainText(`Welcome new-${RUN_TAG}@example.test`)");
        // The step titles still show the tag the platform ran with.
        expect(content).toContain("Welcome new-qa9z8y@example.test");
        expect(content).not.toContain("qa1b2c");
        expect(content).not.toContain("{{runTag}}");
    });

    it("a download's config gives each run one new tag", () => {
        const line = /^process\.env\.AITP_RUN_TAG \|\|= (.+);$/m.exec(playwrightConfig({ desktopFiles: [] }));
        expect(line).not.toBeNull();
        const env: Record<string, string> = {};
        new Function("process", `process.env.AITP_RUN_TAG ||= ${line![1]};`)({ env });
        expect(env.AITP_RUN_TAG).toMatch(RUN_TAG);
        const kept = { AITP_RUN_TAG: "qa0000" };
        new Function("process", `process.env.AITP_RUN_TAG ||= ${line![1]};`)({ env: kept });
        expect(kept.AITP_RUN_TAG).toBe("qa0000");
    });

    it("a script without generated data is unchanged", () => {
        const plain = spec({ testId: "WEB-003", title: "Home opens", kind: "web", steps: [{ action: "navigate", url: "/" }] });
        expect(renderScript(plain, "playwright", { baseUrl: MADE_FOR, runTag: "qa9z8y" }).content).not.toContain("RUN_TAG");
    });
});

describe("the README of a download", () => {
    const render = (raw: Record<string, unknown>): ExportScript => {
        const r = renderScript(spec(raw), raw.kind === "api" ? "playwright-api" : "playwright", { baseUrl: MADE_FOR });
        return { path: `tests/general/${r.filename}`, framework: r.framework, content: r.content };
    };
    const scripts = [
        render({ testId: "WEB-020", title: "An order is stored", kind: "web", testData: { email: "a@b.c" }, steps: [{ action: "navigate", url: "/" }, { action: "assertResponse", check: "dbCheck", name: "exists orders where email = '{{email}}'" }] }),
        render({ testId: "WEB-021", title: "The home page looks right", kind: "web", steps: [{ action: "navigate", url: "/" }, { action: "assert", check: "looksRight", expected: "a shop home page" }] }),
        render({ testId: "API-020", title: "Two orders at once", kind: "api", steps: [{ action: "request", method: "POST", path: "/api/orders", auth: "default", parallel: 2, body: { a: 1 } }, { action: "assertResponse", check: "status", expected: 201 }] }),
        render({ testId: "API-021", title: "Signed in list", kind: "api", steps: [{ action: "request", method: "GET", path: "/api/me", auth: "default" }, { action: "assertResponse", check: "status", expected: 200 }] }),
        render({ testId: "WEB-022", title: "The account page is fast", kind: "web", tags: ["saved-sign-in:admin"], steps: [{ action: "navigate", url: "/account" }, { action: "assert", check: "pageSpeed" }] }),
    ];
    const readme = portableFiles({ projectName: "Probe", scripts }).files["README.md"]!;

    it("lists only settings a tester sets, each with what it is for", () => {
        const names = envNames(scripts);
        for (const internal of ["TEST_PARALLEL_INDEX", "DB_CHECK_URL", "DB_CHECK_TOKEN", "TEST_RISKY_GATE", "TEST_RISKY_DIR", "TEST_PROJECT_SIGN_IN_FROM_SETTINGS_USERNAME"]) expect(names, internal).not.toContain(internal);
        expect(names).toEqual(expect.arrayContaining(["BASE_URL", "API_TOKEN", "TEST_USERNAME", "TEST_RISKY_CHECKS", "TEST_ADMIN_STORAGE_STATE"]));
        expect(readme).not.toContain("Read by the tests.");
        expect(readme).toMatch(/`TEST_RISKY_CHECKS`: 1 runs the tests that send risky writes/);
        expect(readme).toMatch(/`TEST_ADMIN_STORAGE_STATE`: A named test account's saved sign-in/);
    });

    it("says that database checks and AI judgement do not run outside the platform", () => {
        expect(readme).toContain("## Database checks");
        expect(readme).toContain("## AI judgement");
        const plain = portableFiles({ projectName: "Plain", scripts: [scripts[3]!] }).files["README.md"]!;
        expect(plain).not.toContain("## Database checks");
        expect(plain).not.toContain("## AI judgement");
    });

    it("points to the JSON export for copying tests into another project", () => {
        expect(readme).toContain("Export, Tests as JSON, then Import");
    });
});

describe("a downloaded TypeScript test is not type-checked by an editor (r4-export-7, owner decision 34)", () => {
    it("starts with // @ts-nocheck; other files and a file that already has it are unchanged", () => {
        const content = renderScript(spec({ testId: "WEB-030", title: "Home", kind: "web", steps: [{ action: "navigate", url: "/" }] }), "playwright", { baseUrl: MADE_FOR }).content;
        expect(exportContent("tests/general/WEB-030.spec.ts", content).split("\n")[0]).toBe("// @ts-nocheck");
        expect(exportContent("tests/general/WEB-030.spec.ts", content).endsWith(content)).toBe(true);
        expect(exportContent("tests/general/WEB-030.spec.ts", "// @ts-nocheck\nx")).toBe("// @ts-nocheck\nx");
        expect(exportContent("tests/general/API-001.node-http-check.mjs", "x")).toBe("x");
    });
});

describe("plug-in scripts in a download (r4-export-8, owner decision 35)", () => {
    const web: ExportScript = { path: "tests/general/WEB-001.spec.ts", framework: "playwright", content: "x" };
    const helper: ExportScript = { path: "tests/general/helpers/shop.ts", framework: "playwright", content: "x" };
    const plugin: ExportScript = { path: "tests/general/API-001.node-http-check.mjs", framework: "node-http-check", content: "x" };
    it("the README names the files Playwright does not run and how they run", () => {
        const readme = portableFiles({ projectName: "P", scripts: [web, helper, plugin] }).files["README.md"]!;
        expect(readme).toContain("tests/general/API-001.node-http-check.mjs");
        expect(readme).toMatch(/node-http-check.*`npx playwright test` does not run/);
        expect(readme).not.toMatch(/WEB-001\.spec\.ts|helpers\/shop\.ts/);
    });
    it("says nothing about them when the download has none", () => {
        expect(portableFiles({ projectName: "P", scripts: [web, helper] }).files["README.md"]).not.toContain("plug-in");
    });
});

describe("the language and time zone of the project's runs", () => {
    it("go into the download's config, so a date check reads as on the platform", () => {
        const cfg = portableFiles({ projectName: "x", scripts: [], locale: { locale: "en-IN", timezoneId: "Asia/Kolkata" } }).files["playwright.config.ts"]!;
        expect(cfg).toContain('locale: "en-IN"');
        expect(cfg).toContain('timezoneId: "Asia/Kolkata"');
        // A project that has none saved yet: nothing is pinned.
        expect(playwrightConfig({ desktopFiles: [] })).not.toContain("timezoneId");
    });
});

describe("importing a JSON export", () => {
    it("brings the shared elements and reusable steps the export carries", () => {
        const exported = { specs: [{ title: "x" }], objects: [{ name: "Buy button" }], blocks: [{ name: "Sign in" }] };
        expect(specImportBody(exported)).toEqual(exported);
        expect(specImportBody([{ title: "x" }])).toEqual({ specs: [{ title: "x" }] });
        expect(specImportBody({ specs: [{ title: "x" }] })).toEqual({ specs: [{ title: "x" }] });
        expect(specImportBody({ title: "one spec" })).toBeUndefined();
    });
});
