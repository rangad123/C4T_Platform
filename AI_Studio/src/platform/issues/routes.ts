import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { defaultAdapterFor } from "../../engine/frameworks/index.js";
import { assessSeverity } from "../../engine/validation/severity.js";
import { refuseTestsInCaseAgentProject } from "../cases/agent.js";
import { HttpError } from "../http/http-error.js";
import { blockView } from "../authoring/block-store.js";
import { evidenceSentence } from "../runs/evidence-read.js";
import { projectRootCause } from "../code-host/source.js";
import type { FindingState } from "../../engine/findings/lifecycle.js";
import { CandidateFindingStore, type CandidateFindingRecord } from "../findings/candidate-finding-store.js";
import { fromCandidate } from "../findings/adapters.js";
import { accountSignIns, findingAnswers, findingAppUrl, findingRunFiles, VERIFY_BROWSER } from "../findings/report-facts.js";
import { latestExplanation } from "../findings/explanation-read.js";
import { buildFindingReport, buildIssueDraft, findingIssueDraft } from "./content.js";
import { TrackerError, trackerUpstream } from "./http.js";
import { fixedSinceFiled, IntegrationStore, providerFor, splitSettings } from "./store.js";
import { IntegrationSettings, NotionDatabaseId } from "./types.js";
import { assertAllowedTarget } from "../http/net-guard.js";
import { assertRunTarget } from "../runners/agent-services.js";
import { cachedTopIssue } from "../sentry/related.js";
import { DEFAULT_JOB_OPTIONS, sameAddress } from "../repo.js";
import { SecretBox } from "../secrets/secrets.js";
import { sharedOrigin, sharedRowMessage } from "./shared-integrations.js";
import { EnvironmentChoice, startEnvironmentRun } from "../environments/routes.js";
import { NEW_SECRET_NEEDED } from "./shared-integrations-routes.js";
import { adoptSignIn, assertMaySaveSignIn } from "../environments/project-sign-in-routes.js";
import type { RouteCtx } from "../routes/types.js";
import { assertTestingProject } from "../projects/setup.js";

/**
 * Routes for the "integrations" feature: issue-tracker connections (GitHub, Jira), creating issues from
 * findings, and the CI entry point the `ai-test` command uses to re-run a project's tests.
 */
export function registerIntegrationRoutes(ctx: RouteCtx): void {
    const { app, p, repo } = ctx;
    // Same key as the repository's own SecretBox (derived from SECRET_KEY or the data dir's key file).
    const store = new IntegrationStore(p.db, new SecretBox(p.config.dataDir, p.config.SECRET_KEY));

    const integration = (id: string) => {
        const i = store.get(id);
        if (!i) throw new HttpError(404, "Issue tracker connection not found");
        return i;
    };
    /** A connection shared from Integrations is changed and removed there, never from one project. */
    const notShared = (id: string) => {
        const origin = sharedOrigin(p.db, id);
        if (origin) throw new HttpError(409, sharedRowMessage(origin.name), { code: "shared_integration", integrationId: origin.integrationId });
    };

    /** Settings are checked against the outbound-URL guard when saved, and again on every call. */
    const guardUrls = async (s: { kind: string; apiUrl?: string; baseUrl?: string }) => {
        const url = s.kind === "github" || s.kind === "notion" ? s.apiUrl : s.baseUrl;
        if (url) await assertAllowedTarget(url);
    };

    // ── connections ────────────────────────────────────────────────────────────
    app.get("/api/projects/:id/integrations", async (req) => {
        const { id } = req.params as { id: string };
        ctx.project(id);
        return store.list(id);
    });

    const CreateExtras = z.object({ name: z.string().max(120).optional(), verify: z.boolean().default(true) });
    app.post("/api/projects/:id/integrations", async (req, reply) => {
        const { id } = req.params as { id: string };
        ctx.project(id);
        const settings = IntegrationSettings.parse(req.body);
        const extras = CreateExtras.parse(req.body ?? {});
        await guardUrls(settings);
        // Prove the credentials before saving them, so a typo is caught here and not at the first issue.
        if (extras.verify) {
            const { config, token } = splitSettings(settings);
            try {
                await providerFor(config, token).verify();
            } catch (e) {
                trackerUpstream(e);
            }
        }
        return reply.code(201).send(store.create(id, settings, extras.name));
    });

    const UpdateSchema = z.object({
        name: z.string().max(120).optional(),
        token: z.string().min(1).max(500).optional(),
        owner: z.string().min(1).max(100).optional(),
        repo: z.string().min(1).max(100).optional(),
        apiUrl: z.string().url().max(300).optional(),
        baseUrl: z.string().url().max(300).optional(),
        projectKey: z.string().min(1).max(20).optional(),
        email: z.string().email().max(200).optional(),
        issueType: z.string().min(1).max(60).optional(),
        databaseId: NotionDatabaseId.optional(),
        titleProperty: z.string().trim().min(1).max(100).optional(),
    });
    app.patch("/api/integrations/:id", async (req) => {
        const { id } = req.params as { id: string };
        const cur = integration(id);
        notShared(id);
        const b = UpdateSchema.parse(req.body);
        const pick = (keys: string[]) => Object.fromEntries(keys.filter((k) => (b as Record<string, unknown>)[k] !== undefined).map((k) => [k, (b as Record<string, unknown>)[k]]));
        const config = cur.kind === "github" ? pick(["owner", "repo", "apiUrl"]) : cur.kind === "notion" ? pick(["databaseId", "titleProperty", "apiUrl"]) : pick(["baseUrl", "projectKey", "email", "issueType"]);
        if (typeof config.projectKey === "string") config.projectKey = config.projectKey.toUpperCase();
        // The stored token is only sent where it was entered for: a new address needs it again.
        const was = { ...(cur.kind === "github" ? { apiUrl: "https://api.github.com" } : cur.kind === "notion" ? { apiUrl: "https://api.notion.com" } : {}), ...(cur.config as { apiUrl?: string; baseUrl?: string }) };
        const moved = (["apiUrl", "baseUrl"] as const).some((k) => typeof config[k] === "string" && String(config[k]).replace(/\/+$/, "") !== String(was[k] ?? "").replace(/\/+$/, ""));
        if (moved && !b.token) throw new HttpError(400, NEW_SECRET_NEEDED);
        await guardUrls({ kind: cur.kind, ...(config as { apiUrl?: string; baseUrl?: string }) });
        return store.update(id, { name: b.name, token: b.token, config })!;
    });

    app.delete("/api/integrations/:id", async (req, reply) => {
        const { id } = req.params as { id: string };
        integration(id);
        notShared(id);
        store.remove(id);
        return reply.code(204).send();
    });

    /** A real call to the tracker. A failed check is an answer, not a server error. */
    app.post("/api/integrations/:id/test", async (req) => {
        const { id } = req.params as { id: string };
        integration(id);
        try {
            return { ok: true, message: await store.provider(id)!.verify() };
        } catch (e) {
            if (e instanceof TrackerError) return { ok: false, code: e.code, message: e.message };
            throw e;
        }
    });

    // ── issues from findings ───────────────────────────────────────────────────
    const getTest = (id: string) => {
        const t = repo.getTest(id);
        if (!t) throw new HttpError(404, "Test not found");
        return t;
    };

    app.get("/api/tests/:id/issues", async (req) => store.linksForTest(getTest((req.params as { id: string }).id).id));

    /** Requests in flight per test + integration: a double click must not create two issues. */
    const inFlight = new Map<string, Promise<unknown>>();
    const findings = new CandidateFindingStore(p.sql);
    /** A person files only what was confirmed, or what the engine handed to a person; an issue links to the group, once per tracker. */
    const FILABLE: readonly FindingState[] = ["confirmed", "classified", "needs_manual_review"];

    app.post("/api/tests/:id/issue", async (req, reply) => {
        const t = getTest((req.params as { id: string }).id);
        const { integrationId } = z.object({ integrationId: z.string().min(1) }).parse(req.body);
        const conn = store.get(integrationId);
        if (!conn || conn.projectId !== t.projectId) throw new HttpError(404, "Issue tracker connection not found for this project");
        if (t.validationStatus !== "NEEDS_REVIEW" && t.validationStatus !== "FAILED_VALIDATION") {
            throw new HttpError(422, "Issues can only be created for a test that found something or could not be made to pass.");
        }
        // The test's finding gets the finding's full, masked report (and its link), the same as its own File issue.
        const finding = (await findings.ofTests(t.projectId, [t.id])).find((f) => FILABLE.includes(f.state));
        if (finding) return fileFinding(req, reply, t.projectId, finding, integrationId);
        const existing = store.linkFor(t.id, integrationId);
        if (existing) return reply.code(200).send({ link: existing, existing: true });

        const key = `${t.id}:${integrationId}`;
        const pending = inFlight.get(key);
        if (pending) {
            await pending.catch(() => undefined);
            const made = store.linkFor(t.id, integrationId);
            if (made) return reply.code(200).send({ link: made, existing: true });
        }
        const work = (async () => {
            const last = repo.listExecutions(t.id)[0] as { status: string; startedAt: string; durationMs: number | null; steps: Array<{ index: number; status: string }> } | undefined;
            const base = (process.env.PUBLIC_URL || `${req.protocol}://${req.headers.host}`).replace(/\/+$/, "");
            const draft = buildIssueDraft({
                testKey: t.testKey,
                title: t.title,
                suite: t.suite,
                // The steps that ran (reusable steps put in place): the run's step numbers, and so "failed here", follow them.
                spec: blockView(repo.db, t.projectId)(t.spec),
                validationStatus: t.validationStatus as "NEEDS_REVIEW" | "FAILED_VALIDATION",
                reason: t.validationReason,
                severity: assessSeverity(t.spec, t.validationStatus, t.validationReason),
                stepResults: last?.steps ?? [],
                lastRun: last ? { status: last.status, startedAt: last.startedAt, durationMs: last.durationMs } : undefined,
                appUrl: repo.getLatestApplicationPublic(t.projectId)?.url as string | undefined,
                testUrl: `${base}/#/tests/${t.id}`,
                evidenceSummary: await evidenceSentence(repo, ctx.p.store, t.id),
                relatedSentry: cachedTopIssue(repo, t.id),
            });
            try {
                const issue = await store.provider(integrationId)!.createIssue(draft);
                return store.addLink({ testId: t.id, integrationId, provider: conn.kind, externalId: issue.externalId, url: issue.url, title: draft.title });
            } catch (e) {
                return trackerUpstream(e);
            }
        })();
        inFlight.set(key, work);
        try {
            return reply.code(201).send({ link: await work, existing: false });
        } finally {
            inFlight.delete(key);
        }
    });

    // ── issues from a finding group (testing-engine Phase 5 C3) ───────────────────
    app.post("/api/projects/:id/findings/:fid/issue", async (req, reply) => {
        const { id, fid } = req.params as { id: string; fid: string };
        ctx.project(id);
        const { integrationId } = z.object({ integrationId: z.string().min(1).max(100) }).strict().parse(req.body ?? {});
        const conn = store.get(integrationId);
        if (!conn || conn.projectId !== id) throw new HttpError(404, "Issue tracker connection not found for this project");
        const r = await findings.get(id, fid);
        if (!r) throw new HttpError(404, "Finding not found");
        return fileFinding(req, reply, id, r, integrationId);
    });

    /** Files a finding group's report once per tracker; the link is kept with the finding (another bug of the same test is filed on its own). */
    async function fileFinding(req: FastifyRequest, reply: FastifyReply, id: string, r: CandidateFindingRecord, integrationId: string) {
        const fid = r.id;
        const conn = store.get(integrationId)!;
        const linked = () => store.linksForFinding(fid, integrationId)[0];
        const existing = linked();
        // A bug fixed after it was filed that came back gets a new issue linking the old one (reports-8); otherwise the link stands.
        const history = existing ? await findings.history(id, fid) : [];
        const cameBack = existing ? fixedSinceFiled(existing, history) : undefined;
        if (existing && !cameBack) return reply.code(200).send({ link: existing, existing: true });
        if (!FILABLE.includes(r.state)) throw new HttpError(422, "Only a Confirmed finding, or one that needs manual review, can be filed as an issue.");
        const groupIds = r.groupId ? ((await findings.groups(id)).find((g) => g.id === r.groupId)?.findingIds ?? [fid]) : [fid];
        const members = [r, ...(await Promise.all(groupIds.filter((x) => x !== fid).map((x) => findings.get(id, x)))).filter((m): m is CandidateFindingRecord => !!m)];
        const t = r.testId ? repo.getTest(r.testId) : undefined;
        if (!t || t.projectId !== id || t.unreadable) throw new HttpError(422, "This finding has no saved test to link the issue to.");

        // A double click waits for the first request and gets its link.
        const key = `finding:${r.groupId ?? fid}:${integrationId}`;
        const pending = inFlight.get(key);
        if (pending) {
            await pending.catch(() => undefined);
            const made = linked();
            if (made && !fixedSinceFiled(made, history)) return reply.code(200).send({ link: made, existing: true });
        }
        const work = (async () => {
            const testOf = (m: CandidateFindingRecord) => {
                const mt = m.testId ? repo.getTest(m.testId) : undefined;
                return mt && mt.projectId === id && !mt.unreadable ? { id: mt.id, title: mt.title, spec: mt.spec, meta: mt.generationMeta, reason: mt.validationReason } : undefined;
            };
            const views = members.map((m) => fromCandidate(m, testOf(m)));
            const base = (process.env.PUBLIC_URL || `${req.protocol}://${req.headers.host}`).replace(/\/+$/, "");
            // The finding's run page: its card shows the screenshots and traces the issue lists (the test page shows only its executions).
            const runId = r.lastJobId ?? r.firstJobId;
            const evidenceUrl = runId ? `${base}/#/projects/${id}/runs/${runId}` : `${base}/#/tests/${t.id}`;
            const report = buildFindingReport({
                members: views,
                spec: blockView(repo.db, id)(t.spec),
                area: t.suite,
                environment: { appUrl: findingAppUrl(repo.db, r) ?? (repo.getLatestApplicationPublic(id)?.url as string | undefined), appVersion: r.appVersion, browser: t.kind === "web" ? VERIFY_BROWSER : null },
                evidenceUrl,
                // The cause verification kept on the group, else the repository's deterministic answer. No AI call is made here.
                rootCause: members.find((m) => m.rootCause)?.rootCause ?? (await projectRootCause(p, id, views)),
                answers: await findingAnswers(repo.db, p.store, r),
                accounts: accountSignIns(repo, new SecretBox(p.config.dataDir, p.config.SECRET_KEY), id),
                // The finding's own run and the files it kept (never another run's of the same test).
                ...(await findingRunFiles(p.sql, r)),
                // The AI explanation verification stored for this finding, when there is one (RQ-A's reader of the history notes).
                ...(await latestExplanation(p.sql, id, r.id).then((x) => (x ? { analysis: { text: x.explanation, next: x.next } } : {}))),
            });
            const old = cameBack ? existing! : undefined;
            // The run that saw it again, as the reopen after that fix names it (regression-service.ts reopenReturned).
            const reopened = cameBack && history.find((e) => e.seq > cameBack.seq && e.from === "fixed");
            const seenIn = /\brun ([0-9a-f]{8})/.exec(reopened ? (reopened.reason ?? "") : "")?.[1] ?? r.lastJobId;
            const draft = findingIssueDraft(report, evidenceUrl, old && { url: old.url, fixedAt: cameBack!.at, runId: seenIn });
            try {
                const issue = await store.provider(integrationId)!.createIssue(draft);
                const made = { provider: conn.kind, externalId: issue.externalId, url: issue.url, title: draft.title };
                // A finding's own link now names the new issue; a test-level one stays for the test's other findings.
                if (!old) return store.addLink({ testId: t.id, findingId: fid, integrationId, ...made });
                await findings.note(id, fid, { by: "engine", reason: `Filed again: the bug came back after it was fixed. The new issue is ${issue.url}; the earlier one was ${old.url}.` });
                return old.findingId ? store.replaceLink(old.id, made) : store.addLink({ testId: t.id, findingId: fid, integrationId, ...made });
            } catch (e) {
                return trackerUpstream(e);
            }
        })();
        inFlight.set(key, work);
        try {
            return reply.code(201).send({ link: await work, existing: false });
        } finally {
            inFlight.delete(key);
        }
    }

    // ── CI: re-run a project's tests ───────────────────────────────────────────
    const CiCredentials = z
        .object({ username: z.string().max(300).optional(), password: z.string().max(300).optional(), apiToken: z.string().max(4000).optional(), apiAuthHeader: z.string().max(4000).optional() })
        .optional();
    /**
     * Validate every executable test of a project against an address (what `ai-test run --server` does after
     * importing specs). Mobile tests need an emulator and are left alone. Credentials, when given, are stored
     * encrypted on a new application record like any other run.
     */
    app.post("/api/projects/:id/validation", async (req, reply) => {
        const { id } = req.params as { id: string };
        assertTestingProject(ctx.project(id));
        // A Test Case Generation project runs nothing: refused before anything (a new application record) is saved.
        await refuseTestsInCaseAgentProject(repo, id);
        const body = z.object({ baseUrl: z.string().url().optional(), apiBaseUrl: z.string().url().optional(), credentials: CiCredentials, ...EnvironmentChoice.shape }).parse(req.body ?? {});
        assertMaySaveSignIn(ctx.app, req, id, body.credentials); // its sign-in would become the saved one: that needs the project-settings permission
        const tests = repo.listTests(id).filter((t) => t.kind !== "mobile" && t.kind !== "desktop" && defaultAdapterFor(t.spec.kind).executable);
        if (tests.length === 0) throw new HttpError(422, "This project has no tests that can be run yet.");
        // Against a named environment (staging, production...): its own address, credentials and variables; results are stored for it.
        if (body.environment) {
            const started = await startEnvironmentRun({ repo, p: ctx.p, applicationFor: (pid) => ctx.applicationFor(pid), assertNoActiveJob: ctx.assertNoActiveJob }, id, tests, body.environment, body.confirmProduction);
            return reply.code(202).send(started);
        }
        await ctx.assertNoActiveJob(id, { verifyYields: true });
        let application: { id: string; url: string };
        const hasCredentials = Boolean(body.credentials && Object.keys(body.credentials).length);
        const latest = repo.getLatestApplicationPublic(id);
        // A pipeline's address is for its run only: schedules, deploys and re-runs keep testing the project's own.
        const runOnly = Boolean(latest && body.baseUrl && !sameAddress(body.baseUrl, String(latest.url)));
        if (hasCredentials || body.apiBaseUrl || runOnly) {
            const url = body.baseUrl ?? (latest?.url as string | undefined);
            if (!url) throw new HttpError(400, "This project has no application yet; provide baseUrl");
            await assertRunTarget(id, url);
            if (body.apiBaseUrl) await assertAllowedTarget(body.apiBaseUrl);
            const apiBaseUrl = body.apiBaseUrl ?? latest?.config?.apiBaseUrl;
            const kept = { ...DEFAULT_JOB_OPTIONS, ...(apiBaseUrl ? { apiBaseUrl } : {}) };
            if (hasCredentials) adoptSignIn(ctx.p, id, url, body.credentials); // a CI run's sign-in is the project's saved one (Settings wins)
            application = { id: repo.createApplication(id, url, kept, hasCredentials ? body.credentials : undefined, runOnly), url };
        } else {
            // The project's own address (given or not): its application row is reused, not copied each run.
            application = await ctx.applicationFor(id, latest ? undefined : body.baseUrl);
        }
        const job = await ctx.startValidationJob(id, application.id, tests.map((t) => t.id));
        return reply.code(202).send({ jobId: job.id, testCount: tests.length });
    });
}
