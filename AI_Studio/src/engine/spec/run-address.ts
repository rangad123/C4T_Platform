/**
 * Every address a test opens or calls is checked at the moment the step runs.
 *
 * Why this exists: an address is checked when a test is saved, but then it can still hold `{{placeholders}}`, and a data set row, an environment
 * variable or a captured value decides the rest when the test runs. `f{{p}}` with the value `ile:///etc/hosts` is a file: address by then. So:
 *   - in the generated script (`RUN_ADDRESS_HELPER_SOURCE`), `allowedAddress` judges the finished address right before each navigate and request;
 *   - the same text compiled here (`checkedAddress`) judges the steps the platform drives itself while the AI writes a test;
 *   - at save, `placeholderCanMoveAddress` refuses a placeholder that could change the scheme or the host, while private targets are blocked.
 *
 * The verdict is the outbound guard's (`assertAllowedTarget`, platform/http/net-guard.ts): http(s) only, the application's own site always passes, and
 * with BLOCK_PRIVATE_TARGETS=true nothing else may be loopback, a private range or a link-local address (169.254.169.254), by name or by what
 * the name resolves to. A test run by a runner agent uses the agent's own setting, as the agent's network is its owner's.
 */
import { lookup } from "node:dns/promises";

/** Starts every refusal of this rule; tests and the docs rely on the wording. */
export const RUN_ADDRESS_RULE = "This address cannot be used by a test";

/** The one import of the helper: it looks a name up, nothing else. The guard for hand-written scripts allows it so a taken-over script still runs. */
export const RUN_ADDRESS_MODULE = "node:dns/promises";
export const RUN_ADDRESS_IMPORT = `import { lookup as addressLookup } from "${RUN_ADDRESS_MODULE}";\n`;

/**
 * Plain JavaScript on purpose (no type annotations): the text is pasted into generated scripts and also compiled with `new Function`, so the
 * platform and its tests run the exact helper the scripts carry. A script has no access to platform/http/net-guard.ts, so `privateAddress` repeats
 * the rules of `isPrivateHost` for an address as the URL parser writes it (tests/platform/runs/run-address-unit.test.ts holds the two together).
 */
export const RUN_ADDRESS_HELPER_SOURCE = String.raw`/** The rule of platform/http/net-guard.ts, for an address read by the URL parser. */
function privateAddress(raw) {
    const h = String(raw).toLowerCase().replace(/\.$/, "");
    if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".internal")) return true;
    const v4 = /^(\d+)\.(\d+)\.(\d+)\.\d+$/.exec(h);
    if (v4) {
        const a = Number(v4[1]);
        const b = Number(v4[2]);
        const c = Number(v4[3]);
        return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113) || a >= 224;
    }
    if (!h.includes(":")) return false;
    // The eight groups, so every spelling of an address gets the same answer (a dotted tail comes from a name lookup).
    let s = h;
    const tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
    if (tail) s = s.slice(0, tail.index) + ((Number(tail[1]) << 8) | Number(tail[2])).toString(16) + ":" + ((Number(tail[3]) << 8) | Number(tail[4])).toString(16);
    const halves = s.split("::");
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
    const g = [...left, ...Array(halves.length === 2 ? Math.max(0, 8 - left.length - right.length) : 0).fill("0"), ...right].map((x) => parseInt(x, 16));
    if (halves.length > 2 || g.length !== 8 || g.some((x) => !(x >= 0 && x <= 0xffff))) return false;
    const inner = (hi, lo) => privateAddress([hi >> 8, hi & 255, lo >> 8, lo & 255].join("."));
    const zeros = (from, to) => g.slice(from, to).every((x) => x === 0);
    // IPv4-mapped (::ffff:), the old IPv4-compatible form (::, which also holds :: and ::1) and NAT64 (64:ff9b::) carry an IPv4 address
    // in the last 32 bits, 6to4 (2002:AABB:CCDD::) in groups 1-2: judged as that address.
    if ((zeros(0, 5) && (g[5] === 0xffff || g[5] === 0)) || (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6))) return inner(g[6], g[7]);
    if (g[0] === 0x2002) return inner(g[1], g[2]);
    // fc00::/7 unique local, fe80::/10 link-local and the old fec0::/10 site-local, ff00::/8 multicast.
    return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xff80) === 0xfe80 || (g[0] & 0xff00) === 0xff00;
}

/** The finished address of a step, as the browser or the request will use it. Throws before anything is opened or sent. */
async function allowedAddress(address, base) {
    const denied = (why) => new Error(${JSON.stringify(RUN_ADDRESS_RULE)} + ": " + why + " Nothing was opened or sent.");
    let target;
    try {
        target = new URL(String(address), base);
    } catch {
        throw denied("it is not a valid address.");
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") throw denied("only http and https addresses can be used, not " + target.protocol);
    let own = "";
    try {
        own = new URL(String(base)).origin;
    } catch {
        // a base that cannot be read has no site of its own
    }
    if (target.origin === own || process.env.BLOCK_PRIVATE_TARGETS !== "true") return target.toString();
    const host = target.hostname.replace(/^\[|\]$/g, "");
    const found = host.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(host) ? [] : await addressLookup(host, { all: true }).catch(() => []);
    if (privateAddress(host) || found.some((a) => privateAddress(a.address))) throw denied(target.host + " is a private or loopback address.");
    return target.toString();
}

/**
 * A browser context a helper opens itself (another account, a cold load), kept to the proxy the test's own page has: a runner's address
 * guard or a company proxy (net/test-proxy.ts puts it in the run's config), and no service worker answers past it.
 */
async function guardedContext(browser, options) {
    const proxy = test.info().project.use.proxy;
    return browser.newContext({ ...options, ...(proxy ? { proxy } : {}), serviceWorkers: "block" });
}
`;

type Lookup = (host: string, o: { all: true }) => Promise<Array<{ address: string }>>;
export interface RunAddressRuntime {
    allowedAddress(address: string, base: string): Promise<string>;
    privateAddress(host: string): boolean;
}

/** The helper compiled (the exact text scripts carry). Tests hand in their own `lookup`. */
export function loadRunAddressRuntime(addressLookup: Lookup = lookup): RunAddressRuntime {
    return new Function("addressLookup", `${RUN_ADDRESS_HELPER_SOURCE}\nreturn { allowedAddress, privateAddress };`)(addressLookup) as RunAddressRuntime;
}

let runtime: RunAddressRuntime | undefined;

/** For a step the platform opens itself (the AI writing a test): the same verdict, the same message. */
export function checkedAddress(address: string, base: string): Promise<string> {
    runtime ??= loadRunAddressRuntime();
    return runtime.allowedAddress(address, base);
}

/**
 * Could a `{{placeholder}}` in this address change its scheme or its host? True for one in front of the end of the host, and for one right
 * after a first `/` or after text that could still be a scheme (`/{{p}}` with `/evil.example` is `//evil.example`; `f{{p}}` with `ile:///x` is a
 * file: address). Backslashes count as `/`, and tabs and line breaks are dropped, as the URL parser does.
 */
export function placeholderCanMoveAddress(value: string): boolean {
    const text = value.replace(/[\t\r\n]/g, "").replace(/\\/g, "/").trim();
    const at = text.indexOf("{{");
    if (at < 0) return false;
    const before = text.slice(0, at);
    const hostIsDone = /^(?:[a-z][a-z0-9+.-]*:)?\/\/[^/?#]+[/?#]/i.test(before);
    const inPathOrQuery = /^\/[^/]/.test(before) || /^[^/:?#]+\//.test(before) || /^[^/:?#]*[?#]/.test(before);
    return !hostIsDone && !inPathOrQuery;
}
