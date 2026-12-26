import {
  CONSULT_COPY,
  CONSULT_LIMIT,
  EMPTY_THREAD,
  consultRequestBody,
  readConsultReply,
  settleConsult,
  type ConsultMessage,
  type ConsultReply,
  type ConsultResult,
  type ConsultThread,
} from "./consult";
import { loadTurnstile, turnstileToken } from "./turnstile";

type Phase = "pending" | "ready" | "unconfigured" | "unverified" | "limited" | "failed";

const TURNSTILE_SITE_KEY = import.meta.env.VITE_TURNSTILE_SITE_KEY?.trim() || undefined;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

async function requestConsult(
  result: ConsultResult,
  messages: readonly ConsultMessage[],
  turnstile: string | undefined,
  signal: AbortSignal,
): Promise<ConsultReply> {
  let response: Response;
  try {
    response = await fetch("/api/consult", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: consultRequestBody(result, messages, turnstile),
      signal,
    });
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  try {
    return readConsultReply(await response.json());
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}

export function mountConsult(desk: HTMLElement, result: ConsultResult): void {
  desk.classList.add("has-consult");
  if (TURNSTILE_SITE_KEY) {
    loadTurnstile().catch(() => undefined);
  }
  const fab = el("button", "consult-fab", CONSULT_COPY.fab);
  fab.type = "button";
  fab.setAttribute("aria-haspopup", "dialog");
  fab.setAttribute("aria-expanded", "false");

  let dialog: HTMLDialogElement | null = null;
  let controller: AbortController | null = null;
  let thread: ConsultThread = EMPTY_THREAD;
  let needsTurnstile = true;

  function close() {
    dialog?.close();
  }

  function teardown(closed: HTMLDialogElement) {
    if (dialog !== closed) {
      return;
    }
    controller?.abort();
    controller = null;
    dialog = null;
    closed.remove();
    document.body.style.overflow = "";
    fab.setAttribute("aria-expanded", "false");
    fab.focus({ preventScroll: true });
  }

  function closeOnBackdrop(event: MouseEvent) {
    if (!dialog || event.target !== dialog) {
      return;
    }
    const box = dialog.getBoundingClientRect();
    const inside =
      event.clientX >= box.left &&
      event.clientX <= box.right &&
      event.clientY >= box.top &&
      event.clientY <= box.bottom;
    if (!inside) {
      close();
    }
  }

  function status(text: string): HTMLParagraphElement {
    const node = el("p", "consult-status", text);
    node.setAttribute("role", "status");
    return node;
  }

  function focusClose(root: HTMLElement) {
    const closeButton = root.querySelector(".consult-close");
    if (closeButton instanceof HTMLElement) {
      closeButton.focus({ preventScroll: true });
    }
  }

  function appendHeading(root: HTMLElement) {
    const title = el("h2", "consult-title", CONSULT_COPY.title);
    title.id = "consult-title";
    const closeButton = el("button", "btn btn-ghost consult-close", CONSULT_COPY.close);
    closeButton.type = "button";
    closeButton.addEventListener("click", () => close());
    const head = el("div", "consult-head");
    head.append(title, closeButton);
    root.append(head);
  }

  function appendLog(root: HTMLElement, shown: readonly ConsultMessage[]) {
    const log = el("div", "consult-log");
    log.setAttribute("role", "log");
    log.setAttribute("aria-live", "polite");
    for (const message of shown) {
      log.append(
        el(
          "p",
          message.role === "user" ? "consult-line consult-user" : "consult-line",
          message.text,
        ),
      );
    }
    root.append(log);
    const latest = log.lastElementChild;
    if (latest instanceof HTMLElement) {
      latest.tabIndex = -1;
      latest.focus({ preventScroll: true });
    }
  }

  function scrollToLatest(root: HTMLElement) {
    const latest = root.querySelector(".consult-log")?.lastElementChild;
    if (latest) {
      root.scrollTop += latest.getBoundingClientRect().top - root.getBoundingClientRect().top - 12;
    }
  }

  function appendForm(root: HTMLElement, draft: string) {
    const form = el("form", "consult-form");
    const field = el("textarea", "consult-input");
    field.value = draft;
    field.rows = 3;
    field.maxLength = CONSULT_LIMIT.user;
    field.required = true;
    field.addEventListener("input", () => {
      thread = { ...thread, draft: field.value };
    });
    field.placeholder = CONSULT_COPY.placeholder;
    field.setAttribute("aria-label", CONSULT_COPY.placeholder);
    const submit = el("button", "btn btn-primary", CONSULT_COPY.send);
    submit.type = "submit";
    form.append(field, submit);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const text = field.value.trim();
      if (text.length === 0) {
        return;
      }
      void ask(text);
    });
    root.append(form);
  }

  function paint(shown: readonly ConsultMessage[], phase: Phase, draft = "") {
    if (!dialog) {
      return;
    }
    dialog.replaceChildren();
    appendHeading(dialog);
    switch (phase) {
      case "unconfigured":
        dialog.append(status(CONSULT_COPY.unconfigured));
        focusClose(dialog);
        return;
      case "unverified":
      case "limited":
      case "failed":
        dialog.append(status(CONSULT_COPY[phase]));
        focusClose(dialog);
        return;
      case "pending":
        if (shown.length > 0) {
          appendLog(dialog, shown);
        }
        dialog.append(status(shown.length === 0 ? CONSULT_COPY.opening : CONSULT_COPY.sending));
        focusClose(dialog);
        scrollToLatest(dialog);
        return;
      case "ready":
        dialog.append(el("p", "consult-note", CONSULT_COPY.note));
        appendLog(dialog, shown);
        appendForm(dialog, draft);
        if (shown.length > 1) {
          scrollToLatest(dialog);
        }
        return;
      default: {
        const unreachable: never = phase;
        return unreachable;
      }
    }
  }

  async function ask(question?: string) {
    const asked: ConsultThread = question ? { ...thread, draft: question } : thread;
    thread = asked;
    const pending: ConsultMessage[] = question
      ? [...asked.messages, { role: "user", text: question }]
      : [...asked.messages];
    controller?.abort();
    const next = new AbortController();
    controller = next;
    paint(pending, "pending");
    const stale = () => next.signal.aborted || controller !== next;
    const send = async (withTurnstile: boolean): Promise<ConsultReply> => {
      const visitor = withTurnstile ? await verifyVisitor(next.signal) : { ok: true as const, token: undefined };
      if (!visitor.ok) {
        return { ok: false, reason: "unverified" };
      }
      return requestConsult(result, pending, visitor.token, next.signal);
    };
    const firstWithTurnstile = needsTurnstile;
    let reply = await send(firstWithTurnstile);
    if (!reply.ok && reply.reason === "turnstile_required" && !firstWithTurnstile && !stale()) {
      reply = await send(true);
    }
    if (stale()) {
      return;
    }
    thread = settleConsult(asked, question, reply);
    needsTurnstile = !reply.ok && (reply.reason === "unverified" || reply.reason === "turnstile_required");
    if (reply.ok) {
      paint(thread.messages, "ready");
      return;
    }
    switch (reply.reason) {
      case "unconfigured":
      case "unverified":
      case "limited":
        paint(pending, reply.reason);
        return;
      case "turnstile_required":
        paint(pending, "unverified");
        return;
      case "unavailable":
        paint(pending, "failed");
        return;
      default: {
        const unreachable: never = reply.reason;
        return unreachable;
      }
    }
  }

  async function verifyVisitor(
    signal: AbortSignal,
  ): Promise<{ ok: true; token: string | undefined } | { ok: false }> {
    if (!TURNSTILE_SITE_KEY) {
      return { ok: true, token: undefined };
    }
    if (!dialog) {
      return { ok: false };
    }
    const slot = el("div", "consult-turnstile");
    dialog.append(slot);
    try {
      return { ok: true, token: await turnstileToken(slot, TURNSTILE_SITE_KEY, signal) };
    } catch {
      return { ok: false };
    }
  }

  function open() {
    if (dialog) {
      return;
    }
    const opened = el("dialog", "consult-sheet");
    opened.setAttribute("aria-labelledby", "consult-title");
    opened.addEventListener("close", () => teardown(opened));
    opened.addEventListener("click", closeOnBackdrop);
    dialog = opened;
    desk.append(opened);
    opened.showModal();
    document.body.style.overflow = "hidden";
    fab.setAttribute("aria-expanded", "true");
    if (thread.messages.length === 0) {
      void ask();
      return;
    }
    paint(thread.messages, "ready", thread.draft);
  }

  fab.addEventListener("click", () => open());
  desk.append(fab);
}
