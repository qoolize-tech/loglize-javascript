// Parses Error.stack strings from V8 (Chrome, Node, Edge, Deno, Bun), SpiderMonkey (Firefox) and
// JavaScriptCore (Safari) into frames ordered oldest call first, the throwing line last (PROTOCOL.md §5).

import type { StackFrame } from "./types.js";

export const MAX_FRAMES = 50;
const UNKNOWN = "?";

// V8:   "    at fn (file:1:2)", "    at file:1:2", "    at async fn (file:1:2)", "    at new X (file:1:2)"
const v8 = /^\s*at (?:(.+?) )?\(?((?:file|https?|blob|chrome-extension|moz-extension|safari-extension|webpack|app|node|native|data:[^,]*,|\/|[A-Za-z]:\\|<anonymous>|[\w.+-]+:)[^)]*?|[^()]+?)(?::(\d+))?(?::(\d+))?\)?\s*$/;
// V8 eval: "    at fn (eval at outer (file:1:2), <anonymous>:3:4)"
const v8Eval = /\((\S+?)(?::(\d+))?(?::(\d+))?\),\s*<anonymous>:\d+:\d+\)?$/;

function frame(fn: string | undefined, file: string, line?: string, col?: string): StackFrame {
  let filename = file.trim();
  if (filename.startsWith("file://")) filename = decodeURIComponent(filename.slice(7));
  const f: StackFrame = {
    filename,
    abs_path: filename,
    function: cleanFunction(fn) || UNKNOWN,
  };
  if (line) f.lineno = Number(line);
  if (col) f.colno = Number(col);
  f.in_app = isInApp(filename);
  return f;
}

function cleanFunction(fn: string | undefined): string {
  if (!fn) return "";
  let s = fn.trim();
  s = s.replace(/^async /, "").replace(/^new /, "");
  s = s.replace(/ \[as [^\]]+\]$/, "");
  if (s === "<anonymous>" || s === "Object.<anonymous>") return s === "<anonymous>" ? UNKNOWN : s;
  return s;
}

/** Whether a frame is the application's own code. Integrations refine this (node: module paths). */
export function isInApp(filename: string): boolean {
  if (!filename || filename === "<anonymous>" || filename === "[native code]" || filename === "native") return false;
  if (filename.startsWith("node:") || filename.startsWith("internal/")) return false;
  if (/\/node_modules\//.test(filename) || /\\node_modules\\/.test(filename)) return false;
  if (/^(chrome|moz|safari|safari-web)-extension:/.test(filename)) return false;
  return true;
}

function parseLine(line: string): StackFrame | undefined {
  if (!line || line.length > 1024) return undefined;
  if (/^\s*at /.test(line)) {
    const ev = v8Eval.exec(line);
    const fnMatch = /^\s*at (?:async )?(.+?) \(/.exec(line);
    if (ev && line.includes("eval at")) return frame(fnMatch?.[1], ev[1], ev[2], ev[3]);
    const m = v8.exec(line);
    if (!m) return undefined;
    const [, fn, file, l, c] = m;
    if (file === "native") return frame(fn, "[native code]");
    return frame(fn, file, l, c);
  }
  if (line.includes("@") || line.includes("[native code]")) {
    const at = line.lastIndexOf("@");
    const fn = at > 0 ? line.slice(0, at) : "";
    const rest = at >= 0 ? line.slice(at + 1) : line.trim();
    if (rest === "[native code]") return frame(fn, "[native code]");
    const m = /^(.*?)(?::(\d+))?(?::(\d+))?$/.exec(rest.trim());
    if (!m || !m[1]) return undefined;
    // Firefox eval frames: "fn@file:1:2 > eval:3:4" keep the outer file
    const file = m[1].split(" > ")[0];
    return frame(fn.replace(/\/<+$/, "").replace(/<\/?/g, "") || undefined, file, m[2], m[3]);
  }
  return undefined;
}

/**
 * Frames of a stack string, oldest call first. `skip` drops that many frames from the top (innermost), for
 * stacks taken inside the SDK.
 */
export function parseStack(stack: string | undefined, skip = 0): StackFrame[] {
  if (!stack) return [];
  const frames: StackFrame[] = [];
  const lines = stack.split("\n");
  for (const line of lines) {
    const f = parseLine(line);
    if (f) frames.push(f);
    if (frames.length >= MAX_FRAMES + skip) break;
  }
  return frames.slice(skip).reverse();
}
