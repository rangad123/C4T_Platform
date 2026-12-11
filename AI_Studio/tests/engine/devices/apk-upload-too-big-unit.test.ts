/**
 * An app file over the server's limit: the web says so in a plain sentence, whether the AI Studio server refused it (its own 413, JSON)
 * or the web server in front of it did (nginx's 413, an HTML page). No browser, no server: fetch answers as each of them would.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { uploadApk } from "../../../web/src/api.js";

const TOO_BIG = "This app file is too big for this server to accept.";
const apk = new File([new Uint8Array(10)], "shop.apk");

afterEach(() => vi.unstubAllGlobals());

describe("uploadApk refused for size", () => {
    it("explains the proxy's HTML 413 in a sentence", async () => {
        vi.stubGlobal("fetch", async () => new Response("<html><head><title>413 Request Entity Too Large</title></head><body><center><h1>413 Request Entity Too Large</h1></center><hr><center>nginx</center></body></html>", { status: 413, statusText: "Request Entity Too Large", headers: { "content-type": "text/html" } }));
        await expect(uploadApk("p1", apk)).rejects.toMatchObject({ status: 413, message: TOO_BIG });
    });

    it("explains the server's own body-limit 413 in the same sentence", async () => {
        vi.stubGlobal("fetch", async () => Response.json({ error: "Request body is too large" }, { status: 413 }));
        await expect(uploadApk("p1", apk)).rejects.toMatchObject({ status: 413, message: TOO_BIG });
    });

    it("keeps the server's reason for any other refusal", async () => {
        vi.stubGlobal("fetch", async () => Response.json({ error: "That doesn't look like an Android app (.apk) file." }, { status: 400 }));
        await expect(uploadApk("p1", apk)).rejects.toMatchObject({ status: 400, message: "That doesn't look like an Android app (.apk) file." });
    });
});
