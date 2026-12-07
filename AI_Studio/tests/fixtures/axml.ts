/** A tiny writer of Android binary XML (AXML), only what mobile/quality/app-file.ts reads: tests build small app files with it. */
export type Value = string | boolean;
export interface El {
    name: string;
    /** [name, value, android resource id] */
    attrs?: Array<[string, Value, number?]>;
    children?: El[];
}

const A = { name: 0x01010003, permission: 0x01010006, debuggable: 0x0101000f, exported: 0x01010010, allowBackup: 0x01010280, usesCleartextTraffic: 0x010104ec };
export const android = (n: keyof typeof A, v: Value): [string, Value, number] => [n, v, A[n]];

export function axml(root: El, o: { utf8?: boolean; hideNames?: boolean } = {}): Uint8Array {
    const withId: Array<[string, number]> = [];
    const rest: string[] = [];
    const walk = (e: El) => {
        rest.push(e.name);
        for (const [n, v, id] of e.attrs ?? []) {
            if (id === undefined) rest.push(n);
            else if (!withId.some(([x]) => x === n)) withId.push([n, id]);
            if (typeof v === "string") rest.push(v);
        }
        e.children?.forEach(walk);
    };
    walk(root);
    const others = [...new Set(rest)];
    // The resource map covers the first strings of the pool, as aapt writes it.
    const strings = [...withId.map(([n]) => (o.hideNames ? "" : n)), ...others];
    const idx = (s: string, attr = false) => (attr && withId.some(([n]) => n === s) ? withId.findIndex(([n]) => n === s) : withId.length + others.indexOf(s));

    const enc = strings.map((s) => {
        if (o.utf8) {
            const b = Buffer.from(s);
            return Buffer.concat([Buffer.from([s.length, b.length]), b, Buffer.from([0])]);
        }
        const b = Buffer.alloc(4 + s.length * 2);
        b.writeUInt16LE(s.length, 0);
        b.write(s, 2, "utf16le");
        return b;
    });
    let data = Buffer.concat(enc);
    data = Buffer.concat([data, Buffer.alloc((4 - (data.length % 4)) % 4)]);
    const poolHead = Buffer.alloc(28 + strings.length * 4);
    poolHead.writeUInt16LE(0x0001, 0);
    poolHead.writeUInt16LE(28, 2);
    poolHead.writeUInt32LE(poolHead.length + data.length, 4);
    poolHead.writeUInt32LE(strings.length, 8);
    poolHead.writeUInt32LE(o.utf8 ? 0x100 : 0, 16);
    poolHead.writeUInt32LE(poolHead.length, 20);
    let off = 0;
    enc.forEach((b, i) => {
        poolHead.writeUInt32LE(off, 28 + i * 4);
        off += b.length;
    });
    const resMap = Buffer.alloc(8 + withId.length * 4);
    resMap.writeUInt16LE(0x0180, 0);
    resMap.writeUInt16LE(8, 2);
    resMap.writeUInt32LE(resMap.length, 4);
    withId.forEach(([, id], i) => resMap.writeUInt32LE(id, 8 + i * 4));

    const chunks: Buffer[] = [];
    const element = (e: El) => {
        const attrs = e.attrs ?? [];
        const b = Buffer.alloc(36 + attrs.length * 20);
        b.writeUInt16LE(0x0102, 0);
        b.writeUInt16LE(16, 2);
        b.writeUInt32LE(b.length, 4);
        b.writeUInt32LE(0xffffffff, 12);
        b.writeUInt32LE(0xffffffff, 16);
        b.writeUInt32LE(idx(e.name), 20);
        b.writeUInt16LE(20, 24);
        b.writeUInt16LE(20, 26);
        b.writeUInt16LE(attrs.length, 28);
        attrs.forEach(([n, v, id], i) => {
            const a = 36 + i * 20;
            b.writeUInt32LE(0xffffffff, a);
            b.writeUInt32LE(idx(n, id !== undefined), a + 4);
            b.writeUInt32LE(typeof v === "string" ? idx(v) : 0xffffffff, a + 8);
            b.writeUInt16LE(8, a + 12);
            b.writeUInt8(typeof v === "string" ? 0x03 : 0x12, a + 15);
            b.writeUInt32LE(typeof v === "string" ? idx(v) : v ? 0xffffffff : 0, a + 16);
        });
        chunks.push(b);
        e.children?.forEach(element);
        const end = Buffer.alloc(24);
        end.writeUInt16LE(0x0103, 0);
        end.writeUInt16LE(16, 2);
        end.writeUInt32LE(24, 4);
        end.writeUInt32LE(0xffffffff, 16);
        end.writeUInt32LE(idx(e.name), 20);
        chunks.push(end);
    };
    element(root);
    const body = Buffer.concat([poolHead, data, resMap, ...chunks]);
    const head = Buffer.alloc(8);
    head.writeUInt16LE(0x0003, 0);
    head.writeUInt16LE(8, 2);
    head.writeUInt32LE(8 + body.length, 4);
    return new Uint8Array(Buffer.concat([head, body]));
}
