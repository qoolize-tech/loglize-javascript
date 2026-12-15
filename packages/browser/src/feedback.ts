// A small feedback widget: a button that opens a native <dialog> with a message field (and optional name and
// e-mail). Sends with captureFeedback, linked to the last error on the page.

import { captureFeedback, getIsolationScope, type Integration } from "@loglize/core";

export interface FeedbackOptions {
  /** Show the floating button (default true). Without it, call openFeedback() from your own button. */
  autoInject?: boolean;
  showName?: boolean;
  showEmail?: boolean;
  /** Prefill from the user set with setUser (default true). */
  useUser?: boolean;
  /** Every text, for translation. */
  text?: Partial<typeof TEXT>;
  /** Button and focus colour (default #4f46e5). */
  accent?: string;
  position?: "bottom-right" | "bottom-left";
}

const TEXT = {
  button: "Report a problem",
  title: "Report a problem",
  message: "What happened?",
  placeholder: "What did you expect, and what happened instead?",
  name: "Name",
  email: "E-mail",
  submit: "Send",
  cancel: "Cancel",
  thanks: "Thank you. Your report was sent.",
};

let openFn: (() => void) | undefined;

/** Opens the feedback form (when the integration is installed). */
export function openFeedback(): void {
  openFn?.();
}

export function feedbackIntegration(options: FeedbackOptions = {}): Integration {
  const t = { ...TEXT, ...options.text };
  const accent = options.accent ?? "#4f46e5";
  return {
    name: "Feedback",
    afterAllSetup() {
      if (typeof document === "undefined") return;
      const build = () => {
        const host = document.createElement("div");
        host.setAttribute("data-loglize-feedback", "");
        const root = host.attachShadow({ mode: "open" });
        const side = options.position === "bottom-left" ? "left" : "right";
        root.innerHTML = `
<style>
  :host { all: initial; }
  * { box-sizing: border-box; font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
  .btn { position: fixed; bottom: 16px; ${side}: 16px; z-index: 2147483000; min-height: 44px; padding: 0 16px; border: 0;
    border-radius: 999px; background: ${accent}; color: #fff; font-weight: 600; cursor: pointer;
    box-shadow: 0 6px 20px rgb(0 0 0 / .18); }
  .btn:hover { filter: brightness(1.08); }
  .btn:focus-visible, button:focus-visible, input:focus-visible, textarea:focus-visible { outline: 2px solid ${accent}; outline-offset: 2px; }
  dialog { width: min(420px, calc(100vw - 32px)); border: 1px solid #e5e7eb; border-radius: 14px; padding: 20px; color: #111827; background: #fff; }
  dialog::backdrop { background: rgb(17 24 39 / .35); }
  h2 { margin: 0 0 12px; font-size: 17px; font-weight: 650; }
  label { display: grid; gap: 4px; margin-bottom: 12px; font-weight: 550; }
  input, textarea { width: 100%; padding: 9px 11px; border: 1px solid #d1d5db; border-radius: 9px; font-weight: 400; color: inherit; background: #fff; }
  textarea { min-height: 110px; resize: vertical; }
  .row { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
  .row button { min-height: 40px; padding: 0 14px; border-radius: 9px; border: 1px solid #d1d5db; background: #fff; cursor: pointer; font-weight: 600; }
  .row button[type=submit] { background: ${accent}; border-color: ${accent}; color: #fff; }
  .ok { margin: 0; }
  @media (prefers-color-scheme: dark) {
    dialog { background: #111827; color: #f9fafb; border-color: #374151; }
    input, textarea, .row button { background: #1f2937; color: #f9fafb; border-color: #4b5563; }
  }
</style>
${options.autoInject === false ? "" : `<button class="btn" type="button" part="button">${esc(t.button)}</button>`}
<dialog aria-labelledby="lgz-title">
  <form method="dialog">
    <h2 id="lgz-title">${esc(t.title)}</h2>
    ${options.showName === false ? "" : `<label>${esc(t.name)}<input name="name" autocomplete="name" maxlength="128"></label>`}
    ${options.showEmail === false ? "" : `<label>${esc(t.email)}<input name="email" type="email" autocomplete="email" maxlength="256"></label>`}
    <label>${esc(t.message)}<textarea name="message" required maxlength="4096" placeholder="${esc(t.placeholder)}"></textarea></label>
    <div class="row"><button type="button" value="cancel">${esc(t.cancel)}</button><button type="submit">${esc(t.submit)}</button></div>
  </form>
</dialog>`;
        document.body.appendChild(host);
        const dialog = root.querySelector("dialog") as HTMLDialogElement;
        const form = root.querySelector("form") as HTMLFormElement;
        const open = () => {
          const user = getIsolationScope().user;
          if (options.useUser !== false && user) {
            const n = form.elements.namedItem("name") as HTMLInputElement | null;
            const e = form.elements.namedItem("email") as HTMLInputElement | null;
            if (n && !n.value && user.username) n.value = String(user.username);
            if (e && !e.value && user.email) e.value = String(user.email);
          }
          dialog.showModal();
          (form.elements.namedItem("message") as HTMLTextAreaElement).focus();
        };
        openFn = open;
        root.querySelector(".btn")?.addEventListener("click", open);
        root.querySelector('button[value="cancel"]')?.addEventListener("click", () => dialog.close());
        form.addEventListener("submit", (ev) => {
          ev.preventDefault();
          const f = new FormData(form);
          const message = String(f.get("message") ?? "").trim();
          if (!message) return;
          captureFeedback({
            message,
            name: String(f.get("name") ?? "") || undefined,
            email: String(f.get("email") ?? "") || undefined,
            url: location.href,
            associatedEventId: getIsolationScope().lastEventId,
            source: "widget",
          });
          form.reset();
          const thanks = document.createElement("p");
          thanks.className = "ok";
          thanks.setAttribute("role", "status");
          thanks.textContent = t.thanks;
          form.replaceWith(thanks);
          setTimeout(() => {
            dialog.close();
            thanks.replaceWith(form);
          }, 1800);
        });
      };
      if (document.body) build();
      else document.addEventListener("DOMContentLoaded", build, { once: true });
    },
  };
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
