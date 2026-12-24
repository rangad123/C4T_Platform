import dns from "node:dns/promises";
import net from "node:net";
import { HttpError } from "./http-error.js";

/** Shared outbound-URL guard: used for tested applications, spec URLs, webhooks and issue-tracker URLs. */
export function isPrivateHost(raw: string): boolean {
    // A name is any case and may end in a dot (`localhost.`), an address may come in brackets or written out in full (`0:0:0:0:0:0:0:1`).
    // A zone id (`fe80::1%eth0`) is dropped: the URL parser refuses it, and it only comes with link-local addresses.
    let host = raw.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "").replace(/%.*$/, "");
    if (net.isIPv6(host)) host = new URL(`http://[${host}]/`).hostname.slice(1, -1);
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
    if (net.isIPv6(host)) {
        const h = host;
        // IPv4-mapped addresses: the URL parser normalises ::ffff:127.0.0.1 to ::ffff:7f00:1.
        // The old IPv4-compatible form (::7f00:1) and NAT64 (64:ff9b::7f00:1) are checked the same way.
        const hex = /^(?:::ffff:|::|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
        if (hex) {
            const [x, y] = [parseInt(hex[1]!, 16), parseInt(hex[2]!, 16)];
            return isPrivateHost(`${x >> 8}.${x & 255}.${y >> 8}.${y & 255}`);
        }
        // 6to4 (2002:AABB:CCDD::) carries an IPv4 address in its next 32 bits.
        const sixToFour = /^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4})(?::|$)/.exec(h);
        if (sixToFour) {
            const [x, y] = [parseInt(sixToFour[1]!, 16), parseInt(sixToFour[2]!, 16)];
            return isPrivateHost(`${x >> 8}.${x & 255}.${y >> 8}.${y & 255}`);
        }
        const dotted = /^(?:::ffff:|::|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(h);
        if (dotted) return isPrivateHost(dotted[1]!);
        // fc00::/7 unique local, fe80::/10 link-local and the old fec0::/10 site-local (fe8x-fefx), ff00::/8 multicast.
        return h === "::1" || h === "::" || h.startsWith("fc") || h.startsWith("fd") || /^fe[89a-f]/.test(h) || h.startsWith("ff");
    }
    return false;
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
