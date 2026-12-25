/** Reading one page's links, forms and controls (src/engine/discovery/snapshot.ts) in a real browser. */
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchChromium } from "../../../src/engine/discovery/browser.js";
import { captureSnapshot, FORMLESS_ID, readStructures, SNAPSHOT_LIMITS } from "../../../src/engine/discovery/snapshot.js";
import { markFirstRows } from "../../../src/engine/discovery/crawler.js";

let browser: Browser;
beforeAll(async () => {
    browser = await launchChromium(true);
}, 30_000);
afterAll(async () => {
    await browser?.close();
});

async function snapshotOf(html: string) {
    const page = await browser.newPage();
    try {
        await page.setContent(html);
        return await captureSnapshot(page);
    } finally {
        await page.close();
    }
}

describe("page snapshot", () => {
    it("reads forms by their attributes, with labels however they are attached", async () => {
        const snap = await snapshotOf(`<title>Sign in</title>
<form id="login" action="/session?next=%2F" method="POST">
  <label for="email">Email
    address</label><input id="email" name="email" type="email" required>
  <label>Password <input name="password" type="password"></label>
  <input name="action" type="hidden" value="x">
  <input name="id" aria-label="Customer number">
  <textarea name="note" placeholder="Anything else?"></textarea>
  <select name="plan"><option>Free</option></select>
  <button>Sign in</button>
</form>`);
        expect(snap.title).toBe("Sign in");
        expect(snap.forms).toHaveLength(1);
        const form = snap.forms[0]!;
        // A field named "id" or "action" must not stand in for the form's own id or action.
        expect(form.id).toBe("login");
        expect(form.method).toBe("post");
        expect(form.action).toMatch(/\/session\?next=%2F$/); // as written: a page from setContent has no address to resolve against
        expect(form.fields.map((f) => [f.type, f.name, f.label, f.required])).toEqual([
            ["email", "email", "Email address", true],
            ["password", "password", "Password", false],
            ["text", "id", "Customer number", false],
            ["textarea", "note", "Anything else?", false],
            ["select", "plan", undefined, false],
        ]);
        expect(form.fields[3]!.placeholder).toBe("Anything else?");
    });

    it("keeps named links and distinct controls, within the limits", async () => {
        const many = Array.from({ length: SNAPSHOT_LIMITS.links + 5 }, (_, i) => `<a href="/p/${i}">Page ${i}</a>`).join("");
        const snap = await snapshotOf(`<nav><a href="javascript:void 0">Menu</a><a href="/x"></a><button aria-label="Close">x</button><button>Close</button>
<div role="tab">  Details
  tab </div></nav>${many}`);
        expect(snap.links).toHaveLength(SNAPSHOT_LIMITS.links);
        expect(snap.links[0]).toEqual({ text: "Page 0", href: expect.stringMatching(/\/p\/0$/) });
        expect(snap.links.some((l) => l.text === "Menu")).toBe(false);
        const controls = snap.interactiveElements;
        expect(controls.length).toBeLessThanOrEqual(SNAPSHOT_LIMITS.controls);
        expect(controls.filter((c) => c.name === "Close")).toHaveLength(1);
        expect(controls.find((c) => c.name === "Details tab")).toEqual({ role: "tab", name: "Details tab", tagName: "div" });
        expect(controls.find((c) => c.name === "Page 0")).toEqual({ role: "a", name: "Page 0", tagName: "a" });
    });

    it("keeps the page's own links when the header menu alone has more than the cap, in page order", async () => {
        const menu = Array.from({ length: SNAPSHOT_LIMITS.links + 30 }, (_, i) => `<li><a href="/c/${i}">Category ${i}</a></li>`).join("");
        const snap = await snapshotOf(`<header><nav><ul>${menu}</ul></nav></header><div class="grid"><a href="/product/1">Blue shirt</a><a href="/product/2">Red shirt</a></div><footer><a href="/terms">Terms</a></footer>`);
        expect(snap.links).toHaveLength(SNAPSHOT_LIMITS.links);
        expect(snap.links.map((l) => l.text)).toEqual(expect.arrayContaining(["Blue shirt", "Red shirt"]));
        expect(snap.links[0]!.text).toBe("Category 0");
        expect(snap.links.at(-1)!.text).toBe("Red shirt");
    });

    it("names input buttons by their value and icon buttons by their title, with the role of their kind", async () => {
        const snap = await snapshotOf(`<form><input type="submit" value="Place order"><input type="button" value="Add to cart"><input type="image" src="/s.png" alt="Search"><input type="checkbox" aria-label="Remember me"></form><button title="Delete row"><svg></svg></button>`);
        expect(snap.interactiveElements).toEqual(
            expect.arrayContaining([
                { role: "button", name: "Place order", tagName: "input" },
                { role: "button", name: "Add to cart", tagName: "input" },
                { role: "button", name: "Search", tagName: "input" },
                { role: "checkbox", name: "Remember me", tagName: "input" },
                { role: "button", name: "Delete row", tagName: "button" },
            ]),
        );
    });

    it("reads rich-text editors and custom text boxes as fields and controls, named by their label and never by their text", async () => {
        const snap = await snapshotOf(`<main>
<form id="comment" method="post"><input name="title" required><div contenteditable="true" aria-label="Comment body" aria-required="true"><p>Draft that a person wrote</p></div><button>Post</button></form>
<section><span id="to">Message to the team</span><div role="textbox" contenteditable="true" aria-labelledby="to"></div><button>Send</button></section>
<label><span id="co">Company name</span><input name="company" aria-labelledby="co"></label>
</main>`);
        const comment = snap.forms.find((f) => f.id === "comment")!;
        expect(comment.fields.map((f) => [f.type, f.name, f.label, f.required])).toEqual([
            ["text", "title", undefined, true],
            ["textarea", undefined, "Comment body", true],
        ]);
        const loose = snap.forms.filter((f) => f.id === FORMLESS_ID).flatMap((f) => f.fields);
        expect(loose.map((f) => [f.type, f.label])).toEqual(expect.arrayContaining([["textarea", "Message to the team"], ["text", "Company name"]]));
        expect(snap.interactiveElements).toEqual(expect.arrayContaining([{ role: "textbox", name: "Comment body", tagName: "div" }, { role: "textbox", name: "Message to the team", tagName: "div" }]));
        expect(JSON.stringify(snap)).not.toContain("Draft that a person wrote");
    });

    it("reads td header cells of a table head, and never takes a row header for a column header", async () => {
        const page = await browser.newPage();
        try {
            await page.setContent(`<main>
<table aria-label="Orders"><thead><tr><td>Name</td><td>Status</td></tr></thead><tbody><tr><td>Ann</td><td>open</td></tr></tbody></table>
<table aria-label="People"><tr><th scope="row">Alice</th><td>admin</td></tr><tr><th scope="row">Bob</th><td>user</td></tr></table>
<table aria-label="Quarters"><tr><td></td><th>Q1</th><th>Q2</th></tr><tr><th>Sales</th><td>3</td><td>4</td></tr></table>
</main>`);
            expect((await readStructures(page)).tables).toEqual([
                { name: "Orders", headers: ["Name", "Status"] },
                { name: "Quarters", headers: ["Q1", "Q2"] },
            ]);
            // The row opened to reach a record's page is the first one of the table's body, not its head.
            expect((await page.evaluate(markFirstRows))[0]).toBe("Ann open");
        } finally {
            await page.close();
        }
    });

    it("returns an empty reading instead of failing on a page it cannot read", async () => {
        const page = await browser.newPage();
        await page.close();
        const snap = await captureSnapshot(page);
        expect(snap).toMatchObject({ title: "", text: "", links: [], forms: [], interactiveElements: [] });
    });
});
