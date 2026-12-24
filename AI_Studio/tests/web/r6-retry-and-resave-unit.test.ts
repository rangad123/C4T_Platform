/** Round 6 (webui): a refused second half of a save can be saved again, and a failed config read is tried again (no browser). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveEnvironment, type Form } from "../../web/src/features/environments/environments.js";
import { followConfig } from "../../web/src/lib/hooks.js";

const realFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = realFetch;
    vi.useRealTimers();
});
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("a new environment whose sign-in is refused (features/environments/environments.ts saveEnvironment)", () => {
    it("is changed, not created again, on the next Save", async () => {
        const asked: string[] = [];
        const made = new Set<string>();
        globalThis.fetch = (async (url: string, init?: RequestInit) => {
            const method = init?.method ?? "GET";
            asked.push(`${method} ${url}`);
            if (method === "POST") {
                if (made.has("staging")) return json(400, { error: "This project already has an environment called “staging”." });
                made.add("staging");
                return json(201, { name: "staging" });
            }
            if (url.endsWith("/secrets")) return asked.filter((a) => a.endsWith("/secrets")).length === 1 ? json(400, { error: "The authenticator secret must be the base32 setup key." }) : json(200, {});
            return json(200, {});
        }) as typeof fetch;
        let form: Form = { editing: null, name: "staging", baseUrl: "https://staging.example.com", apiBaseUrl: "", production: false, useProjectAccounts: true, vars: [], username: "", password: "", totpSecret: "JBSWY1", apiToken: "", apiAuthHeader: "", clearSecrets: false, saved: { hasPassword: false, hasTotp: false, hasApiToken: false, hasApiAuthHeader: false } };
        // What the panel does with the form when the environment exists (the person then fixes the secret and presses Save again).
        const created = () => (form = { ...form, editing: form.name.trim() });
        await expect(saveEnvironment("p1", form, [], created)).rejects.toThrow(/base32/);
        form = { ...form, totpSecret: "JBSWY3DPEHPK3PXP" };
        await expect(saveEnvironment("p1", form, [], created)).resolves.toBe("staging");
        expect(asked.filter((a) => a.startsWith("POST"))).toHaveLength(1);
        expect(asked).toContain("PUT /api/projects/p1/environments/staging");
    });
});

describe("the server's capabilities (lib/hooks.ts useConfig)", () => {
    it("are read again after a failed read, so a page waiting for them does not wait for good", async () => {
        vi.useFakeTimers();
        let calls = 0;
        globalThis.fetch = (async () => (++calls === 1 ? new Response("<html>Bad gateway</html>", { status: 502 }) : json(200, { aiReady: true }))) as typeof fetch;
        let got: unknown;
        const stop = followConfig((c) => (got = c), 3000);
        await vi.advanceTimersByTimeAsync(3100);
        stop();
        expect(calls).toBe(2);
        expect(got).toEqual({ aiReady: true });
    });
});
