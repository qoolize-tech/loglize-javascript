// Small helpers with no dependencies.

const g: Record<string, unknown> = (typeof globalThis !== "undefined" ? globalThis : {}) as Record<string, unknown>;
export const GLOBAL = g;

/** 32 lower-case hex characters, no dashes (event ids, trace ids). */
export function uuid4(): string {
  const c = g.crypto as { randomUUID?: () => string; getRandomValues?: (a: Uint8Array) => Uint8Array } | undefined;
  if (c?.randomUUID) return c.randomUUID().replace(/-/g, "");
  return randomHex(32);
}

/** n random hex characters. */
export function randomHex(n: number): string {
  const c = g.crypto as { getRandomValues?: (a: Uint8Array) => Uint8Array } | undefined;
  const bytes = new Uint8Array(Math.ceil(n / 2));
  if (c?.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s.slice(0, n);
}

/** Seconds since the epoch, with milliseconds. Uses the performance clock when it is there (monotonic). */
export function timestampInSeconds(): number {
  const p = g.performance as { timeOrigin?: number; now?: () => number } | undefined;
  if (p?.timeOrigin && p.now) return (p.timeOrigin + p.now()) / 1000;
  return Date.now() / 1000;
}

export function isError(v: unknown): v is Error {
  if (v instanceof Error) return true;
  const tag = Object.prototype.toString.call(v);
  return tag === "[object Error]" || tag === "[object Exception]" || tag === "[object DOMException]";
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Object.prototype.toString.call(v) === "[object Object]";
}

export function truncate(s: string, max: number): string {
  if (typeof s !== "string" || s.length <= max) return s;
  return s.slice(0, max) + "…";
}

/**
 * A JSON-safe copy of a value: cycles become "[Circular ~]", depth and breadth are bounded, functions, symbols,
 * bigints, errors, DOM nodes and class instances become short strings.
 */
export function normalize(value: unknown, depth = 3, maxProperties = 1000): unknown {
  const seen = new WeakSet<object>();
  let budget = maxProperties;
  const walk = (v: unknown, d: number): unknown => {
    if (v === null || typeof v === "string" || typeof v === "boolean") return v;
    if (typeof v === "number") return Number.isFinite(v) ? v : String(v);
    if (typeof v === "undefined") return "[undefined]";
    if (typeof v === "function") return `[Function: ${(v as { name?: string }).name || "<anonymous>"}]`;
    if (typeof v === "symbol") return `[${String(v)}]`;
    if (typeof v === "bigint") return `[BigInt: ${String(v)}]`;
    if (typeof v !== "object") return String(v);
    if (seen.has(v)) return "[Circular ~]";
    if (isError(v)) return { name: v.name, message: v.message, stack: v.stack };
    if (typeof (v as { nodeType?: unknown }).nodeType === "number" && typeof (v as { nodeName?: unknown }).nodeName === "string") {
      return `[${(v as { nodeName: string }).nodeName}]`;
    }
    if (v instanceof Date) return isNaN(v.getTime()) ? "[Invalid Date]" : v.toISOString();
    if (typeof (v as { toJSON?: unknown }).toJSON === "function") {
      try {
        return walk((v as { toJSON: () => unknown }).toJSON(), d);
      } catch {
        /* fall through */
      }
    }
    if (d <= 0) return Array.isArray(v) ? "[Array]" : "[Object]";
    seen.add(v);
    try {
      if (Array.isArray(v)) {
        const out: unknown[] = [];
        for (const x of v) {
          if (budget-- <= 0) {
            out.push("[MaxProperties ~]");
            break;
          }
          out.push(walk(x, d - 1));
        }
        return out;
      }
      if (v instanceof Map) return walk(Object.fromEntries(v), d);
      if (v instanceof Set) return walk([...v], d);
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v)) {
        if (budget-- <= 0) {
          out["…"] = "[MaxProperties ~]";
          break;
        }
        out[k] = walk((v as Record<string, unknown>)[k], d - 1);
      }
      return out;
    } finally {
      seen.delete(v);
    }
  };
  return walk(value, depth);
}

/** JSON.stringify that never throws. */
export function safeJSON(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return JSON.stringify(normalize(v, 10, 10_000));
  }
}

/** Whether a string matches any of the patterns (substring for strings). */
export function matchesAny(s: string, patterns: (string | RegExp)[] | undefined): boolean {
  if (!patterns) return false;
  return patterns.some((p) => (typeof p === "string" ? s.includes(p) : p.test(s)));
}

/** A one-line description of a value for messages ("Object captured as exception with keys: a, b"). */
export function describeNonError(v: unknown): string {
  if (isPlainObject(v)) {
    const keys = Object.keys(v).sort().slice(0, 10).join(", ");
    return `Object captured as exception with keys: ${keys || "[object has no keys]"}`;
  }
  return `Non-Error exception captured: ${truncate(String(v), 200)}`;
}

/** Calls fn, returns undefined on a throw: SDK code must never break the app. */
export function safe<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

/** Attributes for logs and metrics: typed values, unsupported ones stringified. */
export function typedAttributes(attrs: Record<string, unknown> | undefined): Record<string, { value: string | number | boolean; type: "string" | "integer" | "double" | "boolean" }> {
  const out: Record<string, { value: string | number | boolean; type: "string" | "integer" | "double" | "boolean" }> = {};
  if (!attrs) return out;
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue;
    if (typeof v === "boolean") out[k] = { value: v, type: "boolean" };
    else if (typeof v === "number") out[k] = Number.isInteger(v) ? { value: v, type: "integer" } : { value: v, type: "double" };
    else if (typeof v === "string") out[k] = { value: v, type: "string" };
    else out[k] = { value: safeJSON(normalize(v, 3, 100)), type: "string" };
  }
  return out;
}
