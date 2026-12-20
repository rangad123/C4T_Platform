/**
 * Owner decision 31 (audit r4-data-7): a recorded sign-up types a new email and user name on each run (`jane+{{unique}}@shop.test`,
 * `jane{{unique}}`), shown in the step's words, so its second run is not refused "already exists". A sign-in keeps the project's test
 * account exactly as typed.
 */
import { describe, expect, it } from "vitest";
import type { RecStep } from "../../../src/engine/recorder/model.js";
import { buildRecordedSpec } from "../../../src/engine/recorder/spec.js";
import { renderScript } from "../../../src/engine/generators/index.js";
import { interpolate, TestSpecSchema } from "../../../src/engine/spec/schema.js";

const start = "http://127.0.0.1:5990/";
let n = 0;
const step = (s: Omit<RecStep, "index" | "at" | "describe"> & { describe?: string }): RecStep => ({ index: n++, at: "t", describe: s.kind, ...s });
const label = (value: string) => ({ strategy: "label" as const, value });
const fill = (field: string, value: string, describe = `Type "${value}" into the field labelled "${field}"`) => step({ kind: "fill", locator: label(field), value, describe });
const password = (field = "Password") => step({ kind: "fill", locator: label(field), value: "{{credentials.password}}", secret: true, describe: "Type the password" });
const click = (name: string) => step({ kind: "click", locator: { strategy: "role", value: "button", name, exact: true } });
const filled = (spec: Record<string, unknown>) => (spec.steps as Array<{ action: string; value?: string; description?: string; expected?: string }>).filter((s) => s.action === "fill" || s.action === "assert");

describe("a recorded sign-up", () => {
    const steps: RecStep[] = [
        step({ kind: "goto", url: `${start}signup` }),
        fill("Full name", "Jane Doe"),
        fill("Email", "jane@shop.test"),
        // The user name field is known by its name attribute alone (a css locator among the alternatives).
        step({ kind: "fill", locator: { strategy: "placeholder", value: "Pick one" }, alternatives: [{ locator: { strategy: "css", value: 'input[name="username"]' }, matches: 1 }], value: "jane", describe: 'Type "jane" into the field with the hint "Pick one"' }),
        password(),
        password("Confirm password"),
        click("Create account"),
        step({ kind: "assert", locator: { strategy: "testId", value: "welcome" }, assert: { check: "text", expected: "Welcome jane@shop.test" }, describe: 'Check that the element with test id "welcome" shows "Welcome jane@shop.test"' }),
        click("Sign out"),
        // Signing in again with the account just made uses the new address too.
        fill("Email", "jane@shop.test"),
        password(),
        click("Sign in"),
    ];
    const { spec, problems } = buildRecordedSpec({ title: "Sign up", startUrl: start, steps });

    it("types a new email and user name each run, and says so in the step", () => {
        expect(problems).toEqual([]);
        const [name, email, user, , , welcome, again] = filled(spec);
        expect(name!.value).toBe("Jane Doe");
        expect(email!.value).toBe("jane+{{unique}}@shop.test");
        expect(email!.description).toMatch(/^Type "jane\+\{\{unique\}\}@shop\.test" into the field labelled "Email" \(a new address each run: .*type jane@shop\.test here to use the same one every time\)$/);
        expect(user!.value).toBe("jane{{unique}}");
        expect(user!.description).toContain("a new user name each run");
        expect(welcome!.expected).toBe("Welcome jane+{{unique}}@shop.test");
        expect(again!.value).toBe("jane+{{unique}}@shop.test");
        expect(TestSpecSchema.safeParse({ ...spec, testId: "WEB-001" }).success).toBe(true);
    });

    it("the run and the exported Playwright script both send the new value", () => {
        expect(interpolate("jane+{{unique}}@shop.test", { unique: "1734567" })).toBe("jane+1734567@shop.test");
        const code = renderScript(TestSpecSchema.parse({ ...spec, testId: "WEB-001" }), "playwright", { baseUrl: "http://127.0.0.1:5990" }).content;
        expect(code).toContain("const unique = ");
        expect(code).toContain("`jane+${unique}@shop.test`");
        expect(code).toContain("`jane${unique}`");
        expect(code).not.toContain('"jane@shop.test"');
    });
});

describe("a recorded sign-in keeps the project's test account as typed", () => {
    it("an address and one password, then Sign in", () => {
        const { spec } = buildRecordedSpec({ title: "Sign in", startUrl: start, steps: [fill("Email", "tester@shop.test"), password(), click("Sign in")] });
        expect(filled(spec)[0]).toMatchObject({ value: "tester@shop.test", description: 'Type "tester@shop.test" into the field labelled "Email"' });
    });

    it("a user name, then the password on the next page", () => {
        const { spec } = buildRecordedSpec({ title: "Two-page sign-in", startUrl: start, steps: [fill("Username", "tester"), click("Next"), password(), click("Sign in")] });
        expect(filled(spec)[0]!.value).toBe("tester");
    });

    it("the signed-in account typed again later (a profile form) stays the account", () => {
        const steps = [fill("Email", "tester@shop.test"), password(), click("Sign in"), fill("Display name", "Tess"), fill("Email", "tester@shop.test"), click("Save")];
        const { spec } = buildRecordedSpec({ title: "Profile", startUrl: start, steps });
        expect(filled(spec).map((s) => s.value)).toEqual(["tester@shop.test", "{{credentials.password}}", "Tess", "tester@shop.test"]);
    });

    it("an address looked up alone (a forgotten password, a search) and other fields are left as typed", () => {
        const { spec } = buildRecordedSpec({ title: "Reset", startUrl: start, steps: [fill("Email", "tester@shop.test"), click("Send reset link"), fill("Search", "jane@shop.test"), fill("Company", "Acme"), click("Go")] });
        expect(filled(spec).map((s) => s.value)).toEqual(["tester@shop.test", "jane@shop.test", "Acme"]);
    });
});
