/**
 * The responsive engine works when it is loaded the way production loads it: through tsx (`node --import tsx src/main.ts`, the runner's
 * task process). Its page-side code once declared helpers that tsx wraps in `__name(...)`, so in production every page and size ended
 * "The checks stopped on this page at this size: page.evaluate: ReferenceError: __name is not defined" while every in-process test passed.
 *
 * The probe (tests/fixtures/responsive-probe.ts) runs runResponsiveChecks in a tsx child process on PF6's fixture app. Expected, from the
 * fixtures' CSS: every page is measured at every size (detect.ts, settle.ts), the breakpoints come from the page's CSS (breakpoints.ts),
 * the 600 px banner overflows on phones, and the dialog the button opens is cut off on phones (interactions.ts, detector 12).
 *
 * Launches Chromium, so under the browser lock:
 *   node scripts/with-lock.mjs browser -- npx vitest run tests/ci/responsive-under-tsx.test.ts
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

const TSX = path.resolve("node_modules/.bin/tsx");
type Report = { pages: Array<{ path: string; tested: string[]; notTested: Array<{ viewport: string; reason: string }> }>; findings: Array<{ kind: string; path: string; viewport: { id: string }; alsoAt?: Array<{ id: string }> }>; breakpoints?: { source: string } };

describe("the responsive engine loaded through tsx, as in production", () => {
    it("measures every page at every size, reads the CSS breakpoints and finds the phone defects", () => {
        const out = execFileSync(TSX, ["tests/fixtures/responsive-probe.ts"], { encoding: "utf8", timeout: 240_000, env: { ...process.env } });
        const line = out.split("\n").find((l) => l.startsWith("PROBE "));
        expect(line, out).toBeDefined();
        const r = JSON.parse(line!.slice("PROBE ".length)) as Report;
        expect(r.pages.map((p) => ({ path: p.path, tested: [...p.tested].sort(), notTested: p.notTested }))).toEqual(
            ["/breakpoint", "/overflow", "/modal"].map((p) => ({ path: p, tested: ["laptop", "mobile-m", "mobile-s"], notTested: [] })),
        );
        expect(r.breakpoints?.source).toBe("css");
        const sizes = (p: string, kinds: string[]) => r.findings.filter((f) => f.path === p && kinds.includes(f.kind)).flatMap((f) => [f.viewport.id, ...(f.alsoAt ?? []).map((v) => v.id)]);
        expect(sizes("/overflow", ["overflow-x", "offscreen"])).toEqual(expect.arrayContaining(["mobile-s", "mobile-m"]));
        expect(sizes("/overflow", ["overflow-x", "offscreen"])).not.toContain("laptop");
        expect(sizes("/modal", ["modal-overflow"]).length).toBeGreaterThan(0);
    }, 300_000);
});
