/** Types and plain-language wording for named environments and test data sets (see src/platform/environments/routes.ts). */
import { api } from "../../api.js";

export interface Environment {
    id: string;
    name: string;
    baseUrl: string;
    apiBaseUrl: string | null;
    production: boolean;
    isDefault: boolean;
    useProjectAccounts: boolean;
    variables: Record<string, string>;
    /** Sign-in details are write-only: only whether one is saved is ever sent back. */
    username: string | null;
    hasPassword: boolean;
    hasTotp: boolean;
    hasApiToken: boolean;
    hasApiAuthHeader: boolean;
}

export type EnvStatus = "passed" | "failed" | "finding" | "skipped";

export interface EnvironmentEntry {
    status: EnvStatus;
    reason?: string;
    executionId: string;
    ranAt: string;
    durationMs: number | null;
    failedStep?: { index: number; title: string };
    artifacts: Array<{ id: string; kind: string }>;
    severity?: { severity: "critical" | "high" | "medium" | "low"; basis: string } | null;
}

/** What a test's detail adds when the project uses environments or the test is data-driven. */
export interface EnvironmentDetail {
    environmentResults?: Record<string, EnvironmentEntry>;
    dataDriven?: { dataSet: string; found: boolean; rows: number; total: number; truncated: boolean; note?: string } | null;
}

export interface DataSetBrief {
    name: string;
    columns: string[];
    rowCount: number;
    testedRows: number;
    truncated: boolean;
    usedBy: number;
    updatedAt: string;
}

/** The result of one test in one environment, in words. */
export const ENV_STATUS: Record<EnvStatus, { label: string; tone: "success" | "warning" | "danger" | "neutral" }> = {
    passed: { label: "Passed", tone: "success" },
    finding: { label: "Found a problem", tone: "warning" },
    failed: { label: "Failed", tone: "danger" },
    skipped: { label: "Not run", tone: "neutral" },
};

/** What each result means (src/engine/environments/env.ts: a test that cannot run on an environment is skipped with its reason). */
export const ENV_HELP: Record<EnvStatus, string> = {
    passed: "The test passed the last time it ran on this environment.",
    finding: "The test ran on this environment and found something in your application that may be a problem.",
    failed: "The test did not pass the last time it ran on this environment, or could not run there.",
    skipped: "The test was left out on this environment, for example because it changes data and the environment is production. The reason is shown.",
};

/** Address as a person says it: no protocol, no trailing slash. */
export const shortAddress = (url: string) => url.replace(/^https?:\/\//, "").replace(/\/$/, "");

export const PRODUCTION_WARNING = "Production is read-only here: tests that change data (create, update or delete something) are never run. Each run still needs your confirmation.";

/** The add / edit form of the Environments panel (EnvironmentsPanel.tsx). */
export interface VarRow {
    key: number;
    name: string;
    value: string;
}
export interface Form {
    /** Set when editing an existing environment (its name cannot change). */
    editing: string | null;
    name: string;
    baseUrl: string;
    apiBaseUrl: string;
    production: boolean;
    useProjectAccounts: boolean;
    vars: VarRow[];
    username: string;
    password: string;
    totpSecret: string;
    apiToken: string;
    apiAuthHeader: string;
    /** Remove everything saved for sign-in on save. */
    clearSecrets: boolean;
    saved: Pick<Environment, "hasPassword" | "hasTotp" | "hasApiToken" | "hasApiAuthHeader">;
}

/**
 * Save the form: the environment, then its sign-in. `created` runs as soon as a new environment exists, so that when its sign-in is
 * refused (a secret that is not base32) the next Save changes that environment instead of asking to create it again ("already has
 * an environment called ...").
 */
export async function saveEnvironment(projectId: string, form: Form, envs: Environment[], created: () => void): Promise<string> {
    const variables = Object.fromEntries(form.vars.filter((v) => v.name.trim()).map((v) => [v.name.trim(), v.value]));
    const body = { baseUrl: form.baseUrl.trim(), apiBaseUrl: form.apiBaseUrl.trim() || (form.editing ? null : undefined), production: form.production, useProjectAccounts: form.useProjectAccounts, variables };
    const name = form.editing ?? form.name.trim();
    if (form.editing) await api(`/projects/${projectId}/environments/${name}`, { method: "PUT", body });
    else {
        await api(`/projects/${projectId}/environments`, { method: "POST", body: { name, ...body } });
        created();
    }
    const secrets = form.clearSecrets
        ? { username: "", password: "", totpSecret: "", apiToken: "", apiAuthHeader: "" }
        : {
              ...(form.username.trim() !== (form.editing ? (envs.find((e) => e.name === name)?.username ?? "") : "") ? { username: form.username.trim() } : {}),
              ...(form.password ? { password: form.password } : {}),
              ...(form.totpSecret.trim() ? { totpSecret: form.totpSecret.trim() } : {}),
              ...(form.apiToken ? { apiToken: form.apiToken } : {}),
              ...(form.apiAuthHeader ? { apiAuthHeader: form.apiAuthHeader } : {}),
          };
    if (Object.keys(secrets).length) await api(`/projects/${projectId}/environments/${name}/secrets`, { method: "PUT", body: secrets });
    return name;
}
