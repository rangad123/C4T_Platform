/** The author's navigate step: an address on the application's own origin is stored as its path; any other address as given. */
import { describe, expect, it } from "vitest";
import { ownOriginPath } from "../../../src/engine/web/author.js";

const BASE = "http://127.0.0.1:7100";

describe("ownOriginPath", () => {
    it("stores the app's own absolute address as its path, query and hash kept as written", () => {
        expect(ownOriginPath(`${BASE}/notes/{{noteId}}?tab=shared#top`, BASE)).toBe("/notes/{{noteId}}?tab=shared#top");
        expect(ownOriginPath(`${BASE}`, `${BASE}/`)).toBe("/");
        expect(ownOriginPath("HTTP://127.0.0.1:7100/cart", BASE)).toBe("/cart");
        // The default port is the same origin.
        expect(ownOriginPath("https://shop.example:443/a", "https://shop.example/")).toBe("/a");
    });

    it("the stored path follows the application to a new address", () => {
        const stored = ownOriginPath(`${BASE}/orders/7`, BASE);
        expect(new URL(stored, "https://staging.example.com/").href).toBe("https://staging.example.com/orders/7");
    });

    it("keeps a relative address, and an off-origin one stays absolute", () => {
        expect(ownOriginPath("/register", BASE)).toBe("/register");
        expect(ownOriginPath("orders?x=1", BASE)).toBe("orders?x=1");
        expect(ownOriginPath("http://127.0.0.1:7150/admin", BASE)).toBe("http://127.0.0.1:7150/admin");
        expect(ownOriginPath("https://127.0.0.1:7100/", BASE)).toBe("https://127.0.0.1:7100/");
        expect(ownOriginPath("http://evil.example/x", BASE)).toBe("http://evil.example/x");
    });
});
