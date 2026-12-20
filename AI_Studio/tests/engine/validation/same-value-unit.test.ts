/**
 * A read-back value written another way is the same value (quality round 3 review, api-security-verify 7): a date read back as a
 * date-time without a zone is the same instant whatever the time zone of the machine that judges it. No browser.
 */
import { afterEach, describe, expect, it } from "vitest";
import { sameValueAs } from "../../../src/engine/validation/same-value.js";

const tz = process.env.TZ;
afterEach(() => {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
});

describe("the same value written another way", () => {
    it("a date and its midnight without a zone, on a machine east of UTC", () => {
        process.env.TZ = "Asia/Kolkata";
        expect(sameValueAs("2024-01-01", "2024-01-01T00:00:00")).toBe(true);
        expect(sameValueAs("2024-01-01", "2024-01-01 00:00:00")).toBe(true);
        expect(sameValueAs("2024-01-01T05:30:00+05:30", "2024-01-01T00:00:00Z")).toBe(true);
        expect(sameValueAs("2024-01-01", "2024-01-01T05:30:00")).toBe(false);
    });
});
