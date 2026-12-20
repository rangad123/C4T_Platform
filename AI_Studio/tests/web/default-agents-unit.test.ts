/** A new AI agent project and a new deploy token leave out the API Testing Agent while it cannot run (r4-walk-9, owner decision 37). */
import { describe, expect, it } from "vitest";
import { TESTING_AGENTS } from "../../src/platform/testing-agents/agents.js";
import { defaultAgents } from "../../web/src/features/testing-agents/defaults.js";
import { defaultTokenAgent } from "../../web/src/features/triggers/triggers.js";

const catalogue = TESTING_AGENTS;

describe("a new project's agents", () => {
    it("a web project starts without the API Testing Agent, which needs an OpenAPI address Create project does not ask for", () => {
        expect(defaultAgents(catalogue, ["web"])).toEqual(["accessibility", "security", "ux", "test-generation"]);
    });
    it("an Android project keeps its defaults", () => {
        expect(defaultAgents(catalogue, ["android"])).toEqual(["accessibility", "test-generation"]);
    });
});

describe("a new deploy token's agent", () => {
    it("is the first agent that can run, not the API agent while it needs input", () => {
        expect(defaultTokenAgent([{ id: "api", status: "needs-input" }, { id: "accessibility", status: "not-run" }, { id: "security", status: "done" }])).toBe("accessibility");
    });
    it("is the API agent once it has what it needs (an OpenAPI address or captured calls)", () => {
        expect(defaultTokenAgent([{ id: "api", status: "not-run" }, { id: "accessibility", status: "not-run" }])).toBe("api");
    });
    it("is the first agent when every agent needs input, and none when there are no agents", () => {
        expect(defaultTokenAgent([{ id: "api", status: "needs-input" }])).toBe("api");
        expect(defaultTokenAgent([])).toBeUndefined();
    });
});
