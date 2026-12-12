/**
 * Agent runs, the decisions with no browser: which actions need a person, and the final word on a run (a verdict needs a check behind it).
 */
import { describe, expect, it } from "vitest";
import { highImpactOf, type ElementFacts } from "../../../src/engine/agent/high-impact.js";
import { sameSite, settleRun } from "../../../src/engine/agent/objective.js";
import type { Step } from "../../../src/engine/spec/schema.js";
import { Db } from "../../../src/platform/db/db.js";
import { Repo } from "../../../src/platform/repo.js";
import { SecretBox } from "../../../src/platform/secrets/secrets.js";
import { draftFromRun } from "../../../src/platform/testing-agents/run.js";
import type { AgentRun } from "../../../src/platform/testing-agents/run-store.js";

const button = (text: string, more: Partial<ElementFacts> = {}): ElementFacts => ({ tag: "button", text, ...more });

describe("what needs a person", () => {
    it("pauses deleting, paying, sending and submitting, by what the element says", () => {
        expect(highImpactOf({ action: "click", element: button("Delete account") })?.kind).toBe("delete");
        expect(highImpactOf({ action: "click", element: { tag: "div", ariaLabel: "Remove this user" } })?.kind).toBe("delete");
        expect(highImpactOf({ action: "click", element: button("Pay now") })?.kind).toBe("pay");
        expect(highImpactOf({ action: "click", element: button("Place your order") })?.kind).toBe("pay");
        expect(highImpactOf({ action: "click", element: button("Send message") })?.kind).toBe("send");
        expect(highImpactOf({ action: "click", element: button("Create an account") })?.kind).toBe("submit");
    });

    it("reads the element, so a harmless locator cannot hide what the button does", () => {
        expect(highImpactOf({ action: "click", locatorWords: "#go", element: button("Delete account") })?.kind).toBe("delete");
        expect(highImpactOf({ action: "click", locatorWords: "#delete-all" })?.kind).toBe("delete");
    });

    it("pauses a real form, by a button or by Enter, and leaves reading forms and signing in alone", () => {
        const form = { inForm: true, formMethod: "post" };
        expect(highImpactOf({ action: "click", element: button("Save", form) })?.kind).toBe("submit");
        expect(highImpactOf({ action: "press", key: "Enter", element: { tag: "input", ...form } })?.kind).toBe("submit");
        expect(highImpactOf({ action: "press", key: "Enter", element: { tag: "button", type: "submit", ...form } })?.kind).toBe("submit");
        expect(highImpactOf({ action: "click", element: button("Search", { inForm: true, formMethod: "get" }) })).toBeUndefined();
        expect(highImpactOf({ action: "click", element: button("Go", { inForm: true, formMethod: "post", formIsSearch: true }) })).toBeUndefined();
        expect(highImpactOf({ action: "click", element: button("Sign in", { ...form, formHasPassword: true }) })).toBeUndefined();
        expect(highImpactOf({ action: "click", element: button("Register", { ...form, formHasPassword: true }) })?.kind).toBe("submit");
        // A script may send the form from any button, so a type="button" in a real form pauses too (fail closed).
        expect(highImpactOf({ action: "click", element: button("Open", { type: "button", ...form }) })?.kind).toBe("submit");
    });

    it("a form with a password field is a sign-in only when its control or submit button says so; changing the account pauses", () => {
        const pw = { inForm: true, formMethod: "post", formHasPassword: true };
        expect(highImpactOf({ action: "click", element: { tag: "button", type: "submit", text: "Save", ...pw } })?.kind).toBe("submit");
        expect(highImpactOf({ action: "click", element: button("Change password", pw) })?.kind).toBe("submit");
        expect(highImpactOf({ action: "click", element: button("Update password", pw) })?.kind).toBe("submit");
        expect(highImpactOf({ action: "click", element: button("Log in", pw) })).toBeUndefined();
        // Enter in the password field reads the form's submit button.
        expect(highImpactOf({ action: "press", key: "Enter", element: { tag: "input", type: "password", label: "Password", ...pw, formSubmitText: "Sign in" } })).toBeUndefined();
        expect(highImpactOf({ action: "press", key: "Enter", element: { tag: "input", type: "password", label: "Current password", ...pw, formSubmitText: "Save changes" } })?.kind).toBe("submit");
    });

    it("pauses controls with no form that save or change data or an account, and Enter where it sends a message", () => {
        for (const text of ["Save changes", "Archive project", "Disable user", "Suspend account", "Reset all data", "Approve", "Reject", "Ban user", "Block user", "Make admin", "Empty trash", "Clear history", "Add user"]) {
            expect(highImpactOf({ action: "click", element: button(text) }), text).toBeDefined();
        }
        expect(highImpactOf({ action: "press", key: "Enter", element: { tag: "textarea", ariaLabel: "Message" } })?.kind).toBe("send");
        expect(highImpactOf({ action: "press", key: "Enter", element: { tag: "input", label: "Write a message" } })?.kind).toBe("send");
        expect(highImpactOf({ action: "press", key: "Enter", element: { tag: "input", ariaLabel: "Add a comment…" } })?.kind).toBe("send");
        expect(highImpactOf({ action: "select", value: "Admin", element: { tag: "select", label: "Role" } })?.kind).toBe("submit");
        // Typing reads the field's words but changes nothing by itself; ordinary controls still go ahead.
        expect(highImpactOf({ action: "fill", element: { tag: "input", label: "Change note" } })).toBeUndefined();
        expect(highImpactOf({ action: "click", element: button("Next") })).toBeUndefined();
        expect(highImpactOf({ action: "press", key: "Enter", element: { tag: "input", label: "Search" } })).toBeUndefined();
    });

    it("leaves links and locator words out of the change words: opening a page or a tab changes nothing", () => {
        expect(highImpactOf({ action: "click", element: { tag: "a", text: "Blue shirt Save 20% $19", href: "/products/7" } })).toBeUndefined();
        expect(highImpactOf({ action: "click", element: { tag: "a", text: "Update profile", href: "/profile/edit" } })).toBeUndefined();
        expect(highImpactOf({ action: "click", locatorWords: "[role=tab]:nth-child(2)", element: { tag: "div", text: "Shipping" } })).toBeUndefined();
        // A button that says the same still pauses.
        expect(highImpactOf({ action: "click", element: button("Update profile") })?.why).toMatch(/changes stored data/);
    });

    it("pauses an address that deletes or pays, and leaves ordinary pages and keys alone", () => {
        expect(highImpactOf({ action: "navigate", url: "/account/delete?id=1" })?.kind).toBe("delete");
        expect(highImpactOf({ action: "navigate", url: "https://shop.example/checkout" })?.kind).toBe("pay");
        expect(highImpactOf({ action: "navigate", url: "/products" })).toBeUndefined();
        expect(highImpactOf({ action: "click", element: { tag: "a", text: "Details", href: "https://shop.example/items/remove/4" } })?.kind).toBe("delete");
        expect(highImpactOf({ action: "press", key: "Tab", element: button("Delete account") })).toBeUndefined();
        expect(highImpactOf({ action: "click", element: button("Add Blue Mug to cart") })).toBeUndefined();
    });

    it("lets the model add a pause, never remove one", () => {
        expect(highImpactOf({ action: "click", element: button("Next"), modelSaysHighImpact: true })?.kind).toBe("submit");
        expect(highImpactOf({ action: "click", element: button("Delete account"), modelSaysHighImpact: false })?.kind).toBe("delete");
    });
});

describe("the final word on a run", () => {
    const finish = (result: "passed" | "failed" | "blocked" | "inconclusive", category?: "application" | "environment" | "agent") => ({ kind: "finish" as const, result, explanation: "why", ...(category ? { category } : {}) });

    it("needs a check behind passed and failed", () => {
        expect(settleRun(finish("passed"), { passed: 4, failed: 0 })).toMatchObject({ verdict: "passed", state: "finished" });
        expect(settleRun(finish("passed"), { passed: 0, failed: 0 })).toMatchObject({ verdict: "inconclusive", failureCategory: "agent", reasoning: "why" });
        expect(settleRun(finish("failed"), { passed: 2, failed: 1 })).toMatchObject({ verdict: "failed", failureCategory: "application" });
        expect(settleRun(finish("failed"), { passed: 2, failed: 0 })).toMatchObject({ verdict: "inconclusive", failureCategory: "agent" });
    });

    it("is not a pass when any check failed, whatever passed after it", () => {
        const one = settleRun(finish("passed"), { passed: 3, failed: 1 });
        expect(one).toMatchObject({ verdict: "inconclusive", state: "finished", reasoning: "why", failureCategory: "agent" });
        expect(one.stopReason).toContain("1 check of the page failed");
        expect(settleRun(finish("passed"), { passed: 1, failed: 3 }).stopReason).toContain("3 checks of the page failed");
    });

    it("names where the trouble lies", () => {
        expect(settleRun(finish("blocked", "environment"), { passed: 0, failed: 0 })).toMatchObject({ verdict: "blocked", failureCategory: "environment" });
        expect(settleRun(finish("blocked"), { passed: 0, failed: 0 })).toMatchObject({ verdict: "blocked", failureCategory: "agent" });
        expect(settleRun({ kind: "limit", why: "limit" }, { passed: 5, failed: 0 })).toMatchObject({ state: "stopped", verdict: "inconclusive", stopReason: "limit", failureCategory: "agent" });
        expect(settleRun({ kind: "stopped", why: "A person stopped this run." }, { passed: 5, failed: 0 })).toMatchObject({ state: "stopped", verdict: "inconclusive" });
        expect(settleRun({ kind: "stopped", why: "gone", category: "runner" }, { passed: 0, failed: 0 })).toMatchObject({ failureCategory: "runner" });
        expect(settleRun(undefined, { passed: 1, failed: 0 })).toMatchObject({ verdict: "inconclusive", failureCategory: "agent" });
    });
});

describe("a draft test from a run", () => {
    it("keeps pages of the run's own site as paths, so the test opens them wherever it runs", () => {
        const repo = new Repo(new Db(":memory:"), new SecretBox("", "a-test-secret-key-of-enough-length"));
        const projectId = String(repo.createProject({ name: "P" }).id);
        const run = { id: "run-0001-abcd", projectId, jobId: null, objective: "Check the cart", successCriteria: null, startAddress: "https://staging.shop.example/", startedBy: { id: null, name: "key" }, verdict: "passed" } as unknown as AgentRun;
        const steps: Step[] = [
            { action: "navigate", url: "https://staging.shop.example/cart?x=1" },
            { action: "navigate", url: "https://pay.other.example/checkout" },
            { action: "assert", check: "url", expected: "/cart" },
        ] as Step[];
        const { id } = draftFromRun(repo, run, steps.map((step) => ({ step, ok: true })));
        const saved = repo.getTest(id)!.spec.steps;
        expect(saved.slice(0, 2).map((s) => (s as { url: string }).url)).toEqual(["/cart?x=1", "https://pay.other.example/checkout"]);
        repo.db.close();
    });

    // The objective "Placing an order shows the confirmation": the confirmation never shows, so the run failed.
    const orderRun = (verdict: string) => ({ id: "run-0002-abcd", projectId: "", jobId: null, objective: "Placing an order shows the confirmation", successCriteria: null, startAddress: "https://shop.example/", startedBy: { id: null, name: "key" }, verdict }) as unknown as AgentRun;
    const recorded = [
        { step: { action: "navigate", url: "https://shop.example/cart" }, ok: true },
        { step: { action: "assert", check: "visible", expected: "Cart" }, ok: true },
        { step: { action: "click", locator: { by: "role", role: "button", value: "Place order" } }, ok: true },
        { step: { action: "assert", check: "visible", expected: "Order confirmed" }, ok: false },
        { step: { action: "assert", check: "url", expected: "/" }, ok: true },
    ] as { step: Step; ok: boolean }[];

    it("from a failed run ends with the check that failed, so it fails while the bug is there", () => {
        const repo = new Repo(new Db(":memory:"), new SecretBox("", "a-test-secret-key-of-enough-length"));
        const run = { ...orderRun("failed"), projectId: String(repo.createProject({ name: "P" }).id) } as AgentRun;
        const saved = repo.getTest(draftFromRun(repo, run, recorded).id)!.spec.steps;
        expect(saved).toHaveLength(4);
        expect(saved[0]).toMatchObject({ action: "navigate", url: "/cart" });
        expect(saved[3]).toMatchObject({ action: "assert", check: "visible", expected: "Order confirmed" });
        repo.db.close();
    });

    it("from a failed run that did not keep its failed check is refused; other runs leave failed checks out", () => {
        const repo = new Repo(new Db(":memory:"), new SecretBox("", "a-test-secret-key-of-enough-length"));
        const projectId = String(repo.createProject({ name: "P" }).id);
        expect(() => draftFromRun(repo, { ...orderRun("failed"), projectId } as AgentRun, recorded.filter((r) => r.ok))).toThrow(/did not keep the check that failed/);
        const saved = repo.getTest(draftFromRun(repo, { ...orderRun("inconclusive"), projectId } as AgentRun, recorded).id)!.spec.steps;
        expect(saved.map((s) => s.action)).toEqual(["navigate", "assert", "click", "assert"]);
        expect(JSON.stringify(saved)).not.toContain("Order confirmed");
        repo.db.close();
    });
});

describe("the application's own site", () => {
    it("is the same host and port, by the same scheme or by https for an http base", () => {
        expect(sameSite("http://a.test", "https://a.test/")).toBe(true);
        expect(sameSite("http://a.test", "http://a.test/cart")).toBe(true);
        expect(sameSite("https://a.test", "https://a.test/cart")).toBe(true);
        expect(sameSite("https://a.test", "http://a.test/")).toBe(false);
        expect(sameSite("http://a.test", "https://www.a.test/")).toBe(false);
        expect(sameSite("http://a.test:8080", "https://a.test/")).toBe(false);
        expect(sameSite("http://a.test", "about:blank")).toBe(false);
        expect(sameSite("http://a.test", "null")).toBe(false);
    });
});
