/** What a form is for, read from its fields: only a form with a name or email beside the password signs somebody in or up. */
import { describe, expect, it } from "vitest";
import { classifyForm } from "../../../src/engine/discovery/crawler.js";

const field = (type: string, label = "", name = "") => ({ type, label, name, required: false });
const form = (fields: ReturnType<typeof field>[], action = "https://h.test/account/security") => classifyForm({ fields, action, method: "post" });

describe("form purpose", () => {
    it("reads email with password as sign-in, and email with two passwords as sign-up", () => {
        expect(form([field("email", "Email"), field("password", "Password")], "https://h.test/session")).toBe("login");
        expect(form([field("email", "Email"), field("password", "Password"), field("password", "Confirm password")], "https://h.test/users")).toBe("signup");
    });

    it("does not read a change-password form as a sign-up", () => {
        expect(form([field("password", "Current password"), field("password", "New password"), field("password", "Confirm new password")])).toBe("other");
        expect(form([field("password", "New password"), field("password", "Repeat password")], "https://h.test/reset-password")).toBe("other");
    });

    it("does not read a password check on an account page as a sign-in", () => {
        expect(form([field("password", "Password")])).toBe("other");
        expect(form([field("email", "New email"), field("password", "Current password")])).toBe("other");
    });

    it("does not read an email address as a postal address: a contact form or newsletter box is not a checkout", () => {
        expect(form([field("text", "Your name"), field("email", "Email address"), field("textarea", "Message")], "https://h.test/contact")).toBe("contact");
        expect(form([field("email", "", "emailAddress")], "https://h.test/subscribe")).toBe("other");
        expect(form([field("text", "Web address"), field("text", "IP address")], "https://h.test/settings")).toBe("other");
        expect(form([field("email", "Email address"), field("text", "Street address")], "https://h.test/checkout")).toBe("checkout");
    });

    it("reads an enquiry form that asks for 'your query' as a contact form, not a search box (round 10)", () => {
        expect(form([field("text", "Name"), field("email", "Email"), field("tel", "Phone"), field("textarea", "Your query")], "https://h.test/enquiry")).toBe("contact");
        expect(form([field("text", "Name"), field("email", "Email"), field("text", "Query")], "https://h.test/support")).toBe("contact");
        // A search box, with or without its filters, stays one.
        expect(form([field("search", "Search")], "https://h.test/search")).toBe("search");
        expect(form([field("text", "", "q"), field("select", "Category")], "https://h.test/products")).toBe("search");
        expect(form([field("text", "Search query")], "https://h.test/")).toBe("search");
    });

    it("still reads the password-only second step of a sign-in as sign-in", () => {
        expect(form([field("password", "Password")], "https://h.test/login/password")).toBe("login");
    });

    it("reads a sign-up that asks for the password once as a sign-up (round 8)", () => {
        // Who you are and your email, then one password (GitHub, most SaaS sign-ups).
        expect(form([field("text", "Username", "login"), field("email", "Email"), field("password", "Password")], "https://h.test/users")).toBe("signup");
        expect(form([field("text", "Full name"), field("email", "Work email"), field("password", "Password")], "https://h.test/users")).toBe("signup");
        // Email and one password on a sign-up address (Devise's /users/sign_up too).
        expect(form([field("email", "Email"), field("password", "Password")], "https://h.test/signup")).toBe("signup");
        expect(form([field("email", "Email"), field("password", "Password")], "https://h.test/users/sign_up")).toBe("signup");
        expect(form([field("email", "Email"), field("password", "Password")], "https://h.test/create-account")).toBe("signup");
        // Sign-ins stay sign-ins: one name or email, also beside a workspace field or under a "users" address.
        expect(form([field("text", "Email or username"), field("password", "Password")], "https://h.test/users/sign_in")).toBe("login");
        expect(form([field("text", "Workspace"), field("email", "Email"), field("password", "Password")], "https://h.test/session")).toBe("login");
        expect(form([field("text", "Username"), field("password", "Password")], "https://h.test/")).toBe("login");
    });

    it("reads a multi-tenant sign-in (company, organisation or account name, email, one password) as a sign-in", () => {
        expect(form([field("text", "Company name"), field("email", "Email"), field("password", "Password")], "https://h.test/session")).toBe("login");
        expect(form([field("text", "Organization name", "org_name"), field("email", "Email"), field("password", "Password")], "https://h.test/session")).toBe("login");
        expect(form([field("text", "Account name"), field("email", "Email"), field("password", "Password")], "https://h.test/session")).toBe("login");
        // A real sign-up that asks who you are stays a sign-up.
        expect(form([field("text", "Full name", "name"), field("email", "Email"), field("password", "Password")], "https://h.test/users")).toBe("signup");
        expect(form([field("text", "Your name"), field("email", "Email"), field("password", "Password")], "https://h.test/users")).toBe("signup");
        // The most common sign-up of all: just "Name", email and one password.
        expect(form([field("text", "Name", "name"), field("email", "Email"), field("password", "Password")], "https://h.test/users")).toBe("signup");
    });
});

import { inIncludedPaths } from "../../../src/engine/discovery/crawler.js";

describe("the paths a crawl is limited to", () => {
    it("takes the page of a section written with a trailing slash", () => {
        expect(inIncludedPaths("/docs", ["/docs/"])).toBe(true);
        expect(inIncludedPaths("/docs/intro", ["/docs/"])).toBe(true);
        expect(inIncludedPaths("/blog", ["/docs/"])).toBe(false);
        expect(inIncludedPaths("/anything", ["/"])).toBe(true);
    });
});

import { sitemapUrls } from "../../../src/engine/discovery/crawler.js";

describe("the sitemap", () => {
    it("follows a sitemap index only to files on the application's own origin", async () => {
        const files: Record<string, string> = {
            "http://app.test/sitemap.xml": "<sitemapindex><sitemap><loc>http://app.test.evil.test/s.xml</loc></sitemap><sitemap><loc>http://app.test/s1.xml</loc></sitemap></sitemapindex>",
            "http://app.test/s1.xml": "<urlset><url><loc>http://app.test/a</loc></url></urlset>",
            "http://app.test.evil.test/s.xml": "<urlset><url><loc>http://app.test/leaked</loc></url></urlset>",
        };
        const asked: string[] = [];
        const session = { context: { request: { get: async (u: string) => (asked.push(u), { ok: () => u in files, text: async () => files[u] ?? "" }) } } };
        expect(await sitemapUrls(session as never, "http://app.test", 50)).toEqual(["http://app.test/a"]);
        expect(asked).not.toContain("http://app.test.evil.test/s.xml");
    });
});
