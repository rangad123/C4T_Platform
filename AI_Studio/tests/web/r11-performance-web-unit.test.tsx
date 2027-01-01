/**
 * The Performance agent's page without a browser (web/src/features/agent-workspace/agents/performance.tsx): one sentence, one row per kind
 * of problem, the rest in one line, and every number, every check with no timing and its reason in folds whose counts match their rows.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { gapsOf, problemsOf } from "../../src/platform/agent-outcomes/performance-problems.js";

const answers = new Map<string, unknown>();
vi.mock("../../web/src/lib/hooks.js", async (original) => ({
    ...(await original<object>()),
    useFetch: (path: string | null) => ({ data: path === null ? undefined : [...answers].find(([k]) => path.includes(k))?.[1], error: undefined, loading: false, reload: async () => {} }),
    useOnFinish: () => {},
}));
// The run's stages need a whole job; the page's own part is under test.
vi.mock("../../web/src/components/JobProgress.js", () => ({ JobProgress: () => null }));
const { view } = await import("../../web/src/features/agent-workspace/agents/performance.js");

const ms = (metric: string, value: number, budget?: number) => ({ metric, value, unit: "ms", ...(budget ? { budget } : {}) });
const page = (path: string, lcp: number, cls = 0, extra: object = {}) => ({ testId: `p${path}${JSON.stringify(extra)}`, jobId: "j", path, title: path, signedIn: false, verdict: cls > 0.1 ? "over" : "within", note: null, metrics: [ms("lcp", lcp, 2500), { metric: "cls", value: cls, unit: "score", budget: 0.1 }], ...extra });
const call = (endpoint: string, p95: number) => ({ testId: `c${endpoint}`, jobId: "j", endpoint, verdict: "within", note: null, metrics: [ms("p50", p95 / 2), ms("p95", p95, 1000)] });
const load = (endpoint: string) => ({ ...call(endpoint, 1), testId: `l${endpoint}`, metrics: [{ metric: "load_users", value: 10, unit: "users" }, ms("load_p95", 58, 1000)] });
const gone = (x: object, note: string) => ({ ...x, verdict: "not-measured", metrics: [], note });
function show(rows: { pages?: object[]; calls?: object[]; load?: object[] }, job: object = { jobId: "j", status: "COMPLETED", createdAt: "2026-12-30T10:00:00.000Z" }) {
    const o = { runs: 1, pages: [], calls: [], load: [], ...rows };
    answers.set("/outcome", { ...o, problems: problemsOf(o as never), notMeasured: gapsOf(o as never) });
    answers.set("/runs", [job]);
    return renderToStaticMarkup(createElement(view.Outcome!, { projectId: "p1" })).replaceAll("<!-- -->", "");
}
const count = (html: string, re: RegExp) => (html.match(re) ?? []).length;
beforeEach(() => answers.clear());

const LIVE = {
    pages: [page("/", 280, 0.123), page("/products", 250, 0.123), ...["/a", "/b", "/c"].map((p) => page(p, 210)), gone(page("/account", 0, 0, { signedIn: true }), "Could not sign in as the default account: the sign-in form was still shown."), gone(page("/cart", 0, 0, { signedIn: true }), "Could not sign in as the default account: the sign-in form was still shown.")],
    calls: [call("GET /api/a", 58), call("GET /api/b", 91)],
    load: [load("GET /api/csrf"), gone(load("GET /api/me"), "Load check skipped: a single request answered HTTP 401, so the endpoint was not put under load.")],
};

describe("the page, from little to much", () => {
    it("says what to fix once, where, and how fast the rest is", () => {
        const out = show(LIVE);
        expect(out).toContain("1 thing to fix");
        expect(count(out, /data-testid="performance-problem"/g)).toBe(1);
        expect(count(out, /Content jumps while the page loads/g)).toBe(1);
        expect(out).toContain("2 pages: /, /products");
        expect(out).toContain("Layout stability 0.123 (target: 0.1 or less)");
        expect(out).toContain("The rest is fine: 3 pages show their main content within 0.3 seconds, 2 API calls usually answer within 0.1 seconds and 1 API call stays fast with 10 people at once.");
        expect(out).toContain("from the computer that ran the agent");
        expect(out).not.toMatch(/budget|median/i);
    });

    it("folds the numbers, each count matching its rows, and names what was not timed with why and what to do at the top", () => {
        const out = show(LIVE);
        for (const [label, id, n] of [["Page speeds (5)", "performance-pages", 5], ["API speeds (2)", "performance-calls", 2], ["With 10 users at once (1)", "performance-load", 1]] as const) {
            expect(out).toContain(label);
            expect(count(out.split(`data-testid="${id}"`)[1]!.split("</table>")[0]!.split("<tbody>")[1]!, /<tr>/g), id).toBe(n);
        }
        expect(out).toContain("Not measured (3)");
        expect(count(out.split('data-testid="performance-not-measured"')[1]!.split("</ul>")[0]!, /<li/g)).toBe(3);
        expect(out).toContain("3 of 11 checks gave no timing");
        expect(out).toContain("2 pages: the agent could not sign in. Check the username and password in Settings → Sign-in, then run the agent again.");
        expect(out).toContain("1 load check: the application asked for a sign-in. Add or check the bearer token");
        expect(out.indexOf("gave no timing")).toBeLessThan(out.indexOf("1 thing to fix"));
    });

    it("says Nothing to fix only when everything was timed, and never when nothing was", () => {
        expect(show({ pages: [page("/", 200)] })).toContain(">Nothing to fix<");
        expect(show({ pages: [page("/", 200), LIVE.pages[5]!] })).toContain(">Nothing to fix in what was timed<");
        expect(show({ pages: [page("/", 200)] }, { jobId: "j", status: "FAILED", createdAt: "2026-12-30T10:00:00.000Z" })).toContain(">Nothing to fix in what was timed<");
        const none = show({ pages: [LIVE.pages[5]!] });
        expect(none).toContain(">Nothing was timed<");
        expect(none).not.toContain("Nothing to fix");
    });
});
