/**
 * A real platform with Crowd4Test sign-ins (a stand-in Crowd4Test API on a local port, as tests/engine/intel/explorer-knowledge.test.ts does) for the
 * project knowledge route tests: an admin, a member who may only read, a member who may do everything (AI usage included), and a person
 * of another organisation who is no member.
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../../src/config.js";
import { PERMISSIONS } from "../../src/platform/auth/permissions.js";
import { bootstrap, type Platform } from "../../src/platform/bootstrap.js";
import { buildServer } from "../../src/platform/server.js";

type App = Awaited<ReturnType<typeof buildServer>>;
const KEY = "project-knowledge-key-7b2e90aa";
const PAGE = { "x-requested-with": "ai-studio" };

export interface RouteWorld {
    platform: Platform;
    app: App;
    as(token: string, method: string, url: string, payload?: unknown): Promise<{ status: number; body: any; raw: string }>;
    asKey(method: string, url: string, payload?: unknown): Promise<{ status: number; body: any }>;
    personOf(token: string): Promise<string>;
    close(): Promise<void>;
}

const c4t = (id: string, role: string, permissions: readonly string[], organisationId: string | null = null) => ({
    status: 200,
    body: { data: { user: { id, email: `${id}@people.example`, role, status: "ACTIVE", firstName: id, lastName: "Person", emailVerified: true, permissions, organisationId } } },
});

export async function routeWorld(prefix: string): Promise<RouteWorld> {
    const accounts = new Map<string, { status: number; body: unknown }>();
    const api = http.createServer((req, res) => {
        const token = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
        const answer = req.url === "/v1/auth/me" ? accounts.get(token) : undefined;
        res.writeHead(answer?.status ?? 401, { "content-type": "application/json" });
        res.end(JSON.stringify(answer?.body ?? { error: { message: "Invalid access token" } }));
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    const port = (api.address() as AddressInfo).port;
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "LLM_API_KEY"]) process.env[k] = "";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const platform = bootstrap(loadConfig({ DATA_DIR: dir, SCHEDULER_ENABLED: "false", WORKER_EMBEDDED: "false", API_KEY: KEY, SECRET_KEY: "project-knowledge-secret-0123456789", C4T_API_ORIGIN: `http://127.0.0.1:${port}`, C4T_SITE_URL: "https://crowd4test.example" } as never));
    const app = await buildServer(platform);
    await app.ready();
    accounts.set("t-admin", c4t("ada", "ADMIN", []));
    accounts.set("t-viewer", c4t("vic", "CUSTOMER", ["ai_studio.access"], "org-a"));
    accounts.set("t-usage", c4t("ula", "CUSTOMER", PERMISSIONS, "org-a"));
    accounts.set("t-outsider", c4t("oto", "CUSTOMER", PERMISSIONS, "org-b"));
    const parse = (b: string) => (b && /^[[{]/.test(b) ? JSON.parse(b) : b);
    const as = (token: string, method: string, url: string, payload?: unknown) =>
        app
            .inject({ method: method as "GET", url, headers: { cookie: `c4t_access=${token}`, ...(method === "GET" ? {} : PAGE) }, ...(payload !== undefined ? { payload: payload as object } : {}) })
            .then((r) => ({ status: r.statusCode, body: parse(r.body), raw: r.body }));
    const asKey = (method: string, url: string, payload?: unknown) =>
        app.inject({ method: method as "GET", url, headers: { "x-api-key": KEY }, ...(payload !== undefined ? { payload: payload as object } : {}) }).then((r) => ({ status: r.statusCode, body: parse(r.body) }));
    return {
        platform,
        app,
        as,
        asKey,
        personOf: async (token) => (await as(token, "GET", "/api/auth/state")).body.me.id,
        close: async () => {
            await app.close();
            await new Promise((r) => api.close(r));
            fs.rmSync(dir, { recursive: true, force: true });
        },
    };
}

/** A project of org-a with the viewer and the usage person as members; returns its id. */
export async function memberProject(w: RouteWorld, name: string): Promise<string> {
    const id = (await w.asKey("POST", "/api/projects", { name, organizationId: "org-a", platforms: ["web"], testingModes: ["agent"] })).body.id as string;
    for (const t of ["t-viewer", "t-usage"]) {
        const r = await w.as("t-admin", "POST", `/api/projects/${id}/members`, { personId: await w.personOf(t) });
        if (r.status !== 201) throw new Error(`member not added: ${r.status} ${r.raw}`);
    }
    return id;
}
