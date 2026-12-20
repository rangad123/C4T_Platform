/**
 * r4-bps-1: a step that waits for a browser event (a download, a file chooser, a popup) and whose click fails must not leave that wait
 * unawaited. Its rejection came seconds later with nobody listening, and Node ended the whole server with every job on it.
 * Browser-free: a stand-in page whose click fails and whose event wait rejects shortly after.
 */
import { afterEach, describe, expect, it } from "vitest";
import { StepSchema } from "../../../src/engine/spec/schema.js";
import { executeStep } from "../../../src/engine/web/interpreter.js";

const unhandled: unknown[] = [];
const listen = (e: unknown) => void unhandled.push(e);
afterEach(() => {
    process.off("unhandledRejection", listen);
    unhandled.length = 0;
});

function failingPage() {
    const target: Record<string, unknown> = {
        click: async () => {
            throw new Error("No element matches #missing");
        },
        evaluate: async () => false,
    };
    target.nth = () => target;
    target.filter = () => target;
    return {
        on: () => undefined,
        locator: () => target,
        waitForEvent: (name: string) => new Promise((_, reject) => setTimeout(() => reject(new Error(`Timeout waiting for event "${name}"`)), 30)),
    } as never;
}

const steps = {
    download: { action: "download", locator: { by: "css", value: "#missing" } },
    upload: { action: "upload", locator: { by: "css", value: "#missing" }, file: "generated-sample.png" },
    popup: { action: "click", locator: { by: "css", value: "#missing" }, opensPopup: true },
};

describe("a step that waits for a browser event while its click fails", () => {
    it.each(Object.entries(steps))("%s: fails with the click's error and leaves no rejection unhandled", async (_name, raw) => {
        process.on("unhandledRejection", listen);
        await expect(executeStep(failingPage(), StepSchema.parse(raw), {}, "http://127.0.0.1:1", 1_000)).rejects.toThrow(/No element matches #missing/);
        // The stand-in's wait rejects 30 ms after it starts: give it time to.
        await new Promise((r) => setTimeout(r, 150));
        expect(unhandled).toEqual([]);
    });
});
