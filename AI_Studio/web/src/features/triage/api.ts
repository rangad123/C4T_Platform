/** Typed calls for the changes under /api/projects/:id/triage; the pages read with useFetch. */
import { api, downloadFrom } from "../../api";
import type { BugDetail, BugInput, DecisionInput, ImportField, ImportPreview, ImportResult, Run } from "./types";

/** The API paths of a Bug Triage project and of one of its bugs. */
export const triagePath = (pid: string) => `/projects/${encodeURIComponent(pid)}/triage`;
export const bugPath = (pid: string, bugId: string) => `${triagePath(pid)}/bugs/${encodeURIComponent(bugId)}`;

/** A query string from the set values only. */
export function queryString(q: Record<string, string | number | undefined | null>): string {
    const s = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== null && v !== "") s.set(k, String(v));
    const out = s.toString();
    return out ? `?${out}` : "";
}

export const triageApi = {
    addBug: (pid: string, body: BugInput) => api<BugDetail>(`${triagePath(pid)}/bugs`, { method: "POST", body }),
    editBug: (pid: string, bugId: string, body: Partial<BugInput>) => api<BugDetail>(bugPath(pid, bugId), { method: "PATCH", body }),
    decide: (pid: string, bugId: string, body: DecisionInput) => api<BugDetail>(`${bugPath(pid, bugId)}/decisions`, { method: "POST", body }),
    importPreview: (pid: string, filename: string, contentBase64: string) =>
        api<ImportPreview>(`${triagePath(pid)}/import/preview`, { method: "POST", body: { filename, contentBase64 } }),
    importBugs: (pid: string, filename: string, contentBase64: string, mapping: Record<ImportField, number | null>) =>
        api<ImportResult>(`${triagePath(pid)}/import`, { method: "POST", body: { filename, contentBase64, mapping } }),
    startRun: (pid: string, all = false) => api<{ run: Run }>(`${triagePath(pid)}/runs`, { method: "POST", ...(all && { body: { all } }) }),
    stopRun: (pid: string, runId: string) => api<{ run: Run }>(`${triagePath(pid)}/runs/${encodeURIComponent(runId)}/stop`, { method: "POST" }),
    latestRun: (pid: string) => api<{ run: Run | null }>(`${triagePath(pid)}/runs/latest`),
    jiraCreate: (pid: string, bugId: string) => api<BugDetail>(`${bugPath(pid, bugId)}/jira`, { method: "POST", body: {} }),
    jiraLink: (pid: string, bugId: string, key: string) => api<BugDetail>(`${bugPath(pid, bugId)}/jira/link`, { method: "POST", body: { key } }),
    jiraRefresh: (pid: string, bugId: string) => api<BugDetail>(`${bugPath(pid, bugId)}/jira/refresh`, { method: "POST" }),
    report: (pid: string, days = 90) => downloadFrom(`${triagePath(pid)}/report.xlsx?days=${days}`, "bug-triage-report.xlsx"),
};

