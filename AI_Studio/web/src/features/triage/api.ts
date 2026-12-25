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

/** Azure DevOps connections of a Bug Triage project (azure-devops/routes.ts). The PAT and hook secret never come back after creation. */
export interface AdoConnection {
    id: string;
    orgUrl: string;
    adoProject: string;
    /** "Custom.AITriageStatus" once setup made the field; null means the status is kept as a tag. */
    statusField: string | null;
    /** The AI sets Severity and Priority on the work item (only when at least 80% sure); off by default. */
    aiSetsFields: boolean;
    /** The last setup found no Bug type in the project's process (Basic): nothing there can be triaged. */
    bugTypeMissing: boolean;
    createdAt: string;
    createdBy: string | null;
}
export type AdoItemStatus = "Pending" | "Processing" | "Triaged" | "Needs Information" | "Failed";
export interface AdoItem {
    id: string;
    workItemId: number;
    status: AdoItemStatus;
    attempts: number;
    /** When a Pending row is tried next. */
    nextAttemptAt: string;
    lastError: string | null;
    updatedAt: string;
    webUrl: string;
}
export interface AdoSetupResult {
    statusField: string | null;
    bugTypeMissing: boolean | null;
    queries: Array<{ name: string; result: "created" | "existed" | "updated" | "manual" }>;
    manualSteps: string[];
}

export const adoPath = (pid: string, cid?: string) => `/projects/${encodeURIComponent(pid)}/azure-devops${cid ? `/${encodeURIComponent(cid)}` : ""}`;

export const adoApi = {
    connect: (pid: string, body: { orgUrl: string; project: string; pat: string }) =>
        api<{ connection: AdoConnection; webhookUrl: string; hookSecret: string }>(adoPath(pid), { method: "POST", body }),
    change: (pid: string, cid: string, body: { aiSetsFields: boolean }) => api<{ connection: AdoConnection }>(adoPath(pid, cid), { method: "PATCH", body }),
    remove: (pid: string, cid: string) => api(adoPath(pid, cid), { method: "DELETE" }),
    setup: (pid: string, cid: string) => api<AdoSetupResult>(`${adoPath(pid, cid)}/setup`, { method: "POST" }),
    retriage: (pid: string, cid: string, workItemId: number) => api(`${adoPath(pid, cid)}/work-items/${workItemId}/retriage`, { method: "POST" }),
    retry: (pid: string, cid: string, itemId: string) => api(`${adoPath(pid, cid)}/items/${encodeURIComponent(itemId)}/retry`, { method: "POST" }),
};

