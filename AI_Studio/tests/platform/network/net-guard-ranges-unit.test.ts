/** platform/http/net-guard.ts isPrivateHost: the ranges that are never a public application; webAddress: an address someone typed. */
import { describe, expect, it } from "vitest";
import { isPrivateHost, webAddress } from "../../../src/platform/http/net-guard.js";

describe("isPrivateHost", () => {
    it("counts benchmarking, multicast, reserved and broadcast IPv4 as not public", () => {
        for (const h of ["198.18.0.1", "198.19.255.254", "224.0.0.1", "239.255.255.250", "240.0.0.1", "255.255.255.255"]) expect(isPrivateHost(h), h).toBe(true);
        for (const h of ["198.17.0.1", "198.20.0.1", "223.255.255.1", "8.8.8.8"]) expect(isPrivateHost(h), h).toBe(false);
    });

    it("counts 192.0.0.0/24 (the 192.0.0.192 metadata address) and the documentation ranges as not public", () => {
        for (const h of ["192.0.0.192", "192.0.0.1", "192.0.2.5", "198.51.100.7", "203.0.113.9"]) expect(isPrivateHost(h), h).toBe(true);
        for (const h of ["192.0.1.1", "192.0.3.1", "192.1.0.1", "198.51.101.1", "203.0.114.1"]) expect(isPrivateHost(h), h).toBe(false);
    });

    it("reads the IPv4 inside a 6to4 address", () => {
        for (const h of ["2002:7f00:1::", "2002:a9fe:a9fe::1", "2002:0a00:0001:1::5"]) expect(isPrivateHost(h), h).toBe(true);
        expect(isPrivateHost("2002:808:808::")).toBe(false);
    });

    it("reads the IPv4 inside a 6to4 address whose zero groups are left out", () => {
        // 127.0.0.0, 10.0.0.0, 0.0.0.0, 169.254.0.0, 192.0.0.192, 10.0.0.1 written with `::` in place of zero groups
        for (const h of ["2002:7f00::", "2002:a00::", "2002::", "2002::1", "2002:a9fe::", "2002:c000:c0::", "2002:a00:1::", "[2002:7f00::1]"]) expect(isPrivateHost(h), h).toBe(true);
        for (const h of ["2002:808::", "2002:808:808::1"]) expect(isPrivateHost(h), h).toBe(false);
    });

    it("reads the IPv4 inside IPv4-compatible and NAT64 IPv6 addresses", () => {
        for (const h of ["::7f00:1", "::127.0.0.1", "::a9fe:a9fe", "64:ff9b::7f00:1", "64:ff9b::10.0.0.1"]) expect(isPrivateHost(h), h).toBe(true);
        for (const h of ["::808:808", "64:ff9b::808:808", "2606:4700::1111"]) expect(isPrivateHost(h), h).toBe(false);
        expect(isPrivateHost("::1")).toBe(true);
        expect(isPrivateHost("::")).toBe(true);
    });

    it("sees through the case, a trailing dot, brackets and the long form of an address", () => {
        for (const h of ["LOCALHOST", "localhost.", "app.localhost.", "metadata.google.internal.", "[::1]", "0:0:0:0:0:0:0:1", "0:0:0:0:0:ffff:7f00:1", "FE80::1", "127.0.0.1.", "localhost..", "fe80::1%eth0", "[fe80::1%25eth0]"]) expect(isPrivateHost(h), h).toBe(true);
        for (const h of ["example.com.", "[2606:4700::1111]", "2606:4700:0:0:0:0:0:1111", "Example.COM"]) expect(isPrivateHost(h), h).toBe(false);
    });
});

describe("webAddress", () => {
    it("reads a full address, or a path against the site's address", () => {
        expect(webAddress("https://shop.example/a?b=1").href).toBe("https://shop.example/a?b=1");
        expect(webAddress("/cart", "http://127.0.0.1:3000/home").href).toBe("http://127.0.0.1:3000/cart");
    });

    it("refuses a malformed address, another scheme and a user name or password with a 400 in plain words", () => {
        const refusal = (raw: string, base?: string) => {
            try {
                webAddress(raw, base);
            } catch (e) {
                return [(e as { status?: number }).status, (e as Error).message];
            }
            return undefined;
        };
        expect(refusal("http://[::1")).toEqual([400, "That is not a valid address."]);
        expect(refusal("/cart")).toEqual([400, "That is not a valid address."]);
        for (const raw of ["javascript:alert(1)", "ftp://shop.example/", "file:///etc/passwd"]) expect(refusal(raw, "https://shop.example/"), raw).toEqual([400, "Enter a full address starting with http:// or https://"]);
        for (const raw of ["https://me:pw@shop.example/", "https://me@shop.example/"]) expect(refusal(raw), raw).toEqual([400, "The address must not contain a user name or password. Put credentials in the project's settings instead."]);
    });
});
