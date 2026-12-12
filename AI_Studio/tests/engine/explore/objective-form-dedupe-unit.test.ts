/**
 * A form repeated on every page (a footer newsletter box) is one set of objectives, so its copies cannot fill the objective cap and push
 * out the forms found on one page only (quality round 2026-12-11, explore-2). No browser, no AI.
 */
import { describe, expect, it } from "vitest";
import { objectivesFrom } from "../../../src/engine/explore/objectives.js";
import { AppModelSchema } from "../../../src/engine/intel/model.js";
import { objectiveInputsOf } from "../../../src/engine/planning/planner.js";

const newsletter = { name: "newsletter", fields: [{ name: "email", label: "Email", type: "email", required: true }] };
const signup = {
    name: "signup",
    fields: [
        { name: "username", label: "Username", type: "text", required: true, minLength: 3 },
        { name: "age", label: "Age", type: "number", min: "18" },
        { name: "website", label: "Website", type: "url" },
    ],
};

describe("a form on every page", () => {
    it("gives one objective per field, and every field of a one-page form keeps its own", () => {
        const model = AppModelSchema.parse({
            pages: [
                ...Array.from({ length: 59 }, (_, i) => ({ id: `p${i}`, path: `/page-${String(i).padStart(2, "0")}`, forms: [newsletter] })),
                { id: "p-signup", path: "/signup", forms: [newsletter, signup] },
            ],
        });
        const { objectives, overCap } = objectivesFrom(objectiveInputsOf(model, []), [], [], { maxObjectives: 50, budget: { steps: 30, minutes: 10, tokens: 100_000 } });
        const about = (field: string) => objectives.filter((o) => o.kind === "constraint" && o.expected.includes(`"${field}"`));
        expect(about("Email")).toHaveLength(1);
        // Kept on the first page by address.
        expect(about("Email")[0]!.source.evidence).toBe("/page-00");
        for (const f of ["Username", "Age", "Website"]) expect(about(f)).toHaveLength(1);
        expect(overCap).toBe(0);
    });
});
