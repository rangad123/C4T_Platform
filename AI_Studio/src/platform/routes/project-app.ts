/**
 * The app a project tests (round 37; project-app.ts):
 *
 *   GET  /api/projects/:id/app-details            → { webUrl, android: { apk, appPackage, playStoreUrl }, ios: { bundleId } }
 *   PUT  /api/projects/:id/app-details            { webUrl?, playStoreUrl?, iosBundleId? } → the same answer
 *
 * The .apk keeps its own upload (POST /api/projects/:id/mobile-app/apk). A Google Play link also sets the Android package when none
 * is set yet, since the link names it. The iOS bundle id is saved in the Mobile app setting, where iOS runs read it (an iPhone app is the one
 * already installed on the simulator: no app file or store link is taken).
 */
import { z } from "zod";
import { isAppUri } from "../../engine/desktop/target.js";
import { IOS_BUNDLE_ID, type MobileTarget } from "../../engine/mobile/target.js";
import type { Platform } from "../bootstrap.js";
import type { Row } from "../db.js";
import { HttpError } from "../http-error.js";
import { assertAllowedTarget } from "../net-guard.js";
import { playStoreLink, ProjectAppStore } from "../project-app.js";
import type { Repo } from "../repo.js";
import type { FastifyInstance } from "fastify";
import { parsePlain } from "./project-settings.js";

export interface ProjectAppDeps {
    app: FastifyInstance;
    p: Platform;
    repo: Repo;
    project(id: string): Row;
    assertNoActiveJob(projectId: string): Promise<void>;
    latestMobile(projectId: string): MobileTarget | undefined;
    /** Saves the Mobile app setting as a new application row (server.ts). */
    saveMobile(projectId: string, next: Partial<MobileTarget>): Promise<unknown>;
    /** Makes `url` the project's application address (a new application row; sign-in details kept on the same site). */
    setWebAddress(projectId: string, url: string): Promise<void>;
}

export const WEB_URL_PROBLEM = "Enter the application's address, starting with http:// or https://.";

/** A web address as the form sends it: http(s) only, checked against the platform's address rules before anything is saved. */
export async function checkedWebUrl(raw: string): Promise<string> {
    let u: URL;
    try {
        u = new URL(raw.trim());
    } catch {
        throw new HttpError(400, WEB_URL_PROBLEM);
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new HttpError(400, WEB_URL_PROBLEM);
    if (u.username || u.password) throw new HttpError(400, "The address must not contain a user name or password. Put sign-in details in the project's test accounts instead.");
    await assertAllowedTarget(u.href);
    return u.href;
}

/** The app details of a create or update request, checked: each is undefined (leave), null (clear) or the normal form. */
export const AppDetailsBody = z.object({
    webUrl: z.string().max(2000).optional(),
    playStoreUrl: z.string().max(500).nullable().optional(),
    iosBundleId: z.string().max(200).optional(),
});
export type AppDetailsInput = z.infer<typeof AppDetailsBody>;

export async function checkedAppDetails(body: AppDetailsInput): Promise<{ webUrl?: string; play?: { url: string; appPackage: string } | null; iosBundleId?: string }> {
    const out: { webUrl?: string; play?: { url: string; appPackage: string } | null; iosBundleId?: string } = {};
    if (body.webUrl !== undefined && body.webUrl.trim()) out.webUrl = await checkedWebUrl(body.webUrl);
    if (body.playStoreUrl !== undefined) {
        if (body.playStoreUrl === null || !body.playStoreUrl.trim()) out.play = null;
        else {
            const r = playStoreLink(body.playStoreUrl);
            if ("error" in r) throw new HttpError(400, r.error);
            out.play = r;
        }
    }
    const bundle = body.iosBundleId?.trim();
    if (bundle) {
        if (!IOS_BUNDLE_ID.test(bundle)) throw new HttpError(400, "A bundle id looks like com.example.App: words of letters, digits and hyphens joined by dots.");
        out.iosBundleId = bundle;
    }
    return out;
}

export function registerProjectAppRoutes(d: ProjectAppDeps) {
    const { app, p, repo, project } = d;
    const store = new ProjectAppStore(p.db);

    const answer = (projectId: string) => {
        const row = store.get(projectId);
        const m = d.latestMobile(projectId);
        const url = repo.getLatestApplicationPublic(projectId)?.url as string | undefined;
        return {
            webUrl: url && !isAppUri(url) && /^https?:/i.test(url) ? url : null,
            android: { apk: m?.apkPath ? (m.apkPath.split(/[\\/]/).pop() ?? "app.apk") : null, appPackage: m?.appPackage ?? null, playStoreUrl: row.playStoreUrl },
            ios: { bundleId: m?.iosBundleId ?? null },
        };
    };

    /** Saves checked details (create and update share this). */
    const apply = async (projectId: string, c: Awaited<ReturnType<typeof checkedAppDetails>>) => {
        if (c.webUrl) await d.setWebAddress(projectId, c.webUrl);
        if (c.play !== undefined) store.set(projectId, { playStoreUrl: c.play?.url ?? null });
        // The link names the Android package: use it when the project has none yet (a package already set is never replaced).
        if (c.play) {
            const m = d.latestMobile(projectId);
            if (!m?.appPackage) await d.saveMobile(projectId, { ...(m ?? {}), appPackage: c.play.appPackage });
        }
        if (c.iosBundleId) await d.saveMobile(projectId, { ...(d.latestMobile(projectId) ?? {}), iosBundleId: c.iosBundleId });
    };

    app.get("/api/projects/:id/app-details", async (req) => {
        const { id } = req.params as { id: string };
        project(id);
        return answer(id);
    });

    app.put("/api/projects/:id/app-details", async (req) => {
        const { id } = req.params as { id: string };
        project(id);
        await apply(id, await checkedAppDetails(parsePlain(AppDetailsBody.strict(), req.body)));
        return answer(id);
    });

    return { apply };
}
