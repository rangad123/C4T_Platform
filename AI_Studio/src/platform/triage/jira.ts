/**
 * Jira for a triage bug: create an issue in the project's Jira connection (Integrations), link an existing one, and read its
 * status. Never changes our status: Jira's status is stored beside the bug for people to see, and a person decides. Create and
 * link record an EXTERNAL_ISSUE decision.
 */
import { HttpError } from "../http/http-error.js";
import type { Block, IssueDraft } from "../issues/content.js";
import { TrackerError } from "../issues/http.js";
import { JiraProvider } from "../issues/jira.js";
import type { IntegrationStore } from "../issues/store.js";
import type { Sql } from "../db/sql.js";
import { TriageStore } from "./store.js";
import { bugRef } from "./types.js";

export const NO_JIRA = "Connect Jira in Integrations first.";
export const BAD_JIRA_KEY = "Enter a Jira issue key like SHOP-123.";
export const NO_JIRA_ISSUE = "This bug has no Jira issue yet.";
export const JIRA_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;

export interface TriageBugForJira {
    id: string;
    project_id: string;
    number: number;
    title: string;
    description: string | null;
    steps: string | null;
    expected: string | null;
    actual: string | null;
    environment: string | null;
    area: string | null;
    severity: string | null;
    priority: string | null;
    jira_key: string | null;
}

/** The project's Jira connection, or a 409 that says where to set one up. */
export function jiraFor(store: IntegrationStore, projectId: string): JiraProvider {
    const conn = store.list(projectId).find((i) => i.kind === "jira");
    const provider = conn && store.provider(conn.id);
    if (!(provider instanceof JiraProvider)) throw new HttpError(409, NO_JIRA);
    return provider;
}

/** Upstream failures are 502 with Jira's plain sentence, as for issues filed from a test (issues/routes.ts). */
const upstream = (e: unknown): never => {
    if (e instanceof TrackerError) throw new HttpError(502, e.message, { code: e.code, upstreamStatus: e.upstreamStatus });
    throw e;
};

export function bugDraft(bug: TriageBugForJira, bugUrl: string): IssueDraft {
    const blocks: Block[] = [{ t: "paragraph", text: bug.description?.trim() || "No description was given." }];
    const steps = (bug.steps ?? "")
        .split(/\r?\n/)
        .map((s) => s.replace(/^\s*(\d+[.)]|[-*])\s*/, "").trim())
        .filter(Boolean);
    if (steps.length) blocks.push({ t: "heading", text: "Steps to reproduce" }, { t: "list", items: steps, ordered: true });
    if (bug.expected?.trim()) blocks.push({ t: "heading", text: "Expected result" }, { t: "paragraph", text: bug.expected.trim() });
    if (bug.actual?.trim()) blocks.push({ t: "heading", text: "Actual result" }, { t: "paragraph", text: bug.actual.trim() });
    const facts = [
        bug.severity && `Severity: ${bug.severity}`,
        bug.priority && `Priority: ${bug.priority}`,
        bug.area && `Area: ${bug.area}`,
        bug.environment && `Environment: ${bug.environment}`,
    ].filter((x): x is string => Boolean(x));
    if (facts.length) blocks.push({ t: "list", items: facts });
    blocks.push({ t: "link", label: `Open ${bugRef(bug.number)} in AI Studio`, url: bugUrl });
    return { title: bug.title, labels: ["bug-triage"], blocks };
}

async function save(sql: Sql, bug: TriageBugForJira, jira: { key: string; url: string; status: string | null }, note: string, actorId: string | null): Promise<void> {
    const t = new Date().toISOString();
    await sql.tx(async (tx) => {
        await tx.run("UPDATE triage_bugs SET jira_key = ?, jira_url = ?, jira_status = ?, jira_checked_at = ?, jira_error = NULL WHERE id = ?", jira.key, jira.url, jira.status, t, bug.id);
        await new TriageStore(tx).addDecision({ projectId: bug.project_id, bugId: bug.id, action: "EXTERNAL_ISSUE", fromValue: bug.jira_key, toValue: jira.key, note, actorId });
    });
}

export async function createInJira(sql: Sql, jira: JiraProvider, bug: TriageBugForJira, bugUrl: string, actorId: string | null): Promise<void> {
    if (bug.jira_key) throw new HttpError(409, `This bug is already in Jira as ${bug.jira_key}.`);
    const made = await jira.createIssue(bugDraft(bug, bugUrl)).catch(upstream);
    // A new issue's status is whatever the Jira project starts with; the next refresh reads it.
    await save(sql, bug, { key: made.externalId, url: made.url, status: null }, "Created in Jira", actorId);
}

export async function linkToJira(sql: Sql, jira: JiraProvider, bug: TriageBugForJira, key: string, actorId: string | null): Promise<void> {
    // The key must exist in Jira: reading its status proves it.
    const found = await jira.issueStatus(key).catch(upstream);
    await save(sql, bug, { key, url: found.url, status: found.status }, "Linked to Jira", actorId);
}

/** Reads Jira's status now; a failure is stored on the bug (shown beside the key), not thrown. */
export async function refreshFromJira(sql: Sql, jira: JiraProvider, bug: TriageBugForJira): Promise<void> {
    if (!bug.jira_key) throw new HttpError(409, NO_JIRA_ISSUE);
    const t = new Date().toISOString();
    try {
        const { status } = await jira.issueStatus(bug.jira_key);
        await sql.run("UPDATE triage_bugs SET jira_status = ?, jira_checked_at = ?, jira_error = NULL WHERE id = ?", status, t, bug.id);
    } catch (e) {
        if (!(e instanceof TrackerError)) throw e;
        await sql.run("UPDATE triage_bugs SET jira_checked_at = ?, jira_error = ? WHERE id = ?", t, e.message, bug.id);
    }
}
