/**
 * The test writer's lookAtScreen (fast tier, no browser, no model): the picture is taken only after the run's stored secrets are covered,
 * the cover comes off again afterwards, no picture is sent when the cover fails, and what the model says back is masked like the
 * page's text.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const log: string[] = [];
const cover = { fail: false };
vi.mock("../../../src/engine/frames/shoot.js", () => ({
    coverSecretFields: async (_page: unknown, secrets: readonly string[]) => {
        log.push(`cover ${secrets.join(",")}`);
        if (cover.fail) throw new Error("a part of the page could not be checked for secrets");
        return async () => void log.push("uncover");
    },
}));
vi.mock("../../../src/engine/vision/judge.js", () => ({
    judgeImage: async () => {
        log.push("judge");
        return { state: "verdict", verdict: { ok: false, confidence: "high", problems: ["The banner shows the token tok-SECRET-1234 in plain text"] }, image: { width: 1, height: 1, bytes: 1, downscaled: false } };
    },
}));

const { makeLookAtScreen } = await import("../../../src/engine/vision/look.js");

const page = {
    url: () => "https://shop.test/settings/api",
    screenshot: async () => (log.push("shot"), Buffer.from("jpeg")),
};
const ctx = { emit: () => undefined } as never;
const look = (observations: string[]) =>
    makeLookAtScreen({ ctx, browser: {} as never, page: page as never, scenarioId: "WEB-001", observations, secrets: ["tok-SECRET-1234"] }) as unknown as {
        execute: (input: { question?: string }, options: unknown) => Promise<{ available: boolean; problems?: string[] }>;
    };

beforeEach(() => {
    log.length = 0;
    cover.fail = false;
});

describe("lookAtScreen", () => {
    it("covers the stored secrets before the picture, uncovers after, and masks what the model says", async () => {
        const observations: string[] = [];
        const out = await look(observations).execute({}, { toolCallId: "1", messages: [] });
        expect(log).toEqual(["cover tok-SECRET-1234", "shot", "uncover", "judge"]);
        expect(JSON.stringify(out)).not.toContain("tok-SECRET-1234");
        expect(observations.join(" ")).not.toContain("tok-SECRET-1234");
        expect(observations).toHaveLength(1);
    });

    it("sends no picture when the secrets cannot be covered", async () => {
        const out = await look([]).execute({}, { toolCallId: "1", messages: [] });
        cover.fail = true;
        log.length = 0;
        const refused = await look([]).execute({}, { toolCallId: "1", messages: [] });
        expect(out.available).toBe(true);
        expect(refused.available).toBe(false);
        expect(log).toEqual(["cover tok-SECRET-1234"]);
    });
});
