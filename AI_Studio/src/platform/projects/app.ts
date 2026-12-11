/**
 * The app a project tests, by platform (round 37, migration slot 47):
 *
 *   - Web: the application address. It is the project's latest application row, as before (nothing new is stored for it).
 *   - Android: an uploaded .apk (the Mobile app setting, `apkPath`, as before) or a Google Play link.
 *   - iOS: the bundle id only (the Mobile app setting); the app is the one already installed on the simulator.
 *
 * The Google Play link lives in `project_app_details`. Its iOS columns (an App Store link, an uploaded .ipa) are no longer written or read:
 * neither was ever used to run a test. The link is checked to be the real store's https address and is stored in one normal form, so
 * nothing else (another host, credentials, a port, a script) can be saved as a "store link".
 */
import type { Db } from "../db/db.js";

export const PROJECT_APP_MIGRATION = `
-- One row per project that has a store link or an uploaded iPhone app. The web address and the Android .apk stay where they were.
CREATE TABLE project_app_details (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    play_store_url TEXT,
    app_store_url TEXT,
    ios_app_name TEXT,
    ios_app_bytes INTEGER,
    ios_app_uploaded_at TEXT,
    updated_at TEXT NOT NULL
);
`;

export const PLAY_LINK_PROBLEM = "A Google Play link looks like https://play.google.com/store/apps/details?id=com.example.app.";

const ANDROID_PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;

/** The URL as typed, when it is plain https with no credentials or port; otherwise null. */
function httpsUrl(raw: string): URL | null {
    const text = raw.trim();
    if (!text || text.length > 500) return null;
    let u: URL;
    try {
        u = new URL(text);
    } catch {
        return null;
    }
    if (u.protocol !== "https:" || u.username || u.password || u.port) return null;
    return u;
}

/** A Google Play link, stored as `https://play.google.com/store/apps/details?id=<package>`, with the package it names. */
export function playStoreLink(raw: string): { url: string; appPackage: string } | { error: string } {
    const u = httpsUrl(raw);
    if (!u || u.hostname.toLowerCase() !== "play.google.com" || u.pathname.replace(/\/+$/, "") !== "/store/apps/details") return { error: PLAY_LINK_PROBLEM };
    const id = u.searchParams.get("id") ?? "";
    if (id.length > 200 || !ANDROID_PACKAGE.test(id)) return { error: PLAY_LINK_PROBLEM };
    return { url: `https://play.google.com/store/apps/details?id=${id}`, appPackage: id };
}

export interface AppDetailsRow {
    playStoreUrl: string | null;
}

export class ProjectAppStore {
    constructor(private readonly db: Db) {}

    get(projectId: string): AppDetailsRow {
        const r = this.db.get<{ play_store_url: string | null }>("SELECT play_store_url FROM project_app_details WHERE project_id = ?", projectId);
        return { playStoreUrl: r?.play_store_url ?? null };
    }

    set(projectId: string, patch: { playStoreUrl: string | null }): AppDetailsRow {
        const t = new Date().toISOString();
        this.db.tx(() => {
            this.db.run("DELETE FROM project_app_details WHERE project_id = ?", projectId);
            this.db.run("INSERT INTO project_app_details (project_id, play_store_url, updated_at) VALUES (?,?,?)", projectId, patch.playStoreUrl, t);
        });
        return this.get(projectId);
    }
}
