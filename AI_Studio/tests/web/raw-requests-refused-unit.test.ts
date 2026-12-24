/**
 * Raw requests (uploads, the script text, a storage backup) refuse like every other call: a proxy's HTML error with no status text
 * still gets a sentence, and a signed-out answer tells the sign-in gate. No browser: fetch answers as the server or proxy would.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { onSignInEnded } from "../../web/src/api.js";
import { fetchScriptText } from "../../web/src/features/code/code.js";
import { uploadTestFile } from "../../web/src/features/webpages/webpages.js";
import { uploadSchema } from "../../web/src/features/understanding/understanding.js";

afterEach(() => vi.unstubAllGlobals());
const file = new File([new Uint8Array(4)], "a.sql");
const html502 = () => new Response("<html>502 Bad Gateway</html>", { status: 502, headers: { "content-type": "text/html" } });

describe("raw requests refused", () => {
    it("never give an empty message for a proxy's page", async () => {
        vi.stubGlobal("fetch", async () => html502());
        for (const call of [() => uploadTestFile("p", file), () => uploadSchema("p", file), () => fetchScriptText("t")]) {
            const e = await call().catch((x: Error) => x);
            expect((e as Error).message.length).toBeGreaterThan(5);
        }
    });

    it("keep the file-too-large sentence and the server's own reason", async () => {
        vi.stubGlobal("fetch", async () => new Response("<html>413</html>", { status: 413 }));
        await expect(uploadTestFile("p", file)).rejects.toMatchObject({ message: "The file is too large." });
        vi.stubGlobal("fetch", async () => Response.json({ error: "Not a SQL file." }, { status: 400 }));
        await expect(uploadSchema("p", file)).rejects.toMatchObject({ message: "Not a SQL file." });
    });

    it("tell the sign-in gate when the session ended", async () => {
        const told = vi.fn();
        const off = onSignInEnded(told);
        vi.stubGlobal("fetch", async () => Response.json({ error: "Sign in first." }, { status: 401 }));
        await expect(uploadSchema("p", file)).rejects.toMatchObject({ status: 401 });
        off();
        expect(told).toHaveBeenCalled();
    });
});
