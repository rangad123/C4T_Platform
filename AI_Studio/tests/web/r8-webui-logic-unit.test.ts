/** Round 8 (webui): a code run is followed past a failed look, a failed status read is not "off", renamed accounts keep no secrets (no browser). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";

// The web modules are imported by file path: the server's tsc (which runs over tests/) cannot read JSX, nor the web project's imports.
const web = (path: string) => import(/* @vite-ignore */ fileURLToPath(new URL(`../../web/src/features/${path}`, import.meta.url))) as Promise<Record<string, (...a: never[]) => unknown>>;
const tsx = (path: string) => web(`${path}.tsx`);
const { loadSecurityStatus } = (await web("security/security.ts")) as unknown as { loadSecurityStatus: () => Promise<{ enabled: boolean; problem?: string }> };

const realFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = realFetch;
    vi.useRealTimers();
});
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("the run a code save started (features/code/RunStatus.tsx)", () => {
    it("is still followed after one look fails, and ends as the run did", async () => {
        vi.useFakeTimers();
        let looks = 0;
        globalThis.fetch = (async (url: string) => {
            if (url.endsWith("/test-generation/j1")) return ++looks === 1 ? json(502, { error: "Bad gateway" }) : json(200, { status: "COMPLETED", error: null });
            if (url.endsWith("/tests/t1")) return json(200, { validationStatus: "VALIDATED", validationReason: null });
            return json(404, { error: "Not found" });
        }) as typeof fetch;
        const { followCodeRun } = (await tsx("code/RunStatus")) as unknown as { followCodeRun: (j: string, t: string, on: (p: { kind: string }) => void) => () => void };
        const phases: string[] = [];
        const stop = followCodeRun("j1", "t1", (p) => phases.push(p.kind));
        await vi.advanceTimersByTimeAsync(20_000);
        stop();
        expect(phases[0]).toBe("unread");
        expect(phases).not.toContain("broken");
        expect(phases.at(-1)).toBe("passed");
    });

    it("stops as \"Run stopped\" when the run is gone (404) or no longer readable (403), without asking again", async () => {
        const { followCodeRun } = (await tsx("code/RunStatus")) as unknown as { followCodeRun: (j: string, t: string, on: (p: { kind: string }) => void) => () => void };
        for (const status of [404, 403]) {
            vi.useFakeTimers();
            let looks = 0;
            globalThis.fetch = (async (url: string) => (url.endsWith("/test-generation/j2") && looks++, json(status, { error: status === 404 ? "Job not found" : "You cannot see this run" }))) as typeof fetch;
            const phases: string[] = [];
            const stop = followCodeRun("j2", "t2", (p) => phases.push(p.kind));
            await vi.advanceTimersByTimeAsync(60_000);
            stop();
            expect(phases).toEqual(["broken"]);
            expect(looks).toBe(1);
            vi.useRealTimers();
        }
    });
});

describe("whether security assessment is on (features/security/security.ts)", () => {
    it("is not answered as off when the status could not be read", async () => {
        globalThis.fetch = (async () => json(500, { error: "The server could not answer." })) as typeof fetch;
        const s = await loadSecurityStatus();
        expect(s.enabled).toBe(false);
        expect(s.problem).toBeTruthy();
    });

    it("is off, with no problem, when the server has no module (404)", async () => {
        globalThis.fetch = (async () => json(404, { error: "Not found" })) as typeof fetch;
        const s = await loadSecurityStatus();
        expect(s).toEqual({ enabled: false });
    });
});

describe("renaming test accounts (features/identity/TestAccountsPanel.tsx)", () => {
    const saved = (name: string) => ({ name, username: `${name}@example.com`, hasPassword: true, hasTotp: true, hasApiToken: true });
    const row = (name: string, key: number) => ({ ...saved(name), password: "", totpSecret: "", clearTotp: false, apiToken: "", clearApiToken: false, key, loaded: saved(name) });
    type Row = ReturnType<typeof row>;

    it("does not hand one account the other's saved secrets when two names are swapped", async () => {
        const { renameRow, accountsBody } = (await tsx("identity/TestAccountsPanel")) as unknown as { renameRow: (r: Row, n: string) => Row; accountsBody: (rows: Row[]) => { roles: Array<Record<string, unknown>> } };
        const swapped = [renameRow(row("admin", 0), "user"), renameRow(row("user", 1), "admin")];
        // Nothing is saved under the new names as far as the screen is concerned, so a password must be typed again...
        expect(swapped.map((r) => r.hasPassword)).toEqual([false, false]);
        // ...and the server, which keeps what is left out under the account's name, is told to keep no secret of the other account.
        for (const r of accountsBody(swapped.map((r) => ({ ...r, password: "typed" }))).roles) {
            expect(r.totpSecret).toBe("");
            expect(r.apiToken).toBe("");
        }
    });

    it("keeps the saved secrets of an account that was not renamed, or was renamed back", async () => {
        const { renameRow, accountsBody } = (await tsx("identity/TestAccountsPanel")) as unknown as { renameRow: (r: Row, n: string) => Row; accountsBody: (rows: Row[]) => { roles: Array<Record<string, unknown>> } };
        const back = renameRow(renameRow(row("admin", 0), "admin2"), "admin");
        expect(back.hasPassword && back.hasTotp && back.hasApiToken).toBe(true);
        const [r] = accountsBody([back]).roles;
        expect(r).toEqual({ name: "admin", username: "admin@example.com" });
    });
});
