/**
 * Quality round 3 (security lane): the engine's read-only security checks and the form probes. Common sign-in cookie names are session
 * cookies; a site with no session cookie passes, and the analytics cookies a signed-in session holds are not its session; CORS reaches a separate API host and the 'null' origin; the markup probe needs
 * the kept handler; an upload stored under a new name is still found.
 */
import { describe, expect, it } from "vitest";
import { evaluateSecurity, loadSecurityRuntime, PROBE_ORIGIN, SESSION_COOKIE, type SecurityCall } from "../../../src/engine/security/checks.js";
import { generateSecuritySpecs } from "../../../src/engine/security/specs.js";
import { apiGenerator } from "../../../src/engine/generators/api.js";
import { TestSpecSchema } from "../../../src/engine/spec/schema.js";
import { INPUT_HELPER_SOURCE } from "../../../src/engine/inputs/checks.js";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";
import { modelFor } from "../../fixtures/checks-app.js";

const call = (over: Partial<SecurityCall> = {}): SecurityCall => ({ status: 200, headers: {}, text: "", url: "https://shop.test/", sent: {}, setCookies: [], ...over });

describe("session cookies (security-1)", () => {
    it("common sign-in cookie names count as session cookies", () => {
        for (const name of [".AspNetCore.Identity.Application", ".AspNetCore.Cookies", ".ASPXAUTH", "wordpress_logged_in_0a1b2c", "wordpress_sec_0a1b2c", "KEYCLOAK_IDENTITY", "remember_web_59ba36"]) expect(SESSION_COOKIE.test(name), name).toBe(true);
        expect(SESSION_COOKIE.test("theme")).toBe(false);
    });

    it("a page that sets no session cookie passes; a redirect could not be judged", async () => {
        await expect(evaluateSecurity("cookieFlags", [call({ setCookies: ["theme=dark; Path=/"] })])).resolves.toBeUndefined();
        await expect(evaluateSecurity("cookieFlags", [call({ status: 302, headers: { location: "/login" } })])).rejects.toThrow(/could not be judged/);
        await expect(evaluateSecurity("cookieFlags", [call({ setCookies: ["sid=1; HttpOnly; Secure; SameSite=Lax"] })])).resolves.toBeUndefined();
        expect(await evaluateSecurity("cookieFlags", [call({ setCookies: ["sid=1; Path=/"] })])).toMatch(/Cookie "sid" is missing HttpOnly/);
    });
});

describe("session cookies the signed-in session holds (review of security-1)", () => {
    const held = (cookies: Array<Record<string, unknown>>, url = "https://shop.test/") =>
        loadSecurityRuntime().secHeld(cookies.map((c) => ({ name: "x", domain: "shop.test", path: "/", httpOnly: false, secure: false, sameSite: "Lax", ...c })) as never, url);

    it("are judged next to what the answers set", async () => {
        const signedIn = call({ held: held([{ name: "sessionid" }, { name: "sid", domain: "sso.other.test" }, { name: "theme" }]) });
        expect(await evaluateSecurity("cookieFlags", [call(), signedIn], "httponly,secure,samesite")).toMatch(/^Security check failed: 1 session cookie not fully protected\n- \[medium\] Cookie "sessionid" is missing HttpOnly \(page scripts can read it\), Secure/);
        expect(await evaluateSecurity("cookieFlags", [call(), call({ held: held([{ name: "sessionid", httpOnly: true, secure: true }]) })], "httponly,secure,samesite")).toBeUndefined();
        await expect(evaluateSecurity("cookieFlags", [call(), call({ held: held([{ name: "theme" }]) })])).resolves.toBeUndefined();
        // Cookies analytics scripts set in the page look like sessions and are never HttpOnly: not the site's session.
        const scripts = held([{ name: "_hjSession_3456" }, { name: "_hjSession_1" }, { name: "s_sess" }, { name: "optimizelySession" }, { name: "connect.sid", httpOnly: true, secure: true }]);
        expect(await evaluateSecurity("cookieFlags", [call(), call({ held: scripts })], "httponly,secure,samesite")).toBeUndefined();
        // the values are never kept: only names and flags
        expect(held([{ name: "sessionid", value: "secret-v", sameSite: "None" }])).toEqual(["sessionid=1; Path=/; SameSite=None"]);
    });

    it("the check requests the home page signed in too", () => {
        const m = modelFor("https://shop.test", [{ path: "/", type: "home" }], [] as unknown as AppModel["apis"]);
        const spec = generateSecuritySpecs(m).find((s) => /Session cookies/.test(s.title))!;
        expect(spec.steps.filter((s) => s.action === "request").map((s) => (s as { auth?: string }).auth)).toEqual(["none", "default"]);
    });
});

describe("CORS (security-7)", () => {
    const model = (): AppModel =>
        modelFor("https://shop.test", [{ path: "/", type: "home" }], [
            { method: "GET", origin: "https://api.shop.test", path: "/v1/me", statuses: [200] },
            { method: "GET", origin: "https://tracker.example", path: "/collect", statuses: [200] },
        ] as unknown as AppModel["apis"]);
    const requests = (m: AppModel, apiOrigin?: string) =>
        generateSecuritySpecs(m, apiOrigin ? { apiOrigin } : {})
            .find((s) => /CORS/.test(s.title))!
            .steps.flatMap((s) => (s.action === "request" ? [`${s.path} ${s.headers?.Origin}`] : []));

    it("probes the project's API address (not other hosts) with a made-up origin and with Origin: null", () => {
        expect(requests(model(), "https://api.shop.test")).toEqual([`/ ${PROBE_ORIGIN}`, "/ null", `https://api.shop.test/v1/me ${PROBE_ORIGIN}`, "https://api.shop.test/v1/me null"]);
        expect(requests(model())).toEqual([`/ ${PROBE_ORIGIN}`, "/ null"]);
    });

    it("* with credentials, which browsers refuse, is a note of a passing test; beside a real hole it is listed with it", async () => {
        const wildcard = call({ url: "https://api.shop.test/v1/me", sent: { origin: PROBE_ORIGIN }, headers: { "access-control-allow-origin": "*", "access-control-allow-credentials": "true" } });
        const notes: unknown[] = [];
        const run = (calls: SecurityCall[]) => loadSecurityRuntime().secAssert(calls, "corsPolicy", undefined, (name, body) => void notes.push(name, JSON.parse(body)));
        await run([wildcard]);
        expect(notes).toEqual(["notes", [expect.stringMatching(/^Worth knowing: \/v1\/me sends Allow-Origin \* together with Allow-Credentials, which browsers refuse/)]]);
        const echo = call({ url: "https://api.shop.test/v1/you", sent: { origin: PROBE_ORIGIN }, headers: { "access-control-allow-origin": PROBE_ORIGIN } });
        await expect(run([wildcard, echo])).rejects.toThrow(/2 permissive cross-origin \(CORS\) settings\n- \[low\].*\n- \[info\]/);
        const spec = generateSecuritySpecs(model()).find((s) => /CORS/.test(s.title))!;
        expect(apiGenerator.render(TestSpecSchema.parse({ ...spec, testId: "API-001" }), { baseUrl: "https://shop.test" } as never).content).toMatch(/secAssert\(calls, "corsPolicy", undefined, \(name, body\) => test\.info\(\)\.attach\(name/);
    });

    it("'null' trusted with credentials is the null rule; an address that echoes every origin is reported once", async () => {
        const creds = { "access-control-allow-credentials": "true" };
        const nullAnswer = call({ url: "https://api.shop.test/v1/me", sent: { origin: "null" }, headers: { "access-control-allow-origin": "null", ...creds } });
        expect(await evaluateSecurity("corsPolicy", [call({ url: "https://api.shop.test/v1/me", sent: { origin: PROBE_ORIGIN } }), nullAnswer])).toBe(
            "Security check failed: 1 permissive cross-origin (CORS) setting\n- [high] /v1/me trusts the 'null' origin with credentials. Remove it from the allow-list.",
        );
        const echo = call({ url: "https://api.shop.test/v1/me", sent: { origin: PROBE_ORIGIN }, headers: { "access-control-allow-origin": PROBE_ORIGIN, ...creds } });
        expect(await evaluateSecurity("corsPolicy", [echo, nullAnswer])).toMatch(/^Security check failed: 1 permissive cross-origin \(CORS\) setting\n- \[high\] \/v1\/me echoes back any Origin and allows credentials/);
        // null without credentials reaches no more than *: nothing
        expect(await evaluateSecurity("corsPolicy", [call({ sent: { origin: "null" }, headers: { "access-control-allow-origin": "null" } })])).toBeUndefined();
    });
});

// A scripted page for the form probes: one search form whose result page writes what was typed through `render`.
function formPage(render: (typed: string) => string) {
    let typed = "";
    let html = "";
    const element = (attrs: string) => ({ attrs });
    const tags = () => [...html.matchAll(/<\w+\b([^>]*)>/g)].map((m) => element(m[1] ?? ""));
    const has = (attrs: string, name: string) => new RegExp(`(?:^|\\s)${name}(?:=|\\s|$)`, "i").test(attrs);
    const document = {
        body: { innerText: "Search" },
        querySelector: (sel: string) => {
            const want = [...sel.matchAll(/\[([\w-]+)\]/g)].map((m) => m[1]!);
            return tags().find((t) => want.every((w) => has(t.attrs, w))) ?? null;
        },
        // "[onmouseover]": the elements with that attribute, each with its attributes as written (name="value" or a bare name).
        querySelectorAll: (sel: string) =>
            tags()
                .map((t) => [...t.attrs.matchAll(/([^\s=]+)(?:="([^"]*)")?/g)].map((m) => ({ name: m[1]!, value: m[2] ?? "" })))
                .filter((attributes) => attributes.some((a) => `[${a.name}]` === sel))
                .map((attributes) => ({ attributes, getAttribute: (n: string) => attributes.find((a) => a.name === n)?.value ?? null })),
    };
    const loc: Record<string, unknown> = {
        nth: () => loc,
        first: () => loc,
        waitFor: async () => undefined,
        locator: () => loc,
        count: async () => 1,
        isVisible: async () => true,
        isEditable: async () => true,
        getAttribute: async () => null,
        fill: async (v: string) => void (typed = v),
        press: async () => void (html = render(typed)),
        click: async () => void (html = render(typed)),
    };
    return {
        url: () => "http://shop.test/search",
        goto: async () => void (html = ""),
        locator: () => loc,
        on: () => undefined,
        off: () => undefined,
        waitForLoadState: async () => undefined,
        waitForTimeout: async () => undefined,
        evaluate: async (fn: (arg?: unknown) => unknown, arg?: unknown) => {
            // inputForms: the one form, safe to probe
            if (arg === "safe" || arg === "all") return [{ index: 0, method: "get", label: "q", text: true, upload: false }];
            (globalThis as { document?: unknown }).document = document;
            try {
                return fn(arg);
            } finally {
                delete (globalThis as { document?: unknown }).document;
            }
        },
    };
}

describe("typed markup (security-9)", () => {
    const { inputAssert } = new Function(`${INPUT_HELPER_SOURCE}\nreturn { inputAssert };`)() as { inputAssert: (page: unknown, mode: string) => Promise<void> };
    const verdict = (render: (t: string) => string) => inputAssert(formPage(render), "safe nolimits").then(() => "passed", (e: Error) => e.message);

    it("a sanitizer that keeps <i data-*> but strips handlers is not reported", async () => {
        expect(await verdict((t) => `<p>Results for: ${t.replace(/\son\w+="[^"]*"/gi, "")}</p>`)).toBe("passed");
    });

    it("a page that writes the text as markup still is", async () => {
        expect(await verdict((t) => `<p>Results for: ${t}</p>`)).toMatch(/the form with the “q” field shows what you type as page markup/);
    });
});

describe("uploads stored under a new name (security-10)", () => {
    const { uploadLink } = new Function(`${INPUT_HELPER_SOURCE}\nreturn { uploadLink };`)() as { uploadLink: (page: unknown, origin: string) => Promise<string> };
    const page = (els: Array<{ tagName: string; href?: string; src?: string; textContent?: string }>) => ({
        evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => {
            (globalThis as { document?: unknown }).document = { querySelectorAll: () => els };
            try {
                return fn(arg);
            } finally {
                delete (globalThis as { document?: unknown }).document;
            }
        },
    });

    it("finds a same-origin link whose text names the file", async () => {
        expect(await uploadLink(page([{ tagName: "A", href: "http://shop.test/files/9f2e1.html", textContent: "c4t-probe.html" }]), "http://shop.test")).toBe("http://shop.test/files/9f2e1.html");
    });

    it("still finds the name in the address, and not a link elsewhere or an e-mail echo", async () => {
        expect(await uploadLink(page([{ tagName: "IMG", src: "http://shop.test/u/c4t-probe.html" }]), "http://shop.test")).toBe("http://shop.test/u/c4t-probe.html");
        expect(await uploadLink(page([{ tagName: "A", href: "https://cdn.other.test/x.html", textContent: "c4t-probe.html" }, { tagName: "A", href: "mailto:c4t-probe@example.test", textContent: "c4t-probe@example.test" }]), "http://shop.test")).toBe("");
    });
});

describe("an SVG on image upload fields (security-10, owner decision 8)", () => {
    const { inputAssert } = new Function(`${INPUT_HELPER_SOURCE}\nreturn { inputAssert };`)() as { inputAssert: (page: unknown, mode: string) => Promise<void> };
    /** An image upload form: it refuses files that are not images and lists the stored ones as <img>; `serve` answers a stored file. */
    function imageApp(accept: string, serve: (name: string) => Record<string, string>) {
        const stored: Array<{ name: string; body: string }> = [];
        const sent: string[] = [];
        let onResponse: ((r: unknown) => void) | undefined;
        let file: { name: string; mimeType: string; buffer: Buffer } | undefined;
        let shown = "";
        const loc: Record<string, unknown> = {
            nth: () => loc,
            first: () => loc,
            locator: () => loc,
            count: async () => 1,
            getAttribute: async (a: string) => (a === "accept" ? accept : null),
            fill: async () => undefined,
            setInputFiles: async (f: typeof file) => void (file = f),
            click: async () => {
                sent.push(file!.name);
                const ok = file!.mimeType.startsWith("image/");
                if (ok) stored.push({ name: file!.name, body: file!.buffer.toString() });
                onResponse?.({ request: () => ({ method: () => "POST" }), url: () => "http://shop.test/photos", status: () => (ok ? 200 : 415) });
            },
        };
        const page = {
            url: () => "http://shop.test/photos",
            goto: async (u: string) => {
                const s = stored.find((x) => u.endsWith("/u/" + x.name));
                shown = s && /image\/svg\+xml|text\/html/.test(serve(s.name)["content-type"] ?? "") ? s.body : "";
            },
            locator: (sel: string) => (sel === "[data-c4t-upload-probe]" ? { count: async () => (shown.includes("data-c4t-upload-probe") ? 1 : 0) } : loc),
            on: (ev: string, fn: (r: unknown) => void) => void (ev === "response" && (onResponse = fn)),
            off: () => void (onResponse = undefined),
            waitForLoadState: async () => undefined,
            waitForTimeout: async () => undefined,
            request: { get: async (u: string) => ({ ok: () => true, url: () => u, headers: () => serve(u.split("/u/")[1] ?? "") }) },
            evaluate: async (fn: (arg?: unknown) => unknown, arg?: unknown) => {
                if (arg === "all") return [{ index: 0, method: "post", label: "photo", text: false, upload: true }];
                (globalThis as { document?: unknown }).document = { querySelectorAll: () => stored.map((s) => ({ tagName: "IMG", src: "http://shop.test/u/" + s.name })) };
                try {
                    return fn(arg);
                } finally {
                    delete (globalThis as { document?: unknown }).document;
                }
            },
        };
        return { page, sent, stored };
    }
    const verdict = (page: unknown) => inputAssert(page, "all nolimits").then(() => "passed", (e: Error) => e.message);

    it("an image field whose SVG is served back inline from the site is a high finding; the file is inert apart from the marker", async () => {
        const app = imageApp("image/*", () => ({ "content-type": "image/svg+xml" }));
        const msg = await verdict(app.page);
        expect(msg).toMatch(/- \[high\] In the form with the “photo” field, an uploaded SVG image is served back from your site as a document/);
        expect(app.sent).toEqual(["c4t-probe.html", "c4t-image-probe.svg"]);
        const svg = app.stored.find((s) => s.name.endsWith(".svg"))!.body;
        expect(svg).toContain("data-c4t-upload-probe");
        expect(svg).not.toMatch(/<script|\son\w+=|javascript:|href=/i);
    });

    it("passes when the SVG is served as a download or with a sandboxing policy", async () => {
        expect(await verdict(imageApp("image/*", () => ({ "content-type": "image/svg+xml", "content-disposition": "attachment" })).page)).toBe("passed");
        expect(await verdict(imageApp("image/*", () => ({ "content-type": "image/svg+xml", "content-security-policy": "sandbox" })).page)).toBe("passed");
    });

    it("a field that does not take images gets no SVG", async () => {
        const app = imageApp(".pdf", () => ({ "content-type": "application/pdf" }));
        await verdict(app.page);
        expect(app.sent).toEqual(["c4t-probe.html"]);
    });
});
