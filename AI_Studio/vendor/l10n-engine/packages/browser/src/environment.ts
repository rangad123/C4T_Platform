// Measurement environment (Phase 4 T05): what a runtime number was measured on. Kept apart from findings and
// fingerprints. A field that cannot be measured is { unavailable: why }, never a guess.
import os from 'node:os';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';

export interface Unavailable { unavailable: string }
export type Maybe<T> = T | Unavailable;

export interface HeavyProcess { name: string; count: number; cpuPct: number; memMB: number }

export interface Environment {
  measuredAt: string;
  os: { platform: string; type: string; release: string; version: string; arch: string; cpus: number; cpuModel: string; totalMemMB: number };
  node: string;
  /** Node's ICU, CLDR, Unicode and time-zone data versions. */
  nodeIcu: Maybe<{ icu: string; cldr: string; unicode: string; tz: string }>;
  playwright: Maybe<string>;
  /** Chromium build, from the launched browser (pass it in). */
  chromium: Maybe<string>;
  /** Chromium exposes no ICU/CLDR version to pages or to the automation protocol. */
  browserIcu: Unavailable;
  /** Whole-machine CPU busy share over `sampleMs`, measured before the run (0–100). */
  cpuLoadPct: Maybe<number>;
  /** Top processes by current CPU (Windows: performance counters; POSIX: `ps`, lifetime average). Names only. */
  heavyProcesses: Maybe<HeavyProcess[]>;
}

/** acceptance criterion 9: a runtime is gated only when the machine was quiet before the run. */
export const GATE_MAX_CPU_PCT = 15;

export function runtimeGate(cpuLoadPct: Maybe<number>): { eligible: boolean; reason: string } {
  if (typeof cpuLoadPct !== 'number') return { eligible: false, reason: `CPU load unavailable (${cpuLoadPct.unavailable}): reported, not gated` };
  return cpuLoadPct < GATE_MAX_CPU_PCT
    ? { eligible: true, reason: `CPU load ${cpuLoadPct}% < ${GATE_MAX_CPU_PCT}%` }
    : { eligible: false, reason: `CPU load ${cpuLoadPct}% >= ${GATE_MAX_CPU_PCT}%: reported, not gated` };
}

const why = (e: unknown): Unavailable => ({ unavailable: String((e as Error)?.message ?? e).split('\n')[0].slice(0, 200) });

/** Busy share of all cores between two os.cpus() samples. */
export async function cpuLoad(sampleMs = 1000): Promise<Maybe<number>> {
  const total = () => os.cpus().reduce((a, c) => {
    const t = c.times;
    return { busy: a.busy + t.user + t.nice + t.sys + t.irq, all: a.all + t.user + t.nice + t.sys + t.irq + t.idle };
  }, { busy: 0, all: 0 });
  const a = total();
  if (!a.all) return { unavailable: 'os.cpus() reports no CPU times' };
  await new Promise((r) => setTimeout(r, sampleMs));
  const b = total();
  const all = b.all - a.all;
  return all > 0 ? Math.round(((b.busy - a.busy) / all) * 1000) / 10 : { unavailable: 'no CPU time elapsed during the sample' };
}

const run = (cmd: string, args: string[]) => new Promise<string>((resolve, reject) =>
  execFile(cmd, args, { timeout: 15_000, windowsHide: true, maxBuffer: 8 * 2 ** 20 }, (e, out) => (e ? reject(e) : resolve(out))));

/** Top `n` process names by CPU, grouped by name (no command lines, users or paths). */
export async function heavyProcesses(n = 10): Promise<Maybe<HeavyProcess[]>> {
  try {
    const rows: { name: string; cpu: number; mem: number }[] = [];
    if (process.platform === 'win32') {
      // Formatted counters are current rates; PercentProcessorTime is per core, so divide by the core count.
      const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | ForEach-Object { "$($_.Name)`t$($_.PercentProcessorTime)`t$($_.WorkingSetPrivate)" }']);
      const cores = os.cpus().length || 1;
      for (const line of out.split(/\r?\n/)) {
        const [raw, cpu, mem] = line.split('\t');
        if (!raw || raw === '_Total' || raw === 'Idle') continue;
        rows.push({ name: raw.replace(/#\d+$/, ''), cpu: Number(cpu) / cores, mem: Number(mem) / 2 ** 20 });
      }
    } else {
      const out = await run('ps', ['-A', '-o', 'comm=', '-o', 'pcpu=', '-o', 'rss=']);
      for (const line of out.split('\n')) {
        const m = /^(.*\S)\s+([\d.]+)\s+(\d+)\s*$/.exec(line.trim());
        if (m) rows.push({ name: m[1].split('/').pop()!, cpu: Number(m[2]), mem: Number(m[3]) / 1024 });
      }
    }
    if (!rows.length) return { unavailable: 'process list was empty' };
    const by = new Map<string, HeavyProcess>();
    for (const r of rows) {
      const p = by.get(r.name) ?? { name: r.name, count: 0, cpuPct: 0, memMB: 0 };
      p.count++; p.cpuPct += r.cpu; p.memMB += r.mem;
      by.set(r.name, p);
    }
    return [...by.values()].sort((a, b) => b.cpuPct - a.cpuPct || b.memMB - a.memMB).slice(0, n)
      .map((p) => ({ ...p, cpuPct: Math.round(p.cpuPct * 10) / 10, memMB: Math.round(p.memMB) }));
  } catch (e) {
    return why(e);
  }
}

function playwrightVersion(): Maybe<string> {
  try {
    return (createRequire(import.meta.url)('playwright/package.json') as { version: string }).version;
  } catch (e) {
    return why(e);
  }
}

/** Call before the measured work starts: the CPU sample is the load the run starts under. */
export async function measureEnvironment(opts: { chromium?: string; sampleMs?: number } = {}): Promise<Environment> {
  const v = process.versions;
  const [cpuLoadPct, heavy] = [await cpuLoad(opts.sampleMs), await heavyProcesses()]; // sequential: the process query is itself load
  return {
    measuredAt: new Date().toISOString(),
    os: { platform: process.platform, type: os.type(), release: os.release(), version: os.version(), arch: os.arch(),
      cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model ?? 'unknown', totalMemMB: Math.round(os.totalmem() / 2 ** 20) },
    node: process.version,
    nodeIcu: v.icu && v.cldr ? { icu: v.icu, cldr: v.cldr, unicode: v.unicode ?? '', tz: v.tz ?? '' } : { unavailable: 'Node built without full ICU' },
    playwright: playwrightVersion(),
    chromium: opts.chromium ?? { unavailable: 'no browser was launched for this measurement' },
    browserIcu: { unavailable: 'Chromium does not expose its ICU/CLDR version' },
    cpuLoadPct,
    heavyProcesses: heavy,
  };
}
