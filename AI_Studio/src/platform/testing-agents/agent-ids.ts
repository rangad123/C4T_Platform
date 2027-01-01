/** Its own file so the web app can read the report types without the server's agent catalogue. */
export const AGENT_IDS = ["api", "accessibility", "security", "chatbot", "responsive-ui", "localization", "ux", "performance", "test-generation"] as const;
export type AgentId = (typeof AGENT_IDS)[number];
