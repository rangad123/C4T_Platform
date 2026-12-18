/**
 * One-off setup of an Azure DevOps project for AI triage: the AI Triage Status picklist field on the Bug type (inherited processes
 * only), the "AI Triage" shared query folder with its 5 queries, and optionally the service hook. Whatever Azure DevOps refuses
 * (a system process, missing rights) becomes plain manual steps; setup never fails a connection for that. Running it again creates
 * nothing new, and brings a query whose WIQL is out of date (the tag form after the field was added) up to date. A process with no Bug
 * type (Basic) is reported as such: only Bugs are triaged.
 */
import { AdoError, ADO_STATUS_FIELD, ADO_TAGS, ADO_TRIAGE_STATUSES, type AdoTarget, type AdoTriageStatus } from "./types.js";
import type { AdoRest } from "./client.js";

export const ADO_QUERY_FOLDER = "AI Triage";
export const ADO_QUERY_NAMES = ["Bugs", "Triaged Bugs", "Pending Triage", "Needs Attention", "Triage Failed"] as const;
export type AdoQueryName = (typeof ADO_QUERY_NAMES)[number];

export interface AdoSetupResult {
    statusField: string | null;
    /** The project's process has no Bug type (Basic), so nothing there can be triaged; null when the process could not be read. */
    bugTypeMissing: boolean | null;
    queries: Array<{ name: AdoQueryName; result: "created" | "existed" | "updated" | "manual" }>;
    serviceHook?: "created" | "existed" | "manual";
    manualSteps: string[];
}

const BUG_SYSTEM_REF = "Microsoft.VSTS.WorkItemTypes.Bug";
const FIELD_NAME = "AI Triage Status";

/** Refusals that mean "a person has to do this", as opposed to an outage, which is thrown. */
const refused = (e: unknown) => e instanceof AdoError && !e.retryable && [400, 401, 403, 404].includes(e.status ?? 0);

const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
const statusIs = (statusField: string | null, s: AdoTriageStatus) =>
    statusField ? `[${statusField}] = ${q(s)}` : `[System.Tags] CONTAINS ${q(ADO_TAGS.statusPrefix + s)}`;

/** The exact WIQL of each AI Triage query: the status field when the project has it, else the `AI Triage: <status>` tags. */
export function wiqlFor(name: AdoQueryName, statusField: string | null): string {
    const cols = ["[System.Id]", "[System.Title]", "[System.State]", "[System.Tags]", ...(statusField ? [`[${statusField}]`] : [])].join(", ");
    const filter: Record<AdoQueryName, string> = {
        Bugs: "",
        "Triaged Bugs": ` AND ${statusIs(statusField, "Triaged")}`,
        "Pending Triage": ` AND (${statusIs(statusField, "Pending")} OR ${statusIs(statusField, "Processing")})`,
        "Needs Attention": ` AND ([System.Tags] CONTAINS ${q(ADO_TAGS.possibleDuplicate)} OR [System.Tags] CONTAINS ${q(ADO_TAGS.needsInfo)} OR ${statusIs(statusField, "Needs Information")})`,
        "Triage Failed": ` AND ${statusIs(statusField, "Failed")}`,
    };
    return `SELECT ${cols} FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] = 'Bug'${filter[name]} ORDER BY [System.Id] DESC`;
}

/** Azure DevOps may give a saved WIQL back with other spacing or keyword case; only a real difference counts. */
const sameWiql = (a: string, b: string) => a.replace(/\s+/g, " ").trim().toLowerCase() === b.replace(/\s+/g, " ").trim().toLowerCase();

/** The body of a service hook subscription that sends new Bugs to AI Studio with Basic auth (password = the hook secret). */
export function serviceHookSubscription(projectId: string, hookUrl: string, secret: string) {
    return {
        publisherId: "tfs",
        eventType: "workitem.created",
        resourceVersion: "1.0",
        consumerId: "webHooks",
        consumerActionId: "httpRequest",
        publisherInputs: { projectId, workItemType: "Bug", areaPath: "" },
        consumerInputs: { url: hookUrl, basicAuthUsername: "ai-studio", basicAuthPassword: secret, resourceDetailsToSend: "all", messagesToSend: "none", detailedMessagesToSend: "none" },
    };
}

const hookSteps = (target: AdoTarget, hookUrl: string) => [
    `In Azure DevOps open Project settings > Service hooks for "${target.project}" and create a subscription: Web Hooks, trigger "Work item created", work item type Bug.`,
    `Set the URL to ${hookUrl}, any user name, and the password to the hook secret AI Studio showed when the connection was created. Leave "Resource details to send" at All.`,
];

/** Creates the service hook unless one already points at `hookUrl`; a refusal becomes manual steps. */
export async function createServiceHook(rest: AdoRest, target: AdoTarget, projectId: string, hookUrl: string, secret: string): Promise<{ result: "created" | "existed" | "manual"; manualSteps: string[] }> {
    try {
        const list = await rest.org<{ value: Array<{ consumerInputs?: { url?: string }; publisherInputs?: { projectId?: string } }> }>(
            "GET",
            "/_apis/hooks/subscriptions?publisherId=tfs&eventType=workitem.created&consumerId=webHooks",
        );
        if (list?.value.some((s) => s.consumerInputs?.url === hookUrl && s.publisherInputs?.projectId === projectId)) return { result: "existed", manualSteps: [] };
        await rest.org("POST", "/_apis/hooks/subscriptions", { body: serviceHookSubscription(projectId, hookUrl, secret) });
        return { result: "created", manualSteps: [] };
    } catch (e) {
        if (!refused(e)) throw e;
        return { result: "manual", manualSteps: hookSteps(target, hookUrl) };
    }
}

type WitType = { referenceName: string; name: string; customization: string; inherits?: string | null; color?: string; icon?: string; description?: string };
/** The process's own Bug type (inherited from the system one) first, else the system Bug type; undefined when it has none (Basic). */
const bugTypeOf = (types: WitType[]) => types.find((t) => t.referenceName !== BUG_SYSTEM_REF && t.inherits === BUG_SYSTEM_REF) ?? types.find((t) => t.referenceName === BUG_SYSTEM_REF);

/** Makes sure the Bug type of an inherited process carries the AI Triage Status picklist field. */
async function ensureStatusField(rest: AdoRest, processId: string, found: WitType): Promise<void> {
    if (!(await rest.org("GET", `/_apis/wit/fields/${ADO_STATUS_FIELD}`, { notFoundOk: true }))) {
        const list = await rest.org<{ id: string }>("POST", "/_apis/work/processes/lists", {
            body: { name: `${FIELD_NAME} values`, type: "String", items: [...ADO_TRIAGE_STATUSES], isSuggested: false },
        });
        await rest.org("POST", "/_apis/wit/fields", {
            body: { name: FIELD_NAME, referenceName: ADO_STATUS_FIELD, description: "Set by AI Studio bug triage.", type: "string", usage: "workItem", isPicklist: true, picklistId: list?.id, readOnly: false, isQueryable: true },
        });
    }
    let bug: WitType | undefined = found;
    // A system Bug type cannot take fields; the process first needs its own inherited copy.
    if (bug.customization === "system") {
        bug = await rest.org("POST", `/_apis/work/processes/${processId}/workitemtypes`, {
            body: { name: bug.name, inheritsFrom: BUG_SYSTEM_REF, color: bug.color, icon: bug.icon, description: bug.description, isDisabled: false },
        });
        if (!bug) throw new AdoError("Azure DevOps did not create the Bug type", null, false);
    }
    const witPath = `/_apis/work/processes/${processId}/workItemTypes/${encodeURIComponent(bug.referenceName)}/fields`;
    if (!(await rest.org("GET", `${witPath}/${ADO_STATUS_FIELD}`, { notFoundOk: true }))) await rest.org("POST", witPath, { body: { referenceName: ADO_STATUS_FIELD, required: false } });
}

/** The Basic process has Issue instead of Bug: the project has to move to a process that has Bugs before anything is triaged. */
const noBugSteps = (target: AdoTarget, processName: string | null) => [
    `The project "${target.project}" uses the process "${processName ?? "unknown"}", which has no Bug type (the Basic process uses Issue), so none of its work items can be triaged: AI triage reads only Bugs.`,
    `In Organization settings > Boards > Process, open the Agile process's … menu and choose Create inherited process (Scrum or CMMI work too). In the new process, open the Bug type and add a new field "${FIELD_NAME}" (Picklist (string)) with the values ${ADO_TRIAGE_STATUSES.join(", ")}.`,
    `On the new process choose "Change team projects to use …" and move "${target.project}" to it.`,
    `Then map the board columns to the new states (Boards > Board > Configure board settings > Columns): To Do to New, Doing to Active, Done to Closed. Azure DevOps shows "column configurations are not valid" until this is done.`,
    "Then run setup again.",
];

const fieldSteps = (processName: string | null, system: boolean) => [
    ...(system
        ? [`The project uses the system process "${processName ?? "unknown"}", which cannot be changed. In Organization settings > Boards > Process, create an inherited process from it and move the project to that process.`]
        : []),
    `In that inherited process open the Bug type and add a new field "${FIELD_NAME}" (Picklist (string)) with the values ${ADO_TRIAGE_STATUSES.join(", ")}. Then run setup again.`,
    `Until then AI Studio keeps the triage status as a tag "${ADO_TAGS.statusPrefix}<status>".`,
];

/**
 * Sets the project up. `statusField: false` skips the field and keeps status as tags. `hook` creates the service hook too.
 * Throws only for outages (retryable AdoError); refusals are returned as manual steps.
 */
export async function setupAdoProject(
    rest: AdoRest,
    target: AdoTarget,
    /** `current`: the connection's status field so far, kept when Azure DevOps refuses the process calls this time. */
    opts: { statusField?: boolean; current?: string | null; hook?: { url: string; secret: string } } = {},
): Promise<AdoSetupResult> {
    const manualSteps: string[] = [];
    let statusField: string | null = null;
    let projectId: string | null = null;
    let bugTypeMissing: boolean | null = null;

    let processName: string | null = null;
    try {
        const proj = await rest.org<{ id: string; capabilities?: { processTemplate?: { templateName?: string; templateTypeId?: string } } }>(
            "GET",
            `/_apis/projects/${encodeURIComponent(target.project)}?includeCapabilities=true`,
        );
        projectId = proj?.id ?? null;
        processName = proj?.capabilities?.processTemplate?.templateName ?? null;
        const processId = proj?.capabilities?.processTemplate?.templateTypeId;
        if (opts.statusField !== false) {
            if (!processId) throw new AdoError("Azure DevOps did not name the project's process", 404, false);
            const process = await rest.org<{ name: string; customizationType: string }>("GET", `/_apis/work/processes/${processId}`);
            processName = process?.name ?? processName;
            const kind = String(process?.customizationType ?? "").toLowerCase();
            const types = await rest.org<{ value: WitType[] }>("GET", `/_apis/work/processes/${processId}/workitemtypes`);
            const bug = bugTypeOf(types?.value ?? []);
            bugTypeMissing = !bug;
            if (!bug) manualSteps.push(...noBugSteps(target, processName));
            else if (kind === "inherited") {
                await ensureStatusField(rest, processId, bug);
                statusField = ADO_STATUS_FIELD;
                manualSteps.push(`Optional: to see "${FIELD_NAME}" on the Bug form, open the process's Bug type > Layout > Add field > use the existing field.`);
            } else manualSteps.push(...fieldSteps(processName, kind === "system"));
        }
    } catch (e) {
        if (!refused(e)) throw e;
        // A token with fewer rights than the first setup's never turns off a field that works.
        if (opts.current) statusField = opts.current;
        else manualSteps.push(`Azure DevOps refused the process change (${e instanceof AdoError ? e.status : "?"}); the PAT needs process admin rights for it.`, ...fieldSteps(processName, false));
    }

    const queries: AdoSetupResult["queries"] = [];
    const folderPath = `/_apis/wit/queries/Shared%20Queries/${encodeURIComponent(ADO_QUERY_FOLDER)}`;
    let existing = new Map<string, { id: string; wiql?: string }>();
    let canCreate = true;
    try {
        const folder = await rest.project<{ children?: Array<{ id: string; name: string; wiql?: string }> }>("GET", `${folderPath}?$depth=1&$expand=wiql`, { notFoundOk: true });
        if (folder) existing = new Map((folder.children ?? []).map((c) => [c.name.toLowerCase(), c]));
        else await rest.project("POST", "/_apis/wit/queries/Shared%20Queries", { body: { name: ADO_QUERY_FOLDER, isFolder: true } });
    } catch (e) {
        if (!refused(e)) throw e;
        canCreate = false;
    }
    for (const name of ADO_QUERY_NAMES) {
        const wiql = wiqlFor(name, statusField);
        const old = existing.get(name.toLowerCase());
        if (old) {
            // Out of date (the tag form after the field came, or an older text): written again. A WIQL not returned is left alone.
            if (old.wiql === undefined || sameWiql(old.wiql, wiql)) {
                queries.push({ name, result: "existed" });
                continue;
            }
            if (canCreate) {
                try {
                    await rest.project("PATCH", `/_apis/wit/queries/${encodeURIComponent(old.id)}`, { body: { wiql } });
                    queries.push({ name, result: "updated" });
                    continue;
                } catch (e) {
                    if (!refused(e)) throw e;
                    canCreate = false;
                }
            }
            queries.push({ name, result: "manual" });
            manualSteps.push(`Change the shared query "Shared Queries/${ADO_QUERY_FOLDER}/${name}" to this WIQL: ${wiql}`);
            continue;
        }
        if (canCreate) {
            try {
                await rest.project("POST", folderPath, { body: { name, wiql } });
                queries.push({ name, result: "created" });
                continue;
            } catch (e) {
                if (!refused(e)) throw e;
                canCreate = false;
            }
        }
        queries.push({ name, result: "manual" });
        manualSteps.push(`Create the shared query "Shared Queries/${ADO_QUERY_FOLDER}/${name}" with this WIQL: ${wiql}`);
    }

    let serviceHook: AdoSetupResult["serviceHook"];
    if (opts.hook) {
        if (projectId) {
            const r = await createServiceHook(rest, target, projectId, opts.hook.url, opts.hook.secret);
            serviceHook = r.result;
            manualSteps.push(...r.manualSteps);
        } else {
            serviceHook = "manual";
            manualSteps.push(...hookSteps(target, opts.hook.url));
        }
    }

    return { statusField, bugTypeMissing, queries, ...(serviceHook ? { serviceHook } : {}), manualSteps };
}
