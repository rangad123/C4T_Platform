import { describe, expect, it } from "vitest";
import { parseRequirementsDeterministic, storedRequirementsText } from "../../../src/engine/requirements/parse.js";
import { requirementsForRunner } from "../../../src/platform/explore/task.js";

const stored = storedRequirementsText([
    { ref: "REQ-1", title: "Sign in", description: "A person signs in with email and password.", acceptanceCriteria: "- Wrong password shows an error\n- Five failures lock the account", priority: "high" },
    { ref: "REQ-2", title: "Cart total updates", description: "", acceptanceCriteria: "" },
]);
const request = { url: "https://shop.example", requirements: { name: "The project's requirements", text: stored } };
const older = { capabilities: {} };
const newer = { capabilities: { storedRequirements: true } };

describe("requirements sent to a runner", () => {
    it("a runner that reads the stored form gets it unchanged", () => {
        expect(requirementsForRunner(request, newer)).toBe(request);
    });

    it("an older runner gets the one-line form the platform sent before, every requirement kept", () => {
        const sent = requirementsForRunner(request, older);
        expect(sent.requirements.text).toBe(
            "Requirements\n\n" +
                "REQ-1: Sign in A person signs in with email and password. Acceptance criteria: Wrong password shows an error Five failures lock the account\n" +
                "REQ-2: Cart total updates",
        );
        expect(parseRequirementsDeterministic(sent.requirements.text).map((r) => r.id)).toEqual(["REQ-1", "REQ-2"]);
        expect(sent.url).toBe(request.url);
    });

    it("an uploaded document and a request without requirements go as they are", () => {
        const doc = { requirements: { name: "spec.docx", text: "The cart shows a total.\nThe total includes tax." } };
        expect(requirementsForRunner(doc, older)).toEqual(doc);
        const none = { url: "https://shop.example" };
        expect(requirementsForRunner(none, older)).toBe(none);
    });
});
