/** A new project's testing agents, apart from the picker (testing-agents.tsx) so the fast tests can read them without React. */
import type { Platform } from "../../api.js";

export type AgentId = "api" | "accessibility" | "security" | "chatbot" | "responsive-ui" | "ux" | "performance" | "test-generation" | "localization";

/** What these read of an agent (TestingAgent in testing-agents.tsx). */
interface Fit {
    id: AgentId;
    available: boolean;
    platforms: readonly Platform[];
}

/** Whether an agent can be chosen for a project of these platforms. */
export const fitsPlatforms = (a: Fit, platforms: readonly Platform[]) => a.available && a.platforms.some((p) => platforms.includes(p));

/**
 * The agents a new project starts with: what an exploration ran before agents existed, for the platform, without the API Testing Agent.
 * It needs an OpenAPI address, which Create project does not ask for, so it would start as "Needs input";
 * it is one tick away in Settings, General, Testing agents.
 */
export function defaultAgents(all: readonly Fit[], platforms: readonly Platform[]): AgentId[] {
    const wanted: AgentId[] = ["accessibility", "security", "ux", "test-generation"];
    const fit = all.filter((a) => wanted.includes(a.id) && fitsPlatforms(a, platforms)).map((a) => a.id);
    return fit.length ? fit : ["test-generation"];
}
