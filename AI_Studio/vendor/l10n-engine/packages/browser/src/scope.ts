// Mandatory hostname scope for a scan. Exact match by default; "*.example.com" allows strict subdomains
// of example.com only (not example.com itself). Entries and request hosts are canonicalised the same way.
import net from 'node:net';
import ipaddr from 'ipaddr.js';

/** Characters that make a string URL-ish (userinfo, path, query, fragment, percent-encoding, whitespace, controls). */
const URLISH = /[\s\0-\x1f\x7f/\\@?#%]/;

// shortcut: a short built-in list of common public suffixes, not the full Public Suffix List (no PSL dependency or data);
// "*.<suffix>" for any suffix missing here is still accepted. Upgrade to the real PSL if a data source is approved.
const PUBLIC_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk', 'net.uk', 'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.nz', 'org.nz', 'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'co.kr', 'or.kr', 'com.br', 'net.br', 'org.br', 'com.cn', 'net.cn', 'org.cn',
  'com.tw', 'com.hk', 'com.sg', 'com.my', 'co.in', 'net.in', 'org.in', 'co.za', 'com.mx', 'com.ar', 'com.tr', 'co.il', 'com.ua', 'co.id', 'com.pl',
  'github.io', 'gitlab.io', 'herokuapp.com', 'vercel.app', 'netlify.app', 'pages.dev', 'workers.dev', 'web.app', 'firebaseapp.com',
  'appspot.com', 'blogspot.com', 'azurewebsites.net', 'cloudfront.net', 's3.amazonaws.com',
]);

export interface Scope {
  /** True if `host` (bare, "host:port" or "[v6]:port"; anything URL-ish is false) is in scope. Ports are not checked here. */
  allows(host: string): boolean;
}

/** Lowercase, IDNA -> ASCII, one trailing dot stripped; IP literals (incl. 2130706433, 0x7f.1, ::ffff:a.b.c.d) in canonical form. */
function canonical(host: string): string | undefined {
  if (net.isIPv6(host)) host = `[${host}]`;
  let name: string;
  try {
    name = new URL(`http://${host}/`).hostname; // WHATWG host parser: also turns every IPv4 spelling into a dotted quad
  } catch {
    return undefined;
  }
  // Keys are prefixed so a hostname entry never matches an IP and vice versa.
  if (name.startsWith('[')) return 'ip:' + ipaddr.process(name.slice(1, -1)).toString();
  if (name.endsWith('..')) return undefined;
  name = name.replace(/\.$/, '');
  if (net.isIPv4(name)) return 'ip:' + name;
  if (name.split('.').some((l) => !l)) return undefined;
  return 'dns:' + name;
}

/** Throws unless `entries` is a non-empty list of bare hostnames, IP literals or "*.<at least two labels>". */
export function parseScope(entries: readonly string[]): Scope {
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('scope must be a non-empty list of hostnames');
  const exact = new Set<string>();
  const suffixes: string[] = [];
  for (const raw of entries) {
    const fail = (why: string) => new Error(`Invalid scope entry ${JSON.stringify(raw)}: ${why}`);
    if (typeof raw !== 'string' || !raw) throw fail('empty');
    if (URLISH.test(raw) || (raw.includes(':') && !net.isIPv6(raw.replace(/^\[(.*)\]$/, '$1')))) {
      throw fail('must be a bare hostname or IP (no scheme, port, path, userinfo or query)');
    }
    const wild = raw.startsWith('*.');
    const key = canonical(wild ? raw.slice(2) : raw);
    if (!key || key.includes('*')) throw fail('invalid hostname (only a leading "*." wildcard is allowed)');
    if (!wild) exact.add(key);
    else if (!key.startsWith('dns:') || key.split('.').length < 2) throw fail('a wildcard needs a hostname with at least two labels after "*." (no single-label host)');
    else if (PUBLIC_SUFFIXES.has(key.slice(4))) throw fail(`"${key.slice(4)}" is a public suffix (built-in list): name the site's own domain`);
    else suffixes.push('.' + key.slice(4));
  }
  return {
    allows(host) {
      const key = typeof host === 'string' && !URLISH.test(host) ? canonical(host) : undefined;
      return !!key && (exact.has(key) || (key.startsWith('dns:') && suffixes.some((s) => key.endsWith(s))));
    },
  };
}
