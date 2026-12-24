// Local forward proxy that every browser connection must go through.
// Policy: resolve once -> every address must be public unicast (or an exact allowPrivate ip:port)
// -> connect to the vetted IP literal, so a second DNS answer (rebinding) is never used.
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns';
import ipaddr from 'ipaddr.js';
import { parseScope } from './scope.ts';

export type LookupFn = (hostname: string) => Promise<{ address: string; family: number }[]>;

export interface EgressProxyOptions {
  /** Exact "ip:port" pairs (IPv6 as "[::1]:port") reachable although non-public. Only for local benchmark apps. */
  allowPrivate?: string[];
  /** Ports allowed for public addresses. Default [80, 443]. */
  allowedPorts?: number[];
  /** Required hostname scope (see parseScope): exact hosts/IPs, or "*.example.com" for strict subdomains. Checked before DNS. */
  scope: string[];
  /** Hosts requests may go to. 'scope' (default): only `scope`. 'any-public' (E9, AI Studio decision L1): any host whose every
   *  address is public unicast on an allowed port; allowPrivate still holds only for names in `scope`. Out-of-scope names then reach the resolver.
   *  The proxy cannot tell a page from a file, so launchSecureBrowser keeps document navigations on `scope`. */
  resourceHosts?: 'scope' | 'any-public';
  /** DNS resolver; default dns.promises.lookup(host, { all: true }). Injectable for tests. */
  lookup?: LookupFn;
  /** Max simultaneous client connections to the proxy. Default 64. */
  maxConnections?: number;
  /** Idle socket timeout (client and upstream). Default 30000 ms. */
  idleTimeoutMs?: number;
  /** Decision log size; oldest entries are dropped (counted in stats.droppedLogEntries). Default 10000. */
  maxLogEntries?: number;
  /** Requests (plain HTTP requests + CONNECT tunnels) vetted per proxy, i.e. per scan. Default 10000. */
  maxRequests?: number;
  /** Bytes (both directions) per plain HTTP request or per CONNECT tunnel. Default 100 MiB. */
  maxConnectionBytes?: number;
  /** Bytes (both directions) over the proxy's lifetime, i.e. per scan. Default 1 GiB. */
  maxTotalBytes?: number;
  /** Token bucket (burst = one second's worth) on requests + CONNECT tunnels. Default 100/s; over it a request is denied and logged. */
  maxRequestsPerSecond?: number;
  /** Set when data changes are disallowed (callers pass the explorer's isDestructiveUrl). A plain-HTTP 3xx whose resolved
   *  Location it returns true for is replaced by a 403 and logged. HTTPS redirects are inside the tunnel and not seen. */
  blockRedirect?: (absoluteUrl: string) => boolean;
  /** Diagnostics only (off by default): called once per client connection when it closes. Never sees paths or queries. */
  onConnection?: (c: ConnectionRecord) => void;
}

/** One client connection to the proxy (Phase 4 T04 diagnostics). Times are ms since the proxy started. */
export interface ConnectionRecord {
  remotePort: number;
  acceptedMs: number;
  /** When the first request's head (request line + headers, or CONNECT) was parsed: an upper bound on the first byte. */
  firstRequestMs?: number;
  /** Vetting results in order: "METHOD host:port allowed|denied reason". */
  vetted: string[];
  closedMs: number;
  /** 'client-end', 'timeout' (idle or HTTP keep-alive), 'proxy-close', 'error <code>', or 'closed' (destroyed by the proxy after a response). */
  closeReason: string;
}

export interface ProxyStats {
  requests: number;
  bytes: number;
  droppedLogEntries: number;
}

export interface ProxyDecision {
  time: string;
  allowed: boolean;
  method: string;
  host: string;
  port: number;
  /** Vetted IP connected to (allowed), or the offending address (denied), when known. */
  ip?: string;
  reason: string;
}

export interface EgressProxy {
  port: number;
  url: string;
  /** Newest maxLogEntries decisions. */
  log: ProxyDecision[];
  /** Live counters (mutated in place). */
  stats: ProxyStats;
  close(): Promise<void>;
}

const GLOBAL_UNICAST_V6 = ipaddr.parseCIDR('2000::/3');

/** True only for globally routable unicast addresses. IPv4-mapped IPv6 is unwrapped first. */
export function isPublicUnicast(address: string): boolean {
  if (!ipaddr.isValid(address)) return false;
  const ip = ipaddr.process(address);
  if (ip.range() !== 'unicast') return false;
  // ipaddr.js calls e.g. ::7f00:1 (IPv4-compatible) "unicast"; only 2000::/3 is global unicast.
  return ip.kind() === 'ipv4' || ip.match(GLOBAL_UNICAST_V6);
}

function ipPortKey(ip: string, port: number): string {
  const p = ipaddr.process(ip);
  return p.kind() === 'ipv6' ? `[${p.toString()}]:${port}` : `${p.toString()}:${port}`;
}

function parseAllowPrivate(entry: string): string {
  const i = entry.lastIndexOf(':');
  const host = entry.slice(0, i).replace(/^\[|\]$/g, '');
  const port = Number(entry.slice(i + 1));
  if (i < 0 || !ipaddr.isValid(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`allowPrivate entry must be "ip:port", got ${JSON.stringify(entry)}`);
  }
  return ipPortKey(host, port);
}

/** Strict CONNECT authority: host (same forbidden characters as Scope.allows, no ':') or [v6], then a decimal port. */
const CONNECT_TARGET = /^(\[[0-9a-f:.]+\]|[^\s\0-\x1f\x7f/\\@?#%:[\]]+):\d{1,5}$/i;

const HOP_BY_HOP = ['connection', 'proxy-connection', 'keep-alive', 'proxy-authorization', 'proxy-authenticate', 'upgrade', 'te', 'trailer'];

export async function startEgressProxy(opts: EgressProxyOptions): Promise<EgressProxy> {
  // Every option is read once into a private copy: later getters or mutation of the caller's arrays change nothing.
  const scope = parseScope(opts?.scope); // fail closed: no valid scope, no proxy
  const resourceHosts = opts.resourceHosts ?? 'scope';
  if (resourceHosts !== 'scope' && resourceHosts !== 'any-public') throw new Error(`resourceHosts must be "scope" or "any-public", got ${JSON.stringify(resourceHosts)}`);
  const anyPublic = resourceHosts === 'any-public';
  const allowPrivate = new Set((opts.allowPrivate ?? []).map(parseAllowPrivate));
  const allowedPorts = new Set(opts.allowedPorts ?? [80, 443]);
  const lookup: LookupFn = opts.lookup ?? ((h) => dns.promises.lookup(h, { all: true }));
  const idle = opts.idleTimeoutMs ?? 30_000;
  const maxLog = opts.maxLogEntries ?? 10_000;
  const maxRequests = opts.maxRequests ?? 10_000;
  const maxConnBytes = opts.maxConnectionBytes ?? 100 * 2 ** 20;
  const maxTotalBytes = opts.maxTotalBytes ?? 2 ** 30;
  const rate = opts.maxRequestsPerSecond ?? 100;
  if (!(rate > 0)) throw new Error('maxRequestsPerSecond must be > 0');
  const blockRedirect = opts.blockRedirect;
  let tokens = rate;
  let refilled = performance.now();
  const log: ProxyDecision[] = [];
  const stats: ProxyStats = { requests: 0, bytes: 0, droppedLogEntries: 0 };
  const push = (d: Omit<ProxyDecision, 'time'>) => {
    if (log.length >= maxLog) { log.shift(); stats.droppedLogEntries++; }
    log.push({ time: new Date().toISOString(), ...d });
  };

  /** Counts bytes of one request/tunnel; calls abort() once (and logs why) when a byte cap is passed. */
  function meter(d: Omit<ProxyDecision, 'time' | 'allowed' | 'reason'>, abort: () => void) {
    let used = 0;
    let hit = false;
    const fail = (reason: string) => {
      if (hit) return;
      hit = true;
      push({ ...d, allowed: false, reason });
      abort();
    };
    const count = (chunk: Buffer) => {
      used += chunk.length;
      stats.bytes += chunk.length;
      if (used > maxConnBytes) fail(`connection byte limit (${maxConnBytes}) exceeded`);
      else if (stats.bytes > maxTotalBytes) fail(`scan byte limit (${maxTotalBytes}) exceeded`);
    };
    return { count, fail };
  }

  const t0 = performance.now();
  const conns = new WeakMap<net.Socket, ConnectionRecord>(); // only filled when onConnection is set
  const since = () => Math.round(performance.now() - t0);

  /** Returns the vetted IP to connect to, or undefined (denied). Resolves DNS exactly once. */
  async function vet(method: string, rawHost: string, port: number, socket?: net.Socket): Promise<string | undefined> {
    const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase();
    const record = (allowed: boolean, reason: string, ip?: string) => {
      push({ allowed, method, host, port, ip, reason });
      (socket && conns.get(socket))?.vetted.push(`${method} ${host}:${port} ${allowed ? 'allowed' : 'denied'} ${reason}`);
      return allowed ? ip : undefined;
    };
    // Budgets and scope are checked before any DNS lookup, so out-of-scope names never reach the resolver (unless 'any-public').
    if (++stats.requests > maxRequests) return record(false, `request limit (${maxRequests}) exceeded`);
    if (stats.bytes > maxTotalBytes) return record(false, `scan byte limit (${maxTotalBytes}) exceeded`);
    const now = performance.now();
    tokens = Math.min(rate, tokens + ((now - refilled) * rate) / 1000);
    refilled = now;
    if (tokens < 1) return record(false, `rate limit (${rate}/s) exceeded`);
    tokens--;
    if (!anyPublic && !scope.allows(rawHost)) return record(false, 'out-of-scope');
    let addresses: string[];
    try {
      addresses = ipaddr.isValid(host) ? [host] : (await lookup(host)).map((a) => a.address);
    } catch (e) {
      return record(false, `dns error: ${(e as Error).message}`);
    }
    if (addresses.length === 0) return record(false, 'no addresses');
    let viaAllowlist = false;
    for (const addr of addresses) {
      if (!ipaddr.isValid(addr)) return record(false, 'invalid address', addr);
      // allowPrivate holds only for in-scope names: with 'any-public', another name resolving to the same private ip:port
      // (an internal site behind the runner's gateway) must not pass. In 'scope' mode the check above already guarantees it.
      if (allowPrivate.has(ipPortKey(addr, port)) && scope.allows(rawHost)) { viaAllowlist = true; continue; }
      if (!isPublicUnicast(addr)) return record(false, `non-public address (${ipaddr.process(addr).range()})`, addr);
      if (!allowedPorts.has(port)) return record(false, `port ${port} not allowed`, addr);
    }
    return record(true, viaAllowlist ? 'allowPrivate' : 'public', ipaddr.process(addresses[0]).toString());
  }

  const firstRequest = (s: net.Socket) => { const c = conns.get(s); if (c && c.firstRequestMs === undefined) c.firstRequestMs = since(); };
  const server = http.createServer(async (req, res) => {
    firstRequest(req.socket);
    let url: URL;
    try {
      url = new URL(req.url ?? '');
    } catch {
      res.writeHead(400, { connection: 'close' }).end('Absolute http:// URL required');
      return;
    }
    // URL parsing canonicalises IPv4 forms (0177.0.0.1, 2130706433, 127.1 -> 127.0.0.1).
    const port = Number(url.port || 80);
    const ip = url.protocol === 'http:' ? await vet(req.method ?? 'GET', url.hostname, port, req.socket) : undefined;
    if (!ip) {
      res.writeHead(403, { connection: 'close', 'content-type': 'text/plain' }).end('Blocked by egress policy');
      return;
    }
    const headers = { ...req.headers };
    for (const h of HOP_BY_HOP) delete headers[h];
    headers.host = url.host; // the authority that was vetted, never a client-supplied Host
    const upstream = http.request({
      host: ip, port, method: req.method, path: url.pathname + url.search, headers, setHost: false, agent: false, timeout: idle,
    });
    const { count, fail } = meter({ method: req.method ?? 'GET', host: url.hostname, port, ip }, () => {
      upstream.destroy();
      if (res.headersSent) res.destroy();
      else res.writeHead(502, { connection: 'close', 'content-type': 'text/plain' }).end('Blocked by egress policy: size limit exceeded');
    });
    req.on('data', count);
    upstream.on('response', (r) => {
      if (Number(r.headers['content-length']) > maxConnBytes) return fail(`content-length over connection byte limit (${maxConnBytes})`);
      const status = r.statusCode ?? 502;
      if (blockRedirect && status >= 300 && status < 400 && r.headers.location) {
        let target = '';
        try { target = new URL(r.headers.location, url).href; } catch {}
        if (target && blockRedirect(target)) {
          // Logged without the path or query (they may hold tokens); the destructive token is in the path, so it is not echoed.
          push({ allowed: false, method: req.method ?? 'GET', host: url.hostname, port, ip, reason: 'destructive redirect blocked' });
          r.resume();
          res.writeHead(403, { connection: 'close', 'content-type': 'text/plain' }).end('Blocked by egress policy: destructive redirect');
          return;
        }
      }
      const out = { ...r.headers };
      for (const h of HOP_BY_HOP) delete out[h];
      res.writeHead(status, out);
      r.on('data', count);
      r.pipe(res);
    });
    upstream.on('timeout', () => upstream.destroy(new Error('upstream idle timeout')));
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { connection: 'close' });
      res.destroy();
    });
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });

  server.on('connect', async (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    firstRequest(client);
    client.on('error', () => {});
    client.setTimeout(idle, () => client.destroy());
    let url: URL | undefined;
    try {
      url = new URL('http://' + req.url);
    } catch {}
    const port = Number(url?.port || 80);
    // CONNECT target must be exactly host:port or [v6]:port: no userinfo, path, query, fragment or percent-encoding.
    if (!url || !CONNECT_TARGET.test(req.url ?? '') || port < 1) {
      push({ allowed: false, method: 'CONNECT', host: String(req.url), port: 0, reason: 'malformed CONNECT target' });
      client.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const host = url.hostname;
    const ip = await vet('CONNECT', host, port, client);
    if (!ip || client.destroyed) {
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const upstream = net.connect({ host: ip, port }); // IP literal: no second DNS lookup
    upstream.setTimeout(idle, () => upstream.destroy());
    upstream.on('error', () => {
      if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    });
    upstream.on('close', () => client.destroy());
    client.on('close', () => upstream.destroy());
    upstream.on('connect', () => {
      // The proxy cannot see inside TLS, so the caps apply to raw tunnel bytes.
      const { count } = meter({ method: 'CONNECT', host, port, ip }, () => { upstream.destroy(); client.destroy(); });
      upstream.on('data', count);
      client.on('data', count);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) { count(head); upstream.write(head); }
      upstream.pipe(client);
      client.pipe(upstream);
    });
  });

  // Plain upgrade requests (e.g. ws:// in absolute-form) are not supported: refuse explicitly.
  server.on('upgrade', (_req, socket: net.Socket) => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'));

  const sockets = new Set<net.Socket>();
  let closingProxy = false;
  server.on('connection', (s: net.Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    const report = opts.onConnection;
    if (!report) return;
    const c: ConnectionRecord = { remotePort: s.remotePort ?? 0, acceptedMs: since(), vetted: [], closedMs: 0, closeReason: 'closed' };
    conns.set(s, c);
    s.once('end', () => { c.closeReason = 'client-end'; });
    s.once('timeout', () => { c.closeReason = 'timeout'; });
    s.once('error', (e: NodeJS.ErrnoException) => { c.closeReason = `error ${e.code ?? e.message}`; });
    s.once('close', () => {
      c.closedMs = since();
      if (closingProxy && c.closeReason === 'closed') c.closeReason = 'proxy-close';
      report(c);
    });
  });
  server.maxConnections = opts.maxConnections ?? 64;
  server.timeout = idle;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    log,
    stats,
    close: () => new Promise<void>((resolve) => {
      closingProxy = true;
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    }),
  };
}
