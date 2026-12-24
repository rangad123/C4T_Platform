// Phase 4 T09: the scan configuration (l10n.config.json). Validated in full (schema, then meaning) before any browser starts.
import { readFileSync } from 'node:fs';
import { parseScope } from '@l10n/browser';
import type { Severity } from '@l10n/core';

export const CONFIG_SCHEMA = JSON.parse(readFileSync(new URL('./config.schema.json', import.meta.url), 'utf8')) as Schema;

type LocaleStrategy = { kind: 'path' } | { kind: 'query'; param: string } | { kind: 'cookie'; name: string } | { kind: 'selector' } | { kind: 'context' };
export interface ExploreConfig {
  maxActions: number; maxStates: number; deadlineMinutes: number; seed: number; checks?: string[];
  localeVariants: string[]; allowlist?: string[];
  /** T34: wait after each step; `scan` defaults to 'idle' (explore()'s own default stays 'grace'). */
  settle: 'idle' | 'grace';
}
/** A validated config with every default filled in. */
export interface ScanConfig {
  url: string; scope: string[]; allowPrivate: string[]; application: string; locales: string[]; baselineLocale: string;
  /** E9: files may load from any public host (pages stay on scope); unset = 'scope'. */
  resourceHosts?: 'any-public';
  localeFallbacks?: Record<string, string[]>; localeStrategy: LocaleStrategy; pages: string[]; viewports: { width: number; height: number }[]; checks?: string[];
  /** Phase 4 Milestone E checks across locales, pages or files (default all). */
  scanChecks: string[];
  resources?: { base: string; files: string[]; reference: boolean; glossary?: string; untranslatedAllowlist?: string[]; bidiIsolation?: boolean };
  /** T25: used only by `--pseudo` (resource globs, output path template, optional build command). */
  pseudo?: { files: string[]; out: string; build?: string };
  explore: ExploreConfig | false; dataChangingAllowed: boolean; maskSelectors: string[]; canonicalOrigin?: string;
  /** T08: sorted, deduplicated; unset = none dropped. */
  volatileQueryParams?: string[];
  /** T30: a Playwright storageState file (relative to the config file) loaded into every browser context. Only the path is kept here. */
  auth?: { storageState: string };
  /** T33: opt-in AI linguistic review of the resource pairs; unset = off. */
  aiReview?: true;
  /** T38: false loads fixed pages (static pass and replays) without the idle wait; unset = wait. */
  staticSettle?: false;
  /** T41: engines for the fixed pages, deduplicated; unset = Chromium only. T45: webkit allowed, its DNS an accepted risk. */
  browsers?: ('chromium' | 'firefox' | 'webkit')[];
  failOn: Severity; minConfidence: number;
}

/** The existing exploration budget (Phase 2): 300 actions, 120 states, 8 minutes, seed 1. */
export const EXPLORE_DEFAULTS = { maxActions: 300, maxStates: 120, deadlineMinutes: 8, seed: 1 } as const;
export const SCAN_CHECKS = ['cross-locale-format', 'plural-render', 'resource-consistency', 'static-replay'] as const;

export class ConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) { super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`); this.problems = problems; }
}

interface Schema {
  type?: string | string[]; enum?: unknown[]; properties?: Record<string, Schema>; required?: string[]; additionalProperties?: boolean | Schema;
  items?: Schema; minItems?: number; minLength?: number; minimum?: number; maximum?: number; pattern?: string; $ref?: string; $defs?: Record<string, Schema>;
}

/** The JSON Schema subset config.schema.json uses. Returns one message per problem, with its JSON path. */
export function validateSchema(value: unknown, schema: Schema = CONFIG_SCHEMA, path = '$', root: Schema = CONFIG_SCHEMA): string[] {
  if (schema.$ref) return validateSchema(value, root.$defs![schema.$ref.split('/').pop()!], path, root);
  const kind = Array.isArray(value) ? 'array' : value === null ? 'null' : Number.isInteger(value) ? 'integer' : typeof value;
  const types = schema.type === undefined ? undefined : [schema.type].flat();
  if (types && !types.includes(kind) && !(kind === 'integer' && types.includes('number'))) return [`${path}: expected ${types.join(' or ')}, got ${kind}`];
  if (schema.enum && !schema.enum.includes(value)) return [`${path}: must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}`];
  const out: string[] = [];
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) out.push(`${path}: must not be empty`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) out.push(`${path}: ${JSON.stringify(value)} does not match ${schema.pattern}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) out.push(`${path}: must be >= ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) out.push(`${path}: must be <= ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) out.push(`${path}: needs at least ${schema.minItems} item(s)`);
    if (schema.items) value.forEach((v, i) => out.push(...validateSchema(v, schema.items!, `${path}[${i}]`, root)));
  }
  if (kind === 'object') {
    const o = value as Record<string, unknown>;
    for (const k of schema.required ?? []) if (!(k in o)) out.push(`${path}.${k}: required`);
    for (const [k, v] of Object.entries(o)) {
      const sub = schema.properties?.[k] ?? (typeof schema.additionalProperties === 'object' ? schema.additionalProperties : undefined);
      if (sub) out.push(...validateSchema(v, sub, `${path}.${k}`, root));
      else if (schema.additionalProperties === false) out.push(`${path}.${k}: unknown key`);
    }
  }
  return out;
}

/** Schema, then meaning: scope syntax, start URL in scope and http(s), locales, strategy parameters. Throws ConfigError. */
export function resolveConfig(raw: unknown, overrides: { url?: string } = {}): ScanConfig {
  const problems = validateSchema(raw);
  if (problems.length) throw new ConfigError(problems);
  const c = raw as Record<string, any>;
  const url = overrides.url ?? c.url;
  let scope: ReturnType<typeof parseScope> | undefined;
  try { scope = parseScope(c.scope); } catch (e) { problems.push(`$.scope: ${(e as Error).message}`); }
  let start: URL | undefined;
  if (typeof url !== 'string') problems.push('url: give the start URL in the config ("url") or with --url');
  else {
    try { start = new URL(url); } catch { problems.push(`url: ${JSON.stringify(url)} is not a URL`); }
    if (start && !['http:', 'https:'].includes(start.protocol)) problems.push(`url: only http and https can be scanned, got ${start.protocol}`);
    else if (start && scope && !scope.allows(start.host)) problems.push(`url: host ${start.hostname} is outside the scope ${JSON.stringify(c.scope)}`);
    if (start && (start.username || start.password)) problems.push('url: credentials in the URL are not allowed');
  }
  const locales: string[] = c.locales;
  for (const l of locales) { try { Intl.getCanonicalLocales(l); } catch { problems.push(`$.locales: ${JSON.stringify(l)} is not a BCP 47 tag`); } }
  if (new Set(locales).size !== locales.length) problems.push('$.locales: duplicates');
  const baselineLocale: string = c.baselineLocale ?? locales[0];
  if (!locales.includes(baselineLocale)) problems.push(`$.baselineLocale: ${JSON.stringify(baselineLocale)} is not in locales`);
  const strategy: LocaleStrategy = c.localeStrategy ?? { kind: 'path' };
  if (strategy.kind === 'query' && !('param' in strategy && strategy.param)) problems.push('$.localeStrategy.param: required for kind "query"');
  if (strategy.kind === 'cookie' && !('name' in strategy && strategy.name)) problems.push('$.localeStrategy.name: required for kind "cookie"');
  if (c.canonicalOrigin !== undefined) {
    try { const o = new URL(c.canonicalOrigin); if (!['http:', 'https:'].includes(o.protocol) || o.pathname !== '/' || o.search || o.hash || o.username || o.password || /[?#]$/.test(c.canonicalOrigin)) throw new Error(); }
    catch { problems.push(`$.canonicalOrigin: ${JSON.stringify(c.canonicalOrigin)} must be an origin such as https://shop.example`); }
  }
  if (c.aiReview && !c.resources) problems.push('$.aiReview: needs "resources" (it reviews the resource string pairs)');
  // T45: exploration never runs in WebKit, so a WebKit-only list would explore nothing.
  if (c.explore !== false && Array.isArray(c.browsers) && c.browsers.length && c.browsers.every((b: unknown) => b === 'webkit')) problems.push('$.browsers: exploration runs in chromium or firefox only; add one of them, or set "explore": false');
  if (problems.length) throw new ConfigError(problems);
  const explore = c.explore === false ? false as const : {
    ...EXPLORE_DEFAULTS, settle: 'idle', localeVariants: [], ...(c.explore === true || c.explore === undefined ? {} : c.explore),
  } as ExploreConfig;
  return {
    url: start!.href, scope: c.scope, allowPrivate: c.allowPrivate ?? [], application: c.application ?? start!.hostname, locales, baselineLocale,
    ...(c.resourceHosts === 'any-public' && { resourceHosts: 'any-public' as const }),
    ...(c.localeFallbacks && { localeFallbacks: c.localeFallbacks }), localeStrategy: strategy, pages: c.pages ?? ['/'], viewports: c.viewports ?? [{ width: 1280, height: 900 }],
    ...(c.checks && { checks: c.checks }), scanChecks: c.scanChecks ?? [...SCAN_CHECKS],
    ...(c.resources && { resources: { reference: false, ...c.resources } }),
    ...(c.pseudo && { pseudo: c.pseudo }),
    explore, dataChangingAllowed: c.dataChangingAllowed ?? false, maskSelectors: c.maskSelectors ?? [],
    ...(c.canonicalOrigin && { canonicalOrigin: new URL(c.canonicalOrigin).origin }),
    ...(c.volatileQueryParams?.length && { volatileQueryParams: [...new Set<string>(c.volatileQueryParams)].sort() }),
    ...(c.auth && { auth: { storageState: c.auth.storageState } }),
    ...(c.aiReview && { aiReview: true as const }),
    ...(c.staticSettle === false && { staticSettle: false as const }),
    ...(c.browsers && { browsers: [...new Set<'chromium' | 'firefox' | 'webkit'>(c.browsers)] }),
    failOn: c.failOn ?? 'major', minConfidence: c.minConfidence ?? 0.5,
  };
}

/** Reads and resolves a config file. Every failure (missing file, bad JSON, invalid content) is a ConfigError. */
/** The config file's JSON, unvalidated (runScan validates it). */
export function readConfigFile(path: string): unknown {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (e) { throw new ConfigError([`cannot read ${path}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`]); }
  try { return JSON.parse(text); } catch (e) { throw new ConfigError([`${path} is not valid JSON: ${(e as Error).message}`]); }
}
export function loadConfig(path: string, overrides: { url?: string } = {}): ScanConfig {
  return resolveConfig(readConfigFile(path), overrides);
}
