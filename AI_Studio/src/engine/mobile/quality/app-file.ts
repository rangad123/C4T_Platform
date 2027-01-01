/**
 * Phone app file checks (OWASP MASVS-PLATFORM, -STORAGE, -NETWORK): static, from the uploaded .apk only, never the live app.
 *
 *  - android:debuggable="true" (high), android:allowBackup not false (low), android:usesCleartextTraffic="true" or a network security config whose
 *    base-config allows cleartext (medium);
 *  - activities, services, receivers and providers other apps can open with no permission (low; the launcher screen is meant to be);
 *  - secret keys in a format that names itself in resources.arsc or the app's code (high; shown masked).
 *
 * The platform runs them on the stored .apk when a phone exploration's plan comes back (job-runner.ts), and again whenever the check test runs
 * (run-checks.ts).
 */
import { unzip, type UnzipFileFilter, type Unzipped } from "fflate";
import { KEY_FORMAT } from "../../../shared/redact-text.js";
import { PACKAGE } from "../target.js";
import type { AppFileIssue } from "./types.js";

// ── the binary AndroidManifest.xml (AXML) ───────────────────────────────────

export interface XmlElement {
    name: string;
    attrs: Record<string, string | number | boolean>;
    /** Index of the enclosing element, -1 for the root. */
    parent: number;
}

/** The android: attributes the checks read, by resource id: build tools may empty or rename their names in the string pool. */
const ATTR_BY_ID: Record<number, string> = {
    0x01010003: "name",
    0x01010006: "permission",
    0x01010007: "readPermission",
    0x01010008: "writePermission",
    0x0101000f: "debuggable",
    0x01010010: "exported",
    0x01010280: "allowBackup",
    0x010104ec: "usesCleartextTraffic",
};

function stringPool(v: DataView, at: number, size: number): string[] {
    const head = v.getUint16(at + 2, true);
    const count = v.getUint32(at + 8, true);
    if (count > size / 4) throw new Error("bad string pool");
    const utf8 = (v.getUint32(at + 16, true) & 0x100) !== 0;
    const base = at + v.getUint32(at + 20, true);
    const bytes = (p: number, n: number) => new Uint8Array(v.buffer, v.byteOffset + p, n);
    return Array.from({ length: count }, (_, i) => {
        let p = base + v.getUint32(at + head + i * 4, true);
        if (utf8) {
            p += v.getUint8(p) & 0x80 ? 2 : 1; // the length in UTF-16 units, not needed
            let n = v.getUint8(p);
            if (n & 0x80) n = ((n & 0x7f) << 8) | v.getUint8(++p);
            return new TextDecoder().decode(bytes(p + 1, n));
        }
        let n = v.getUint16(p, true);
        if (n & 0x8000) n = ((n & 0x7fff) << 16) | v.getUint16((p += 2), true);
        return new TextDecoder("utf-16le").decode(bytes(p + 2, n * 2));
    });
}

/** The elements of a binary XML file in document order, with their attributes (booleans as booleans, strings as strings, the rest as numbers). */
export function readAxml(buf: Uint8Array): XmlElement[] {
    const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    if (buf.length < 8 || v.getUint16(0, true) !== 0x0003) throw new Error("not a binary XML file");
    let strings: string[] = [];
    let ids: number[] = [];
    const out: XmlElement[] = [];
    const open: number[] = [];
    for (let at = v.getUint16(2, true); at + 8 <= buf.length; ) {
        const type = v.getUint16(at, true);
        const head = v.getUint16(at + 2, true);
        const size = v.getUint32(at + 4, true);
        if (size < 8 || at + size > buf.length) break;
        if (type === 0x0001) strings = stringPool(v, at, size);
        else if (type === 0x0180) ids = Array.from({ length: (size - head) >> 2 }, (_, i) => v.getUint32(at + head + i * 4, true));
        else if (type === 0x0102) {
            const ext = at + head;
            const start = ext + v.getUint16(ext + 8, true);
            const step = v.getUint16(ext + 10, true);
            const attrs: XmlElement["attrs"] = {};
            for (let i = 0, n = v.getUint16(ext + 12, true); i < n; i++) {
                const a = start + i * step;
                const ni = v.getUint32(a + 4, true);
                const kind = v.getUint8(a + 15);
                const data = v.getUint32(a + 16, true);
                attrs[ATTR_BY_ID[ids[ni] ?? 0] ?? strings[ni] ?? ""] = kind === 0x12 ? data !== 0 : kind === 0x03 ? (strings[data] ?? "") : data;
            }
            out.push({ name: strings[v.getUint32(ext + 4, true)] ?? "", attrs, parent: open.at(-1) ?? -1 });
            open.push(out.length - 1);
        } else if (type === 0x0103) open.pop();
        at += size;
    }
    return out;
}

// ── the checks ──────────────────────────────────────────────────────────────

const COMPONENTS = new Set(["activity", "activity-alias", "service", "receiver", "provider"]);
const MAX_NAMES = 10;
const MAX_SECRETS = 5;
/** Larger entries are not read (a zip can claim any size). */
const MAX_ENTRY = 64 * 1024 * 1024;
const MAX_RES_XML = 1024 * 1024;
// A Google API key (Firebase's, in nearly every app) and a Stripe publishable key are meant to ship inside apps.
const PUBLIC_KEY = /^(?:AIza|pk_)/;
// With its body: code that reads keys holds the bare header line.
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:\s|\\n)*[A-Za-z0-9+/]{40,}/g;

/**
 * KEY_FORMAT without its leading word boundary, held to one in code: a string in a .dex file or resources.arsc starts right after its length
 * byte, which is a letter or a digit for many key lengths (a 107-character Stripe key follows "k"). The byte before is therefore a boundary,
 * or exactly the key's length (one byte, or the low byte of two), so "risk_test_results" in code is still not a key.
 */
const KEY_SCAN = new RegExp(KEY_FORMAT.source.replace(/^\\b/, ""), "g");
const startsString = (text: string, m: RegExpMatchArray): boolean => {
    const at = m.index ?? 0;
    const before = at > 0 ? text.charCodeAt(at - 1) : 0;
    return at === 0 || !/\w/.test(text[at - 1]!) || before === (m[0].length & 0xff);
};

const mask = (s: string) => (s.startsWith("-----") ? "a private key" : `${s.slice(0, 4)}… (${s.length} characters)`);

/** fflate unzips large entries on worker threads: the server's event loop stays free while an app of hundreds of megabytes is read. */
const unzipped = (apk: Uint8Array, filter: UnzipFileFilter) => new Promise<Unzipped>((ok, fail) => unzip(apk, { filter }, (e, f) => (e ? fail(e) : ok(f))));

/** The package name the app file declares (its manifest's `package`), or undefined when it cannot be read. */
export async function apkPackage(apk: Uint8Array): Promise<string | undefined> {
    try {
        const manifest = (await unzipped(apk, (f) => f.name === "AndroidManifest.xml" && f.originalSize <= MAX_ENTRY))["AndroidManifest.xml"];
        const pkg = manifest ? readAxml(manifest).find((e) => e.name === "manifest")?.attrs.package : undefined;
        return typeof pkg === "string" && PACKAGE.test(pkg) ? pkg : undefined;
    } catch {
        return undefined;
    }
}

/** The problems an app file has, from its manifest, its network security config and the strings in its resources and code. */
export async function checkAppFile(apk: Uint8Array): Promise<AppFileIssue[]> {
    const fits: UnzipFileFilter = (f) => f.originalSize <= (f.name.startsWith("res/") ? MAX_RES_XML : MAX_ENTRY);
    // fflate starts a worker for every large entry at once and copies the whole app file into each (an 80 MB app with 8 code files grew
    // the server by 750 MB), so the code and resources.arsc are read one at a time below; the manifest and resource XML here.
    const code = new Set<string>();
    const files = await unzipped(apk, (f) => {
        if (f.name === "resources.arsc" || /^classes\d*\.dex$/.test(f.name)) {
            code.add(f.name);
            return false;
        }
        return fits(f) && (f.name === "AndroidManifest.xml" || /^res\/.+\.xml$/.test(f.name));
    });
    const manifest = files["AndroidManifest.xml"];
    if (!manifest) throw new Error("it has no AndroidManifest.xml");
    const els = readAxml(manifest);
    const app = els.find((e) => e.name === "application")?.attrs ?? {};
    const issues: AppFileIssue[] = [];

    if (app.debuggable === true) issues.push({ severity: "high", message: "The app file allows debugging (android:debuggable). Release builds should turn this off." });
    if (app.allowBackup !== false) issues.push({ severity: "low", message: "The app file does not turn off backups (android:allowBackup is not false), so the app's data can be copied off a phone. Check that it keeps nothing sensitive there, or set it to false." });
    if (app.usesCleartextTraffic === true) issues.push({ severity: "medium", message: "The app file allows unencrypted http traffic (android:usesCleartextTraffic). Check that every address the app calls uses https, then turn this off." });
    // The config's file name is often shortened by build tools, so every resource XML is looked at for a network security config.
    const cleartextConfig = Object.entries(files).some(([name, bytes]) => {
        if (!name.startsWith("res/")) return false;
        try {
            const x = readAxml(bytes);
            return x[0]?.name === "network-security-config" && x.some((e) => e.name === "base-config" && e.attrs.cleartextTrafficPermitted === true);
        } catch {
            return false;
        }
    });
    if (cleartextConfig) issues.push({ severity: "medium", message: "The app's network security config allows unencrypted http to every address (base-config cleartextTrafficPermitted). Check that every address the app calls uses https, then turn this off." });

    const open = els.flatMap((e, i) => {
        if (!COMPONENTS.has(e.name)) return [];
        const filters = els.flatMap((f, j) => (f.parent === i && f.name === "intent-filter" ? [j] : []));
        // Before Android 12 an intent filter made a component open to other apps; from 12 on it must say so, so this holds for both.
        const exported = e.attrs.exported ?? (e.name !== "provider" && filters.length > 0);
        const guarded = [e.attrs.permission, e.attrs.readPermission, e.attrs.writePermission, app.permission].some((p) => typeof p === "string" && p.length > 0);
        const launcher = els.some((a) => filters.includes(a.parent) && a.name === "action" && a.attrs.name === "android.intent.action.MAIN");
        return exported === true && !guarded && !launcher ? [String(e.attrs.name ?? e.name)] : [];
    });
    if (open.length) {
        const more = open.length > MAX_NAMES ? ` and ${open.length - MAX_NAMES} more` : "";
        issues.push({ severity: "low", message: `${open.length} part${open.length === 1 ? "" : "s"} of the app can be opened by other apps with no permission (exported, no android:permission): ${open.slice(0, MAX_NAMES).join(", ")}${more}. Check that each is meant to be open to other apps.` });
    }

    const seen = new Set<string>();
    for (const name of code) {
        const bytes = (await unzipped(apk, (f) => f.name === name && fits(f)))[name];
        if (!bytes) continue;
        // One file per turn of the event loop, so other requests are answered between them.
        await new Promise((r) => setImmediate(r));
        // shortcut: strings are read as single bytes, so a key held in a UTF-16 string pool is missed; read those pools if one is reported.
        const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
        for (const m of [...[...text.matchAll(KEY_SCAN)].filter((k) => startsString(text, k)), ...text.matchAll(PRIVATE_KEY)]) {
            if (PUBLIC_KEY.test(m[0]) || seen.has(m[0]) || seen.size >= MAX_SECRETS) continue;
            seen.add(m[0]);
            issues.push({ severity: "high", message: `The app file holds what looks like a secret key (${mask(m[0])}) in ${name}. Anyone can read it out of the app: check it, revoke it if it is real, and keep it on a server instead.` });
        }
    }
    return issues;
}

export type AppFileResult = { issues: AppFileIssue[] } | { problem: string };

/** The checks of a stored app file, or the plain reason it could not be read or checked. */
export async function appFileChecks(read: () => Uint8Array | Promise<Uint8Array>): Promise<AppFileResult> {
    try {
        return { issues: await checkAppFile(await read()) };
    } catch (e) {
        return { problem: `The app file could not be checked: ${e instanceof Error ? e.message : String(e)}` };
    }
}
