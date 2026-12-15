// Envelope building and serialization (PROTOCOL.md §4).

import type { DataCategory, Envelope, EnvelopeHeader, EnvelopeItem, ItemType } from "./types.js";
import { safeJSON } from "./utils.js";

export function createEnvelope(header: EnvelopeHeader, items: EnvelopeItem[] = []): Envelope {
  return [header, items];
}

export function addItem(env: Envelope, item: EnvelopeItem): Envelope {
  return [env[0], [...env[1], item]];
}

const encoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : undefined;

function utf8(s: string): Uint8Array {
  if (encoder) return encoder.encode(s);
  // Very old runtimes only.
  const bin = unescape(encodeURIComponent(s));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * The envelope as bytes, or as a string when every payload is text. Text payloads carry no `length` (they end at
 * the newline and JSON has none inside); binary ones carry their byte length.
 */
export function serializeEnvelope(env: Envelope): string | Uint8Array {
  const [header, items] = env;
  let text: string | undefined = safeJSON(header);
  const chunks: (string | Uint8Array)[] = [];
  const push = (part: string | Uint8Array) => {
    if (typeof part === "string" && text !== undefined) {
      text += part;
      return;
    }
    if (text !== undefined) {
      chunks.push(text);
      text = undefined;
    }
    chunks.push(part);
  };
  for (const [itemHeader, payload] of items) {
    if (payload instanceof Uint8Array) {
      push(`\n${safeJSON({ ...itemHeader, length: payload.length })}\n`);
      push(payload);
    } else {
      const body = typeof payload === "string" ? payload : safeJSON(payload);
      if (typeof payload === "string" && body.includes("\n")) {
        const bytes = utf8(body);
        push(`\n${safeJSON({ ...itemHeader, length: bytes.length })}\n`);
        push(bytes);
      } else {
        push(`\n${safeJSON(itemHeader)}\n${body}`);
      }
    }
  }
  if (text !== undefined) return text + "\n";
  chunks.push("\n");
  const parts = chunks.map((c) => (typeof c === "string" ? utf8(c) : c));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** The rate-limit category of an item type. */
export function itemCategory(type: ItemType): DataCategory {
  switch (type) {
    case "event":
      return "error";
    case "transaction":
      return "transaction";
    case "span":
      return "span";
    case "log":
      return "log_item";
    case "trace_metric":
      return "metric";
    case "check_in":
      return "monitor";
    case "session":
    case "sessions":
      return "session";
    case "feedback":
      return "feedback";
    case "attachment":
      return "attachment";
    case "replay_event":
    case "replay_recording":
      return "replay";
    case "profile":
      return "profile";
    default:
      return "internal";
  }
}

/** How many units an item counts for (log and metric items carry many). */
export function itemQuantity(item: EnvelopeItem): number {
  const [h, payload] = item;
  if (h.item_count) return h.item_count;
  if ((h.type === "log" || h.type === "trace_metric") && payload && typeof payload === "object") {
    const items = (payload as { items?: unknown[] }).items;
    if (Array.isArray(items)) return items.length;
  }
  return 1;
}
