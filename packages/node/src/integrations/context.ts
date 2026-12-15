// Runtime, OS, device and app contexts; source lines around in-app frames; console breadcrumbs.

import { addBreadcrumb, getCarrier, normalize, safe, type Event, type Integration, type SeverityLevel, type StackFrame } from "@loglize/core";
import { readFileSync } from "node:fs";
import * as os from "node:os";
import { format } from "node:util";

const started = new Date().toISOString();

export function nodeContextIntegration(): Integration {
  let base: Record<string, Record<string, unknown>> | undefined;
  const build = () => {
    const cpus = os.cpus();
    return {
      runtime: { name: "node", version: process.version },
      os: { name: osName(), version: os.release(), kernel_version: os.version?.() },
      device: {
        arch: process.arch,
        memory_size: os.totalmem(),
        processor_count: cpus.length,
        cpu_description: cpus[0]?.model,
        boot_time: new Date(Date.now() - os.uptime() * 1000).toISOString(),
      },
      app: { app_start_time: started },
      culture: safe(() => {
        const o = Intl.DateTimeFormat().resolvedOptions();
        return { locale: o.locale, timezone: o.timeZone };
      }) ?? {},
    };
  };
  return {
    name: "NodeContext",
    processEvent(event: Event) {
      base ??= build();
      const mem = process.memoryUsage();
      event.contexts = {
        ...base,
        device: { ...base.device, free_memory: os.freemem() },
        app: { ...base.app, app_memory: mem.rss },
        ...event.contexts,
      };
      return event;
    },
  };
}

function osName(): string {
  switch (process.platform) {
    case "darwin":
      return "macOS";
    case "win32":
      return "Windows";
    case "linux":
      return "Linux";
    default:
      return process.platform;
  }
}

const LINES = 5;
const MAX_FILES = 100;

/** Source lines around in-app frames, read from disk once per file. */
export function contextLinesIntegration(): Integration {
  const cache = new Map<string, string[] | null>();
  const lines = (file: string): string[] | null => {
    if (cache.has(file)) return cache.get(file)!;
    let out: string[] | null = null;
    try {
      const text = readFileSync(file, "utf8");
      if (text.length < 2_000_000) out = text.split(/\r?\n/);
    } catch {
      out = null;
    }
    if (cache.size >= MAX_FILES) cache.delete(cache.keys().next().value as string);
    cache.set(file, out);
    return out;
  };
  const add = (f: StackFrame) => {
    if (!f.in_app || !f.filename || !f.lineno || !(f.filename.startsWith("/") || /^[A-Za-z]:\\/.test(f.filename))) return;
    const ls = lines(f.filename);
    if (!ls) return;
    const i = f.lineno - 1;
    if (i < 0 || i >= ls.length) return;
    const cut = (s: string) => (s.length > 200 ? s.slice(0, 200) + "…" : s);
    f.context_line = cut(ls[i]);
    f.pre_context = ls.slice(Math.max(0, i - LINES), i).map(cut);
    f.post_context = ls.slice(i + 1, i + 1 + LINES).map(cut);
  };
  return {
    name: "ContextLines",
    processEvent(event: Event) {
      for (const ex of event.exception?.values ?? []) for (const f of ex.stacktrace?.frames ?? []) add(f);
      return event;
    },
  };
}

const LEVELS: Record<string, SeverityLevel> = { debug: "debug", info: "info", log: "info", warn: "warning", error: "error" };

/** console.* calls become breadcrumbs. */
export function consoleIntegration(): Integration {
  return {
    name: "Console",
    setupOnce() {
      const stash = getCarrier().stash;
      if (stash.consolePatched) return;
      stash.consolePatched = true;
      for (const m of Object.keys(LEVELS)) {
        const orig = (console as unknown as Record<string, (...a: unknown[]) => void>)[m];
        if (typeof orig !== "function") continue;
        (console as unknown as Record<string, (...a: unknown[]) => void>)[m] = function (...args: unknown[]) {
          safe(() =>
            addBreadcrumb({ category: "console", level: LEVELS[m], message: format(...args).slice(0, 1000), data: { arguments: normalize(args, 2) as unknown[], logger: "console" } }),
          );
          return orig.apply(this, args);
        };
      }
    },
  };
}
