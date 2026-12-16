const SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

type TurnstileOptions = {
  sitekey: string;
  appearance: "interaction-only";
  language: string;
  callback: (token: string) => void;
  "error-callback": () => boolean;
  "expired-callback": () => void;
  "timeout-callback": () => void;
};

type TurnstileApi = {
  render: (container: HTMLElement, options: TurnstileOptions) => string | null | undefined;
  remove: (widgetId: string) => void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let loading: Promise<TurnstileApi> | null = null;

export function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) {
    return Promise.resolve(window.turnstile);
  }
  loading ??= new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT_URL;
    script.async = true;
    script.addEventListener("load", () => {
      if (window.turnstile) {
        resolve(window.turnstile);
        return;
      }
      loading = null;
      reject(new Error("Turnstile did not load"));
    });
    script.addEventListener("error", () => {
      script.remove();
      loading = null;
      reject(new Error("Turnstile did not load"));
    });
    document.head.append(script);
  });
  return loading;
}

export async function turnstileToken(
  slot: HTMLElement,
  siteKey: string,
  signal: AbortSignal,
): Promise<string> {
  const api = await loadTurnstile();
  signal.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    let widgetId: string | null | undefined;
    const settle = (finish: () => void) => {
      signal.removeEventListener("abort", onAbort);
      queueMicrotask(() => {
        if (widgetId) {
          api.remove(widgetId);
          widgetId = null;
        }
      });
      finish();
    };
    const fail = () => settle(() => reject(new Error("Turnstile failed")));
    const onAbort = () => settle(() => reject(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
    widgetId = api.render(slot, {
      sitekey: siteKey,
      appearance: "interaction-only",
      language: "ja",
      callback: (token) => settle(() => resolve(token)),
      "error-callback": () => {
        fail();
        return true;
      },
      "expired-callback": fail,
      "timeout-callback": fail,
    });
    if (!widgetId) {
      fail();
    }
  });
}
