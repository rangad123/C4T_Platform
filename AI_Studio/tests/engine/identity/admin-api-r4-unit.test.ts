/**
 * r4-bps-5 (audit-r4-bps.md): the Practice Store's ADMIN_API bug, GET /api/admin/orders answered 200 to every account. The survey saw
 * 2xx for admin and customer2, so a refusal check needed evidence of who is lesser; it looked only for the exact page /admin/orders, which
 * discovery never opened. Now the API document's own words (its address /api/admin/orders, tag admin, a documented 403) name the
 * admin account, and an admin-only page discovery did reach (/admin) counts too. The document is the store's own (buildOpenApi).
 * Scripted requests only: no browser, no app.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseOpenApi } from "../../../src/engine/api/openapi.js";
import { generateApiAccessSpecs, surveyApiAccess, surveyEndpoint, type ApiAccessRow, type ApiRequester, type Reach, type RoleLogin } from "../../../src/engine/identity/access.js";

const BASE = "http://127.0.0.1:18087";
const DOC = parseOpenApi(JSON.parse(readFileSync(new URL("../../fixtures/practice-store-admin.openapi.json", import.meta.url), "utf8")), `${BASE}/openapi.json`).operations;
const ROLES: RoleLogin[] = [
    { name: "admin", username: "admin@practice.test", password: "pw" },
    { name: "customer2", username: "otp@practice.test", password: "pw" },
];
/** The buggy store: /api/admin/orders answers every account; /api/admin/users still refuses the customer. */
const ANSWERS: Record<string, Record<string, number>> = {
    "/api/admin/orders": { anonymous: 401, admin: 200, customer2: 200 },
    "/api/admin/users": { anonymous: 401, admin: 200, customer2: 403 },
};
const as = (who: string): ApiRequester => ({ get: async (url) => ({ status: () => ANSWERS[new URL(url).pathname]?.[who] ?? 404 }) });
const sessions = new Map(["anonymous", "admin", "customer2"].map((w) => [w, as(w)]));
const survey = () => surveyApiAccess(as("anonymous"), BASE, DOC.flatMap((a) => surveyEndpoint(a) ?? []), ROLES, 12, sessions);
const titles = (rows: ApiAccessRow[], reach?: Reach[]) => generateApiAccessSpecs(rows, { maxSpecs: 8, ...(reach ? { reach } : {}) }).map((s) => s.title);
const CUSTOMER_ORDERS = "“customer2” account: cannot call GET /api/admin/orders";

describe("r4-bps-5: an admin API every account can call", () => {
    it("the survey keeps what the API document says of each endpoint", async () => {
        const row = (await survey()).find((r) => r.path === "/api/admin/orders")!;
        expect(row).toMatchObject({ status: ANSWERS["/api/admin/orders"], documented: [401, 403] });
        expect(row.about?.split(" | ")).toContain("admin");
    });

    it("gets a refusal check for the customer from the document naming the admin account, without any page reached", async () => {
        expect(titles(await survey())).toContain(CUSTOMER_ORDERS);
    });

    it("gets one from an admin-only page discovery did reach (/admin), when the document names no account", async () => {
        // The admin account named "ops": neither the address nor the document names it.
        const rows = (await survey()).map(({ status: { admin, ...rest }, ...r }) => ({ ...r, status: { ...rest, ops: admin! } }));
        const page = (who: string, ...extra: string[]): Reach => ({ who, pages: ["/", "/orders", ...extra].map((path) => ({ path, heading: path })) });
        expect(titles(rows)).not.toContain(CUSTOMER_ORDERS);
        expect(titles(rows, [page("anonymous"), page("ops", "/admin"), page("customer2")])).toContain(CUSTOMER_ORDERS);
        // a page every account reached is no evidence of who is lesser
        expect(titles(rows, [page("anonymous"), page("ops", "/admin"), page("customer2", "/admin")])).not.toContain(CUSTOMER_ORDERS);
        // only an admin area stands for what is under it: the user list /users says nothing of /api/users/me, which every account may call
        const me = { ...rows.find((r) => r.path === "/api/admin/orders")!, path: "/api/users/me", called: "/api/users/me" };
        expect(titles([me], [page("anonymous"), page("ops", "/users"), page("customer2")])).toEqual(["Not signed in: cannot call GET /api/users/me"]);
    });

    it("makes no check against an ordinary account the document names, nor without a documented 403", async () => {
        const rows = await survey();
        const orders = rows.find((r) => r.path === "/api/admin/orders")!;
        // "customer" is no role above another: the admin account is never made lesser by it
        const customers: ApiAccessRow = { ...orders, path: "/api/customers", called: "/api/customers", status: { anonymous: 401, admin: 200, customer: 200 }, about: "customer" };
        expect(titles([customers])).toEqual(["Not signed in: cannot call GET /api/customers"]);
        expect(titles([{ ...orders, documented: [401] }])).not.toContain(CUSTOMER_ORDERS);
    });
});
