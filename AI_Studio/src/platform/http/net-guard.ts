import dns from "node:dns/promises";
import net from "node:net";
import { expandIPv6 } from "../../security/scope.js";
import { HttpError } from "./http-error.js";

/** Shared outbound-URL guard: used for tested applications, spec URLs, webhooks and issue-tracker URLs. */
export function isPrivateHost(raw: string): boolean {
    // A name is any case and may end in a dot (`localhost.`), an address may come in brackets or written out in full (`0:0:0:0:0:0:0:1`).
    // A zone id (`fe80::1%eth0`) is dropped: the URL parser refuses it, and it only comes with link-local addresses.
    const host = raw.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "").replace(/%.*$/, "");
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal")) return true;
    if (net.isIPv4(host)) {
        const [a, b, c] = host.split(".").map(Number) as [number, number, number];
        return (
            a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
            (a === 100 && b >= 64 && b <= 127) || // CGNAT
            (a === 198 && (b === 18 || b === 19)) || // benchmarking
            (a === 192 && b === 0 && (c === 0 || c === 2)) || // 192.0.0.0/24 (holds the 192.0.0.192 cloud metadata address) and the 192.0.2.0/24 test range
            (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113) || // test ranges
            a >= 224 // multicast, reserved and broadcast
        );
    }
    // Judged on the eight groups, so every spelling of an address (zero groups dropped, `::` anywhere, a dotted tail) gets the same answer.
    const g = expandIPv6(host);
    if (!g) return false;
    const v4 = (hi: number, lo: number) => isPrivateHost(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    const zeros = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
    // IPv4-mapped (::ffff:a.b.c.d), the old IPv4-compatible form (::a.b.c.d, which also holds :: and ::1) and NAT64 (64:ff9b::a.b.c.d)
    // carry an IPv4 address in the last 32 bits; 6to4 (2002:AABB:CCDD::) carries it in groups 1-2.
    if ((zeros(0, 5) && (g[5] === 0xffff || g[5] === 0)) || (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6))) return v4(g[6]!, g[7]!);
    if (g[0] === 0x2002) return v4(g[1]!, g[2]!);
    // fc00::/7 unique local, fe80::/10 link-local, the old fec0::/10 site-local, ff00::/8 multicast.
    const first = g[0]!;
    return (first & 0xfe00) === 0xfc00 || (first & 0xff80) === 0xfe80 || (first & 0xff00) === 0xff00;
}

/** An address someone typed (read against `base` when given, for a path): http(s) only and no user name or password in it, else a 400 in plain words. */
export function webAddress(raw: string, base?: string): URL {
    let u: URL;
    try {
        u = new URL(raw, base);
    } catch {
        throw new HttpError(400, "That is not a valid address.");
    }
    if (!/^https?:$/.test(u.protocol)) throw new HttpError(400, "Enter a full address starting with http:// or https://");
    if (u.username || u.password) throw new HttpError(400, "The address must not contain a user name or password. Put credentials in the project's settings instead.");
    return u;
}

/** SSRF guard: only http(s); optionally refuse loopback/private targets (BLOCK_PRIVATE_TARGETS=true). */
export async function assertAllowedTarget(raw: string): Promise<void> {
    const u = new URL(raw);
    if (!/^https?:$/.test(u.protocol)) throw new HttpError(400, "Only http(s) URLs can be tested");
    if (process.env.BLOCK_PRIVATE_TARGETS !== "true") return;
    const host = u.hostname.replace(/^\[|\]$/g, "");
    let addrs = [host];
    if (!net.isIP(host)) addrs = (await dns.lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
    if (isPrivateHost(host) || addrs.some(isPrivateHost)) throw new HttpError(400, "Target resolves to a private/loopback address (BLOCK_PRIVATE_TARGETS is enabled)");
}
