/**
 * The Azure DevOps client and project setup against the local fake (tests/fixtures/fake-ado.ts), never the real service: retries and
 * Retry-After, the rev conflict as 412, 404 as undefined, batching, the PAT staying out of everything but the Authorization header,
 * and setup on inherited and system processes (idempotent, manual steps instead of failures).
 */
import { afterEach, describe, expect, it } from "vitest";
import { createAdoClient, createAdoRest } from "../../../src/platform/azure-devops/client.js";
import { ADO_QUERY_NAMES, serviceHookSubscription, setupAdoProject, wiqlFor } from "../../../src/platform/azure-devops/setup.js";
import { AdoError, ADO_STATUS_FIELD } from "../../../src/platform/azure-devops/types.js";
import { createFakeAdo, type FakeAdo } from "../../fixtures/fake-ado.js";

let fake: FakeAdo | undefined;
afterEach(async () => {
    await fake?.close();
    fake = undefined;
});

const waits: number[] = [];
const sleep = async (ms: number) => {
    waits.push(ms);
};
const client = (f: FakeAdo, maxAttempts?: number) => createAdoClient(f.target, { sleep, maxAttempts });
const rest = (f: FakeAdo) => createAdoRest(f.target, { sleep });

/** The PAT may appear only Base64-encoded in the Authorization header; nowhere in a URL or body. */
function expectPatOnlyInAuth(f: FakeAdo) {
    for (const r of f.requests) {
        expect(JSON.stringify({ path: r.path, query: r.query, body: r.body })).not.toContain(f.pat);
        expect(r.hasAuth).toBe(true);
    }
}

describe("Azure DevOps client", () => {
    it("retries a 429 after the Retry-After wait, then succeeds", async () => {
        fake = await createFakeAdo();
        fake.seed({ id: 7, fields: { "System.Title": "Pay button does nothing" } });
        fake.failNext(2, 429, 3);
        waits.length = 0;
        const wi = await client(fake).getWorkItem(7);
        expect(wi?.fields["System.Title"]).toBe("Pay button does nothing");
        expect(waits).toEqual([3000, 3000]);
        expect(fake.requests.filter((r) => r.path.endsWith("/workitems/7"))).toHaveLength(3);
    });

    it("does not sleep a Retry-After longer than 60 s: it throws at once with the wait, for the worker to queue the row for later", async () => {
        fake = await createFakeAdo();
        fake.seed({ id: 7, fields: {} });
        fake.failNext(1, 429, 3600);
        waits.length = 0;
        const err = await client(fake).getWorkItem(7).catch((e) => e);
        expect(err).toBeInstanceOf(AdoError);
        expect([err.status, err.retryable, err.retryAfterMs]).toEqual([429, true, 3_600_000]);
        expect(waits).toEqual([]);
        expect(fake.requests).toHaveLength(1);
    });

    it("gives up after the last attempt with a retryable error that keeps Retry-After", async () => {
        fake = await createFakeAdo();
        fake.seed({ id: 7, fields: {} });
        fake.failNext(10, 503);
        waits.length = 0;
        const err = await client(fake, 3).getWorkItem(7).catch((e) => e);
        expect(err).toBeInstanceOf(AdoError);
        expect(err.status).toBe(503);
        expect(err.retryable).toBe(true);
        expect(waits).toEqual([1000, 2000]);
        expect(fake.requests).toHaveLength(3);

        fake.failNext(10, 429, 30);
        const err2 = await client(fake, 2).getWorkItem(7).catch((e) => e);
        expect(err2.retryAfterMs).toBe(30_000);
    });

    it("turns a changed rev into 412 and leaves the work item untouched", async () => {
        fake = await createFakeAdo();
        fake.seed({ id: 9, rev: 4, fields: { "System.Title": "Old" } });
        const api = client(fake);
        const err = await api.updateWorkItem(9, 3, [{ op: "replace", path: "/fields/System.Title", value: "New" }]).catch((e) => e);
        expect(err).toBeInstanceOf(AdoError);
        expect(err.status).toBe(412);
        expect(err.retryable).toBe(false);
        expect(fake.items.get(9)!.fields["System.Title"]).toBe("Old");

        const ok = await api.updateWorkItem(9, 4, [
            { op: "replace", path: "/fields/System.Title", value: "New" },
            { op: "add", path: "/relations/-", value: { rel: "System.LinkTypes.Related", url: `${fake.orgUrl}/_apis/wit/workItems/3`, attributes: { comment: "AI triage" } } },
        ]);
        expect(ok.rev).toBe(5);
        expect(ok.fields["System.Title"]).toBe("New");
        expect(ok.relations).toHaveLength(1);
        const patch = fake.requests.at(-1)!.body;
        expect(patch.filter((o: any) => o.op === "test")).toEqual([{ op: "test", path: "/rev", value: 4 }]);
        expect(patch[0]).toEqual({ op: "test", path: "/rev", value: 4 });
    });

    it("answers undefined for a work item that does not exist", async () => {
        fake = await createFakeAdo();
        expect(await client(fake).getWorkItem(404)).toBeUndefined();
    });

    it("gets 450 work items in 3 batch calls and skips deleted ones", async () => {
        fake = await createFakeAdo();
        const ids = Array.from({ length: 450 }, (_, i) => i + 1);
        for (const id of ids) if (id !== 100) fake.seed({ id, fields: { "System.Title": `Bug ${id}` } });
        const got = await client(fake).getWorkItems(ids, ["System.Title"]);
        const batches = fake.requests.filter((r) => r.path.endsWith("/workitemsbatch"));
        expect(batches.map((b) => b.body.ids.length)).toEqual([200, 200, 50]);
        expect(got).toHaveLength(449);
        expect(got[0]!.fields).toEqual({ "System.Title": "Bug 1" });
    });

    it("lists recent Bug ids newest first, without the excluded one", async () => {
        fake = await createFakeAdo();
        for (const id of [1, 2, 3, 4, 5]) fake.seed({ id, fields: {} });
        fake.seed({ id: 6, fields: { "System.WorkItemType": "Task" } });
        expect(await client(fake).recentBugIds(3, 5)).toEqual([4, 3, 2]);
    });

    it("adds a Markdown comment and builds the browser address", async () => {
        fake = await createFakeAdo();
        fake.seed({ id: 12, fields: {} });
        const api = client(fake);
        await api.addComment(12, "**AI triage** done");
        expect(fake.comments.get(12)).toEqual([{ text: "**AI triage** done", format: "markdown" }]);
        expect(fake.requests.at(-1)!.query["api-version"]).toBe("7.1-preview.4");
        expect(api.webUrl(12)).toBe(`${fake.orgUrl}/Fabrikam%20Web/_workitems/edit/12`);
    });

    it("sends a comment once: a 503 is thrown, not posted again (Azure DevOps may have saved it); a 429 is waited out", async () => {
        fake = await createFakeAdo();
        fake.seed({ id: 12, fields: {} });
        fake.failNext(1, 503);
        const err = await client(fake, 5).addComment(12, "first").catch((e) => e);
        expect([err.status, err.retryable]).toEqual([503, true]);
        expect(fake.requests.filter((r) => r.method === "POST")).toHaveLength(1);
        fake.failNext(1, 429, 1);
        await client(fake, 5).addComment(12, "second");
        expect(fake.comments.get(12)).toEqual([{ text: "second", format: "markdown" }]);
    });

    it("finds a comment by its text across pages, newest first", async () => {
        fake = await createFakeAdo();
        fake.seed({ id: 12, fields: {} });
        const api = client(fake);
        await api.addComment(12, "AI Studio triage reference: ai-studio-triage-12-aaaa");
        for (let i = 0; i < 450; i++) fake.comments.get(12)!.push({ text: `person ${i}`, format: "markdown" });
        expect(await api.hasComment(12, "ai-studio-triage-12-aaaa")).toBe(true);
        expect(fake.requests.filter((r) => r.method === "GET" && r.path.endsWith("/comments"))).toHaveLength(3);
        expect(await api.hasComment(12, "ai-studio-triage-12-bbbb")).toBe(false);
        expect(fake.requests.at(-1)!.query["api-version"]).toBe("7.1-preview.4");
    });

    it("never puts the PAT in a request or an error message", async () => {
        fake = await createFakeAdo();
        fake.seed({ id: 1, fields: {} });
        const api = client(fake, 2);
        await api.getWorkItem(1);
        const errors: string[] = [];
        fake.failNext(5, 500);
        errors.push(String((await api.getWorkItem(1).catch((e) => e)).message));
        errors.push(String((await api.updateWorkItem(1, 99, []).catch((e) => e)).message));
        const wrong = createAdoClient({ ...fake.target, pat: "not-the-pat" }, { sleep });
        errors.push(String((await wrong.getWorkItem(1).catch((e) => e)).message));
        const offline = createAdoClient({ ...fake.target, orgUrl: "http://127.0.0.1:1/x" }, { sleep, maxAttempts: 1 });
        errors.push(String((await offline.getWorkItem(1).catch((e) => e)).message));
        expectPatOnlyInAuth(fake);
        for (const m of errors) {
            expect(m).not.toContain(fake.pat);
            expect(m).not.toContain("changed by someone else");
        }
        expect(errors[2]).toContain("401");
        // Basic auth with an empty user and the PAT.
        expect(fake.requests[0]!.authorization).toBe("Basic " + Buffer.from(":" + fake.pat).toString("base64"));
    });
});

describe("Azure DevOps project setup", () => {
    it("on an inherited process creates the field on Bug and the 5 queries; a second run creates nothing", async () => {
        fake = await createFakeAdo({ process: "inherited" });
        const first = await setupAdoProject(rest(fake), fake.target);
        expect(first.statusField).toBe(ADO_STATUS_FIELD);
        expect(first.queries.map((q) => q.result)).toEqual(["created", "created", "created", "created", "created"]);
        expect(fake.fields.get(ADO_STATUS_FIELD)).toMatchObject({ name: "AI Triage Status", isPicklist: true });
        const lists = fake.requests.find((r) => r.path.endsWith("/work/processes/lists"));
        expect(lists!.body.items).toEqual(["Pending", "Processing", "Triaged", "Needs Information", "Failed"]);
        const bug = [...fake.witTypes.values()].find((w) => w.name === "Bug")!;
        expect(bug.customization).toBe("inherited");
        expect(bug.fields.has(ADO_STATUS_FIELD)).toBe(true);
        expect(fake.queries.get("Shared Queries/AI Triage/Triaged Bugs")?.wiql).toContain(`[${ADO_STATUS_FIELD}] = 'Triaged'`);

        const writes = () => fake!.requests.filter((r) => r.method !== "GET").length;
        const before = writes();
        const second = await setupAdoProject(rest(fake), fake.target);
        expect(writes()).toBe(before);
        expect(second.statusField).toBe(ADO_STATUS_FIELD);
        expect(second.queries.map((q) => q.result)).toEqual(["existed", "existed", "existed", "existed", "existed"]);
        expectPatOnlyInAuth(fake);
    });

    it("on a system process keeps status as tags and returns the manual steps", async () => {
        fake = await createFakeAdo({ process: "system" });
        const r = await setupAdoProject(rest(fake), fake.target);
        expect(r.statusField).toBeNull();
        expect(r.manualSteps.join("\n")).toMatch(/inherited process/);
        expect(r.manualSteps.join("\n")).toContain("AI Triage Status");
        expect(fake.fields.size).toBe(0);
        expect(r.queries.every((q) => q.result === "created")).toBe(true);
        expect(fake.queries.get("Shared Queries/AI Triage/Triage Failed")?.wiql).toContain("[System.Tags] CONTAINS 'AI Triage: Failed'");
    });

    it("a refused field or query becomes manual steps, never an error", async () => {
        fake = await createFakeAdo({ process: "inherited" });
        fake.refuse("process", 403);
        fake.refuse("queries", 401);
        fake.refuse("hooks", 403);
        const r = await setupAdoProject(rest(fake), fake.target, { hook: { url: "https://studio.example/api/hooks/azure-devops/c1", secret: "hook-secret-xyz" } });
        expect(r.statusField).toBeNull();
        expect(r.queries.every((q) => q.result === "manual")).toBe(true);
        expect(r.serviceHook).toBe("manual");
        expect(r.manualSteps.filter((s) => s.startsWith("Create the shared query"))).toHaveLength(5);
        expect(r.manualSteps.join("\n")).not.toContain("hook-secret-xyz");
    });

    it("on the Basic process (no Bug type) says nothing can be triaged and gives the steps to move to a process with Bugs", async () => {
        fake = await createFakeAdo({ process: "basic" });
        const r = await setupAdoProject(rest(fake), fake.target);
        expect([r.statusField, r.bugTypeMissing]).toEqual([null, true]);
        const steps = r.manualSteps.join("\n");
        expect(steps).toMatch(/no Bug type/);
        expect(steps).toMatch(/inherited process.*Agile|Agile.*inherited process/);
        expect(steps).toContain("Change team projects to use");
        expect(steps).toContain("To Do to New, Doing to Active, Done to Closed");
        expect(steps).toMatch(/run setup again/i);
        // Not the steps for a process that has a Bug type: Basic has none to open.
        expect(steps).not.toContain("create an inherited process from it");
        expect(fake.fields.size).toBe(0);
        expect(fake.requests.filter((q) => q.method === "POST" && q.path.includes("/work/processes"))).toHaveLength(0);
        // A process with a Bug type is not flagged.
        await fake.close();
        fake = await createFakeAdo({ process: "system" });
        expect((await setupAdoProject(rest(fake), fake.target)).bugTypeMissing).toBe(false);
    });

    it("a rerun brings out-of-date queries up to date (the tag form after the field came), and leaves current ones alone", async () => {
        fake = await createFakeAdo({ process: "inherited" });
        const tags = await setupAdoProject(rest(fake), fake.target, { statusField: false });
        expect(tags.statusField).toBeNull();
        expect(fake.queries.get("Shared Queries/AI Triage/Triaged Bugs")?.wiql).toBe(wiqlFor("Triaged Bugs", null));
        // Azure DevOps may give a saved WIQL back in other spacing and case: that is the same query.
        fake.queries.get("Shared Queries/AI Triage/Bugs")!.wiql = `  ${wiqlFor("Bugs", ADO_STATUS_FIELD).toLowerCase().replace(/ /g, "  ")}`;

        const field = await setupAdoProject(rest(fake), fake.target);
        expect(field.statusField).toBe(ADO_STATUS_FIELD);
        expect(field.queries).toEqual(ADO_QUERY_NAMES.map((name) => ({ name, result: name === "Bugs" ? "existed" : "updated" })));
        for (const n of ADO_QUERY_NAMES.filter((x) => x !== "Bugs")) expect(fake.queries.get(`Shared Queries/AI Triage/${n}`)?.wiql).toBe(wiqlFor(n, ADO_STATUS_FIELD));

        const writes = () => fake!.requests.filter((r) => r.method !== "GET").length;
        const before = writes();
        expect((await setupAdoProject(rest(fake), fake.target)).queries.every((q) => q.result === "existed")).toBe(true);
        expect(writes()).toBe(before);
    });

    it("an update Azure DevOps refuses becomes a manual step with the new WIQL", async () => {
        fake = await createFakeAdo({ process: "inherited" });
        await setupAdoProject(rest(fake), fake.target, { statusField: false });
        fake.refuse("queries", 403);
        const r = await setupAdoProject(rest(fake), fake.target);
        expect(r.queries.find((q) => q.name === "Triage Failed")?.result).toBe("manual");
        expect(r.manualSteps).toContain(`Change the shared query "Shared Queries/AI Triage/Triage Failed" to this WIQL: ${wiqlFor("Triage Failed", ADO_STATUS_FIELD)}`);
        expect(fake.queries.get("Shared Queries/AI Triage/Triage Failed")?.wiql).toBe(wiqlFor("Triage Failed", null));
    });

    it("creates the service hook once", async () => {
        fake = await createFakeAdo();
        const hook = { url: "https://studio.example/api/hooks/azure-devops/c1", secret: "hook-secret-xyz" };
        expect((await setupAdoProject(rest(fake), fake.target, { hook })).serviceHook).toBe("created");
        expect((await setupAdoProject(rest(fake), fake.target, { hook })).serviceHook).toBe("existed");
        expect(fake.subscriptions).toHaveLength(1);
        expect(fake.subscriptions[0]).toMatchObject(serviceHookSubscription(fake.projectId, hook.url, hook.secret));
        expect(fake.subscriptions[0]).toMatchObject({ publisherId: "tfs", eventType: "workitem.created", consumerId: "webHooks", consumerActionId: "httpRequest" });
    });
});

describe("wiqlFor", () => {
    const base = "[System.TeamProject] = @project AND [System.WorkItemType] = 'Bug'";
    it("uses the status field when there is one", () => {
        for (const n of ADO_QUERY_NAMES) expect(wiqlFor(n, ADO_STATUS_FIELD)).toContain(base);
        expect(wiqlFor("Bugs", ADO_STATUS_FIELD)).not.toContain("AITriageStatus] =");
        expect(wiqlFor("Triaged Bugs", ADO_STATUS_FIELD)).toContain("[Custom.AITriageStatus] = 'Triaged'");
        expect(wiqlFor("Pending Triage", ADO_STATUS_FIELD)).toContain("([Custom.AITriageStatus] = 'Pending' OR [Custom.AITriageStatus] = 'Processing')");
        expect(wiqlFor("Needs Attention", ADO_STATUS_FIELD)).toContain(
            "([System.Tags] CONTAINS 'AI: Possible Duplicate' OR [System.Tags] CONTAINS 'AI: Needs Information' OR [Custom.AITriageStatus] = 'Needs Information')",
        );
        expect(wiqlFor("Triage Failed", ADO_STATUS_FIELD)).toContain("[Custom.AITriageStatus] = 'Failed'");
    });
    it("uses the AI Triage status tags without a field", () => {
        expect(wiqlFor("Triaged Bugs", null)).toContain("[System.Tags] CONTAINS 'AI Triage: Triaged'");
        expect(wiqlFor("Pending Triage", null)).toContain("[System.Tags] CONTAINS 'AI Triage: Pending' OR [System.Tags] CONTAINS 'AI Triage: Processing'");
        expect(wiqlFor("Needs Attention", null)).toContain("[System.Tags] CONTAINS 'AI Triage: Needs Information'");
        expect(wiqlFor("Triage Failed", null)).toContain("[System.Tags] CONTAINS 'AI Triage: Failed'");
        expect(wiqlFor("Bugs", null)).not.toContain("CONTAINS");
    });
});
