/**
 * The browser "back" step (owner decision 49, audit r4-bps-11): the test language has a step that presses the browser's Back button.
 * Without a browser: the schema, the text format both ways, the step editor, the generated Playwright script, and the refusal of phone
 * and desktop tests. The interpreter and the AI writer's tool are in back-step.test.ts (browser tier).
 */
import { describe, expect, it } from "vitest";
import { checkSpecInput } from "../../../src/engine/builder/index.js";
import { desktopSpecIssues } from "../../../src/engine/desktop/spec.js";
import { parseDsl, printSpec } from "../../../src/engine/dsl/index.js";
import { playwrightGenerator } from "../../../src/engine/generators/playwright.js";
import { taqwrightGenerator } from "../../../src/engine/generators/taqwright.js";
import { describeStep, TestSpecSchema } from "../../../src/engine/spec/schema.js";

const text = "Test: Back returns to the first page\nKind: web\n\nGo to /a\nGo to /b\nGo back\nExpect the address to contain \"/a\"\n";

describe("the back step", () => {
    it("reads from the text format and prints back as the same line", () => {
        const r = parseDsl(text);
        expect(r.diagnostics).toEqual([]);
        expect(r.spec!.steps.map((s) => s.action)).toEqual(["navigate", "navigate", "back", "assert"]);
        const printed = printSpec(r.spec!);
        expect(printed.expressible).toBe(true);
        expect(printed.text).toContain("\nGo back\n");
        expect(parseDsl(printed.text).spec!.steps).toEqual(r.spec!.steps);
    });

    it("works in a popup too, as the other page steps do", () => {
        const r = parseDsl("Test: Popup\nKind: web\n\nGo back in the popup\n");
        expect(r.diagnostics).toEqual([]);
        expect(r.spec!.steps[0]).toMatchObject({ action: "back", inPopup: true });
    });

    it("is described in plain words", () => {
        expect(describeStep({ action: "back", description: "" })).toBe("Go back to the previous page");
    });

    it("can be put in a web test in the step editor, not in an API test", () => {
        const ctx = (kind: "web" | "api") => ({ testId: "WEB-001", kind, category: "General", source: { origin: "manual" as const } });
        expect(checkSpecInput({ title: "Back", steps: [{ action: "navigate", url: "/a" }, { action: "back" }] }, ctx("web")).diagnostics.filter((d) => d.severity === "error")).toEqual([]);
        expect(JSON.stringify(checkSpecInput({ title: "Back", steps: [{ action: "back" }] }, ctx("api")).diagnostics)).toContain("belongs in a web test");
    });

    it("becomes page.goBack() in the generated Playwright script", () => {
        const spec = parseDsl(text).spec!;
        const script = playwrightGenerator.render(spec, { baseUrl: "http://x.test" }).content;
        expect(script).toContain("await page.goBack();");
        // In order: after the second page is opened, before the address check.
        expect(script.indexOf("page.goBack()")).toBeGreaterThan(script.lastIndexOf("page.goto("));
    });

    it("is refused in phone and desktop tests, in plain words", () => {
        const mobile = TestSpecSchema.parse({ testId: "MOB-001", title: "Back", kind: "mobile", platform: "android", category: "c", steps: [{ action: "back" }] });
        expect(() => taqwrightGenerator.render(mobile, { baseUrl: "" })).toThrow(/works on web pages only/);
        expect(desktopSpecIssues({ kind: "desktop", desktop: { app: "C:\\app.exe" }, steps: [{ action: "launchApp", description: "" }, { action: "back", description: "" }] }).join(" ")).toMatch(/Step 2: .*web pages only/);
    });
});
