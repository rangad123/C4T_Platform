/**
 * Screen review and visual baselines (improvements lane `vision`), without a browser or a model:
 *  - both kinds of check prove they stayed on their page before judging or comparing it, so a redirect is "not checked", never mislabelled;
 *  - "Everything" makes no more screen reviews than the job may send pictures for;
 *  - the judge is told the page's address path, title and script-error count;
 *  - an identical picture with the same question in the same project is answered from the response cache, never across projects;
 *  - a not-ok verdict that names no problem is a note, not a finding; a long list of problems is still a verdict.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { LlmClient } from "../../../src/engine/llm/provider.js";
import type { AppModel } from "../../../src/engine/understanding/app-model.js";
import { generateVisionSpecs } from "../../../src/engine/vision/specs.js";
import { judgePrompt, PAGE_FACTS_MARK, VerdictSchema, VISION_MAX_IMAGES_PER_JOB, weigh } from "../../../src/engine/vision/verdict.js";
import { generateVisualSpecs } from "../../../src/engine/visual/baseline.js";
import { JobResponseCache, type ResponseCacheStore } from "../../../src/platform/ai/llm-response-cache.js";

const ORIGIN = "http://shop.test";
const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet"];
const paths = ["/", ...words.flatMap((a) => words.slice(0, 6).map((b) => `/${a}-${b}`))];
const model = {
    origin: ORIGIN,
    authentication: { loggedIn: false, required: false, mechanisms: [] },
    pages: paths.map((p) => ({ url: ORIGIN + p, path: p, title: p, type: p === "/" ? "home" : "other", depth: 1, status: 200, headings: [], forms: [], components: [], links: [], aria: "", text: "", apiCalls: [], revealed: [], consoleErrors: [] })),
} as unknown as AppModel;

describe("checks stay on their page", () => {
    it("a screen review and a baseline assert the address before the screenshot (none for /)", () => {
        const vision = generateVisionSpecs(model, { maxPages: 5 });
        const visual = generateVisualSpecs(model, { maxPages: 5 });
        for (const s of [...vision, ...visual]) {
            const path = (s.steps[0] as { url: string }).url;
            const checks = s.steps.map((x) => (x.action === "assert" ? x.check : x.action));
            expect(checks).toEqual(path === "/" ? ["navigate", s.type === "vision" ? "looksRight" : "screenshot"] : ["navigate", "wait", "urlPattern", s.type === "vision" ? "looksRight" : "screenshot"]);
        }
        expect(vision.some((s) => s.steps.length === 4)).toBe(true);
    });

    it("all pages (Everything) still means no more screen reviews than the job may send pictures for", () => {
        expect(paths.length).toBeGreaterThan(VISION_MAX_IMAGES_PER_JOB);
        expect(generateVisionSpecs(model, { maxPages: Infinity, perTypeScale: Infinity })).toHaveLength(VISION_MAX_IMAGES_PER_JOB);
    });
});

describe("the judge's page facts", () => {
    it("are said apart from what to check, and a page without any reads as before", () => {
        const prompt = judgePrompt({ expected: `the cart total\n${PAGE_FACTS_MARK}${JSON.stringify({ path: "/cart", title: "Your cart", consoleErrors: 2 })}`, context: "WEB-001, step 2" });
        expect(prompt).toContain("What to check on this screen: the cart total\n");
        expect(prompt).toContain('Facts about the page (from the browser, not from the picture): address path /cart; title "Your cart"; 2 script error(s) logged while it loaded');
        expect(judgePrompt({ expected: `${PAGE_FACTS_MARK}${JSON.stringify({ path: "/" })}` })).toMatch(/^General check: does this screen look right\?\nFacts about the page.*address path \/\n/);
        expect(judgePrompt({ expected: "" })).toBe("General check: does this screen look right?\nDoes the screen look right?");
    });
});

describe("screen review answers are kept by picture", () => {
    const Verdict = z.object({ ok: z.boolean(), confidence: z.string(), problems: z.array(z.string()) });
    const rows = new Map<string, string>();
    const store = {
        get: async (p: string, k: string) => (rows.has(`${p}|${k}`) ? { answer: JSON.parse(rows.get(`${p}|${k}`)!), inputTokens: 1, outputTokens: 1 } : undefined),
        put: async (p: string, k: string, _c: string, a: unknown) => (rows.set(`${p}|${k}`, JSON.stringify(a)), true),
    } as unknown as ResponseCacheStore;
    let calls = 0;
    const inner: LlmClient = {
        modelName: "vision-model",
        model: undefined as never,
        usage: { inputTokens: 0, outputTokens: 0 },
        text: async () => "",
        object: (async () => ({})) as LlmClient["object"],
        imageObject: (async () => {
            calls++;
            return { ok: false, confidence: "high", problems: ["The banner covers the total"] };
        }) as NonNullable<LlmClient["imageObject"]>,
    };
    const client = (projectId: string) => new JobResponseCache({ store, projectId, jobId: "j", secrets: [], modelName: "vision-model" }).wrap(inner);
    const ask = (bytes: number[], cacheAs?: "vision") => ({ system: "judge", prompt: "Does the screen look right?", images: [{ data: Uint8Array.from(bytes), mediaType: "image/jpeg" as const }], schema: Verdict, ...(cacheAs ? { cacheAs } : {}) });

    it("the same picture and question in the same project is asked once; another picture, another project or no opt-in asks again", async () => {
        const a = await client("p1").imageObject!(ask([1, 2, 3], "vision"));
        const b = await client("p1").imageObject!(ask([1, 2, 3], "vision"));
        expect(b).toEqual(a);
        expect(calls).toBe(1);
        await client("p1").imageObject!(ask([1, 2, 4], "vision"));
        expect(calls).toBe(2);
        await client("p2").imageObject!(ask([1, 2, 3], "vision"));
        expect(calls).toBe(3);
        await client("p1").imageObject!(ask([1, 2, 3]));
        expect(calls).toBe(4);
    });
});

describe("the verdict's shape", () => {
    it("a not-ok verdict without a problem is a note; 13 problems, or one long one, are still a usable verdict", () => {
        expect(weigh(VerdictSchema.parse({ ok: false, confidence: "high" }))).toEqual({ kind: "note" });
        expect(weigh(VerdictSchema.parse({ ok: false, confidence: "high", problems: ["The banner covers the total"] }))).toEqual({ kind: "finding", severity: "medium" });
        expect(VerdictSchema.safeParse({ ok: false, confidence: "high", problems: Array.from({ length: 13 }, (_, i) => `Problem ${i + 1}`) }).success).toBe(true);
        expect(VerdictSchema.safeParse({ ok: false, confidence: "high", problems: ["x".repeat(501)] }).success).toBe(true);
    });
});
