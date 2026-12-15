// Session replay for Loglize (PROTOCOL.md: replay_event + replay_recording). Records the page with rrweb, with every
// text, input and media masked unless you opt out, and sends it in segments:
//   - session mode (sessionSampleRate): the whole visit is recorded and sent every few seconds;
//   - buffer mode (onErrorSampleRate): the last minute stays in memory and is sent only when an error happens,
//     then recording goes on as a session.
// Errors captured while recording carry the replay id (contexts.replay), and the replay lists their event ids, so
// the panel shows the replay on the issue and the issue on the replay.

import { uuid4, type Client, type Event, type Integration } from "@loglize/core";
import { record } from "rrweb";

export interface ReplayOptions {
  /** Share of visits recorded from the start (default 0.1). */
  sessionSampleRate?: number;
  /** Share of visits that keep the last minute in memory and send it when an error happens (default 1). */
  onErrorSampleRate?: number;
  /** Mask all text with *** (default true). Elements with class "loglize-unmask" are shown. */
  maskAllText?: boolean;
  /** Mask every input value (default true). */
  maskAllInputs?: boolean;
  /** Replace images, video, audio, canvas and iframes with an empty box (default true). */
  blockAllMedia?: boolean;
  /** Send a segment at least this often while recording (ms, default 5000). */
  flushIntervalMs?: number;
  /** Stop after this long (ms, default 60 minutes). */
  maxDurationMs?: number;
}

type RREvent = { type: number; timestamp: number; data?: unknown };

const BUFFER_MS = 60_000;
const MAX_SEGMENT_BYTES = 2 << 20;

export function replayIntegration(options: ReplayOptions = {}): Integration {
  const o = {
    sessionSampleRate: options.sessionSampleRate ?? 0.1,
    onErrorSampleRate: options.onErrorSampleRate ?? 1,
    maskAllText: options.maskAllText ?? true,
    maskAllInputs: options.maskAllInputs ?? true,
    blockAllMedia: options.blockAllMedia ?? true,
    flushIntervalMs: options.flushIntervalMs ?? 5_000,
    maxDurationMs: options.maxDurationMs ?? 60 * 60_000,
  };
  let client: Client | undefined;
  let mode: "session" | "buffer" | "off" = "off";
  let replayId = "";
  let segment = 0;
  let startedAt = 0;
  let events: RREvent[] = [];
  let bytes = 0;
  let urls: string[] = [];
  let errorIds: string[] = [];
  let traceIds: string[] = [];
  let stop: (() => void) | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  const now = () => Date.now();
  const id = () => uuid4().replace(/-/g, "");

  function flush(): void {
    if (!client || mode !== "session" || !events.length) return;
    const batch = events;
    events = [];
    bytes = 0;
    const ts = now() / 1000;
    const replayEvent: Event & Record<string, unknown> = {
      type: "replay_event",
      replay_id: replayId,
      event_id: replayId,
      segment_id: segment,
      timestamp: ts,
      replay_start_timestamp: startedAt / 1000,
      urls,
      error_ids: errorIds,
      trace_ids: traceIds,
      replay_type: "session",
      platform: "javascript",
      release: client.options.release,
      environment: client.options.environment ?? "production",
      sdk: { name: "loglize.javascript.replay", version: "0.1.1" },
      contexts: browserContexts(),
    } as never;
    const header = JSON.stringify({ segment_id: segment });
    const recording = `${header}\n${JSON.stringify(batch)}`;
    client.sendEnvelope([client.envelopeHeader(replayId), [
      [{ type: "replay_event" }, replayEvent],
      [{ type: "replay_recording" }, utf8(recording)],
    ]]);
    segment++;
    urls = [];
    errorIds = [];
    traceIds = [];
    if (now() - startedAt > o.maxDurationMs) end();
  }

  function onEvent(e: RREvent): void {
    if (mode === "off") return;
    events.push(e);
    bytes += 200; // rough: full snapshots are counted below
    if (e.type === 2) bytes += JSON.stringify(e).length;
    if (e.type === 4) {
      const href = (e.data as { href?: string } | undefined)?.href;
      if (href && !urls.includes(href)) urls.push(href);
    }
    if (mode === "buffer") {
      // Keep the last minute from its most recent full snapshot (rrweb takes one every minute: checkoutEveryNms).
      if (e.type === 2) {
        const meta = events.length >= 2 && events[events.length - 2]!.type === 4 ? events.length - 2 : events.length - 1;
        if (events[0] && e.timestamp - events[0].timestamp > BUFFER_MS) events = events.slice(meta);
      }
      return;
    }
    if (bytes > MAX_SEGMENT_BYTES) flush();
  }

  function start(as: "session" | "buffer"): void {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    mode = as;
    replayId = id();
    segment = 0;
    startedAt = now();
    events = [];
    urls = [location.href];
    stop = record({
      emit: (e: unknown) => onEvent(e as RREvent),
      maskAllInputs: o.maskAllInputs,
      maskTextSelector: o.maskAllText ? "*" : undefined,
      blockSelector: o.blockAllMedia ? "img,image,svg,video,audio,canvas,picture,embed,object,iframe" : undefined,
      checkoutEveryNms: as === "buffer" ? BUFFER_MS : undefined,
      inlineStylesheet: true,
      recordCanvas: false,
      collectFonts: false,
      unmaskTextSelector: ".loglize-unmask",
    } as never) ?? undefined;
    if (as === "session") timer = setInterval(flush, o.flushIntervalMs);
    addEventListener("visibilitychange", onHide);
    addEventListener("pagehide", onHide);
  }

  function onHide(): void {
    if (document.visibilityState === "hidden") flush();
  }

  function end(): void {
    stop?.();
    stop = undefined;
    if (timer) clearInterval(timer);
    timer = undefined;
    mode = "off";
    removeEventListener("visibilitychange", onHide);
    removeEventListener("pagehide", onHide);
  }

  /** An error in buffer mode: send the buffered minute with it and keep recording as a session. */
  function promote(): void {
    if (mode !== "buffer") return;
    mode = "session";
    flush();
    timer = setInterval(flush, o.flushIntervalMs);
  }

  return {
    name: "Replay",
    setup(c) {
      client = c;
    },
    afterAllSetup(c) {
      client = c;
      if (Math.random() < o.sessionSampleRate) start("session");
      else if (Math.random() < o.onErrorSampleRate) start("buffer");
      c.on("flush", flush);
      c.on("close", () => { flush(); end(); });
    },
    processEvent(event) {
      if (mode === "off" || (event.type && event.type !== "transaction")) return event;
      // Errors (no type) and transactions carry the replay id; errors are listed on the replay.
      event.contexts = { ...event.contexts, replay: { replay_id: replayId } };
      event.tags = { ...event.tags, replayId };
      if (!event.type) {
        if (event.event_id && !errorIds.includes(event.event_id)) errorIds.push(event.event_id.replace(/-/g, ""));
        const trace = (event.contexts as { trace?: { trace_id?: string } } | undefined)?.trace?.trace_id;
        if (trace && !traceIds.includes(trace)) traceIds.push(trace);
        if (mode === "buffer") setTimeout(promote, 0);
      }
      return event;
    },
  };
}

function browserContexts() {
  if (typeof navigator === "undefined") return {};
  const ua = navigator.userAgent;
  const m = /(Edg|OPR|Firefox|Chrome|Version)\/([\d.]+)/.exec(ua);
  const name = !m ? "" : m[1] === "Edg" ? "Edge" : m[1] === "OPR" ? "Opera" : m[1] === "Version" ? "Safari" : m[1];
  const os = /Windows/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? "macOS" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Linux/.test(ua) ? "Linux" : "";
  return { browser: { name, version: m?.[2]?.split(".")[0] ?? "" }, os: { name: os } };
}

const encoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : undefined;
function utf8(s: string): Uint8Array {
  return encoder ? encoder.encode(s) : new Uint8Array([...unescape(encodeURIComponent(s))].map((c) => c.charCodeAt(0)));
}
