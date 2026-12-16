import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleConsult, rateLimitKey } from "../api/consult";
import { CONSULT_COPY, VERDICT_LABEL } from "./consult";
import { VERDICT_COPY } from "./diagnosis/diagnose";

const PASS_SECRET = "1x0000000000000000000000000000000AA";
const FAIL_SECRET = "2x0000000000000000000000000000000AA";
const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const UPSTASH_URL = "https://upstash.test";
const KV_URL = "https://kv.test";

const result = {
  verdictLabel: VERDICT_LABEL.ok,
  headline: VERDICT_COPY.ok.headline,
  summary: VERDICT_COPY.ok.summary,
  findings: [],
};

const VERCEL = {
  VERCEL_ENV: "production",
  GEMINI_API_KEY: "test-gemini-key",
  TURNSTILE_SECRET_KEY: PASS_SECRET,
  UPSTASH_REDIS_REST_URL: UPSTASH_URL,
  UPSTASH_REDIS_REST_TOKEN: "test-upstash-token",
};

function post(body: unknown, ip = "198.51.100.7"): Request {
  return new Request("http://local/api/consult", {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": ip, "x-forwarded-for": "203.0.113.99" },
    body: JSON.stringify(body),
  });
}

function cloudflareAndGemini() {
  const siteverify: URLSearchParams[] = [];
  const gemini: string[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    if (String(input) === SITEVERIFY) {
      const form = new URLSearchParams(String(init?.body));
      siteverify.push(form);
      return Response.json({ success: form.get("secret") === PASS_SECRET });
    }
    gemini.push(String(input));
    return Response.json({ candidates: [{ content: { parts: [{ text: "このまま続けてよいです。" }] } }] });
  });
  return { fetchImpl, siteverify, gemini };
}

type Command = (string | number)[];

function fakeUpstash() {
  const counts = new Map<string, number>();
  const hosts: string[] = [];
  const keys: string[] = [];
  function run(command: Command): unknown {
    const name = String(command[0]).toLowerCase();
    if (name !== "evalsha" && name !== "eval") {
      throw new Error(`unexpected command ${name}`);
    }
    const keyCount = Number(command[2]);
    const commandKeys = command.slice(3, 3 + keyCount).map(String);
    const tokens = Number(command[3 + keyCount]);
    const key = commandKeys[0] ?? "";
    keys.push(key);
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return keyCount === 2 ? [tokens - count, tokens] : [count, tokens];
  }
  const upstashFetch = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    hosts.push(url.origin);
    const body: unknown = JSON.parse(String(init?.body));
    if (url.pathname.endsWith("/pipeline")) {
      return Response.json((body as Command[]).map((command) => ({ result: run(command) })));
    }
    return Response.json({ result: run(body as Command) });
  });
  vi.stubGlobal("fetch", upstashFetch);
  return { hosts, keys };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-16T03:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("consult guard on Vercel", () => {
  it("refuses to run without the Turnstile secret", async () => {
    const { fetchImpl } = cloudflareAndGemini();
    const { TURNSTILE_SECRET_KEY: _omit, ...env } = VERCEL;
    const response = await handleConsult(post({ result, messages: [], turnstileToken: "token" }), {
      env,
      fetchImpl,
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, reason: "unconfigured" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects a failed Turnstile check with a Japanese message and does not call Gemini", async () => {
    const { fetchImpl, siteverify, gemini } = cloudflareAndGemini();
    const response = await handleConsult(post({ result, messages: [], turnstileToken: "token" }), {
      env: { ...VERCEL, TURNSTILE_SECRET_KEY: FAIL_SECRET },
      fetchImpl,
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      ok: false,
      reason: "unverified",
      message: CONSULT_COPY.unverified,
    });
    expect(siteverify).toHaveLength(1);
    expect(gemini).toHaveLength(0);
  });

  it("rejects a request without a token", async () => {
    const { fetchImpl } = cloudflareAndGemini();
    const response = await handleConsult(post({ result, messages: [] }), { env: VERCEL, fetchImpl });
    expect(response.status).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("validates the body before asking Cloudflare", async () => {
    const { fetchImpl } = cloudflareAndGemini();
    const response = await handleConsult(
      post({ result: { ...result, headline: "別の文" }, messages: [], turnstileToken: "token" }),
      { env: VERCEL, fetchImpl },
    );
    expect(response.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("verifies the token with the secret and the Vercel client IP, then answers", async () => {
    const upstash = fakeUpstash();
    const { fetchImpl, siteverify, gemini } = cloudflareAndGemini();
    const response = await handleConsult(post({ result, messages: [], turnstileToken: "token-1" }), {
      env: VERCEL,
      fetchImpl,
    });
    expect(response.status).toBe(200);
    expect(siteverify[0]?.get("secret")).toBe(PASS_SECRET);
    expect(siteverify[0]?.get("response")).toBe("token-1");
    expect(siteverify[0]?.get("remoteip")).toBe("198.51.100.7");
    expect(gemini).toHaveLength(1);
    expect(upstash.keys.length).toBeGreaterThan(0);
    expect(upstash.keys.every((key) => key.startsWith("nisa:"))).toBe(true);
    expect(upstash.keys.some((key) => key.includes("198.51.100.7"))).toBe(true);
  });

  it("refuses to run without Upstash settings", async () => {
    const { fetchImpl, gemini } = cloudflareAndGemini();
    const { UPSTASH_REDIS_REST_URL: _url, UPSTASH_REDIS_REST_TOKEN: _token, ...env } = VERCEL;
    const response = await handleConsult(post({ result, messages: [], turnstileToken: "token" }), {
      env,
      fetchImpl,
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, reason: "unconfigured" });
    expect(gemini).toHaveLength(0);
  });

  it("uses the KV_* names that the Vercel integration injects", async () => {
    const upstash = fakeUpstash();
    const { fetchImpl } = cloudflareAndGemini();
    const { UPSTASH_REDIS_REST_URL: _url, UPSTASH_REDIS_REST_TOKEN: _token, ...rest } = VERCEL;
    const response = await handleConsult(post({ result, messages: [], turnstileToken: "token" }), {
      env: { ...rest, KV_REST_API_URL: KV_URL, KV_REST_API_TOKEN: "test-kv-token" },
      fetchImpl,
    });
    expect(response.status).toBe(200);
    expect(new Set(upstash.hosts)).toEqual(new Set([KV_URL]));
  });

  it("refuses when Upstash fails instead of letting the call through", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => Response.json({ error: "boom" }, { status: 500 })),
    );
    const { fetchImpl, gemini } = cloudflareAndGemini();
    const response = await handleConsult(post({ result, messages: [], turnstileToken: "token" }), {
      env: VERCEL,
      fetchImpl,
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, reason: "unavailable" });
    expect(gemini).toHaveLength(0);
  });

  it("refuses when Upstash does not answer in time", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(() => new Promise<Response>(() => {})),
    );
    const { fetchImpl, gemini } = cloudflareAndGemini();
    const pending = handleConsult(post({ result, messages: [], turnstileToken: "token" }), {
      env: VERCEL,
      fetchImpl,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    const response = await pending;
    expect(response.status).toBe(503);
    expect(gemini).toHaveLength(0);
  });

  it("does not touch Upstash when the body or Turnstile fails", async () => {
    const upstash = fakeUpstash();
    const { fetchImpl } = cloudflareAndGemini();
    await handleConsult(post({ result: { ...result, headline: "別の文" }, messages: [], turnstileToken: "t" }), {
      env: VERCEL,
      fetchImpl,
    });
    await handleConsult(post({ result, messages: [], turnstileToken: "t" }), {
      env: { ...VERCEL, TURNSTILE_SECRET_KEY: FAIL_SECRET },
      fetchImpl,
    });
    await handleConsult(post({ result, messages: [] }), { env: VERCEL, fetchImpl });
    expect(upstash.keys).toEqual([]);
  });

  it("counts IPv6 addresses in the same /64 together", async () => {
    const upstash = fakeUpstash();
    const { fetchImpl } = cloudflareAndGemini();
    const ask = (ip: string) =>
      handleConsult(post({ result, messages: [], turnstileToken: "token" }, ip), { env: VERCEL, fetchImpl });
    for (let i = 1; i <= 8; i += 1) {
      expect((await ask(`2001:db8:1:2::${i}`)).status).toBe(200);
    }
    expect((await ask("2001:db8:1:2:ffff:ffff:ffff:ffff")).status).toBe(429);
    expect((await ask("2001:db8:1:3::1")).status).toBe(200);
    expect(upstash.keys.some((key) => key.includes("2001:db8:1:2::/64"))).toBe(true);
  });

  it("allows 8 calls a minute per IP", async () => {
    fakeUpstash();
    const { fetchImpl, gemini } = cloudflareAndGemini();
    const ask = (ip: string) =>
      handleConsult(post({ result, messages: [], turnstileToken: "token" }, ip), { env: VERCEL, fetchImpl });
    for (let i = 0; i < 8; i += 1) {
      expect((await ask("198.51.100.7")).status).toBe(200);
    }
    const ninth = await ask("198.51.100.7");
    expect(ninth.status).toBe(429);
    expect(await ninth.json()).toEqual({ ok: false, reason: "limited", message: CONSULT_COPY.limited });
    expect((await ask("198.51.100.8")).status).toBe(200);
    vi.setSystemTime(new Date("2026-12-16T03:02:00Z"));
    expect((await ask("198.51.100.7")).status).toBe(200);
    expect(gemini).toHaveLength(10);
  });

  it("allows 30 calls a day per IP", async () => {
    fakeUpstash();
    const { fetchImpl } = cloudflareAndGemini();
    const start = new Date("2026-12-16T01:00:00Z").getTime();
    for (let i = 0; i < 31; i += 1) {
      vi.setSystemTime(start + i * 2 * 60_000);
      const response = await handleConsult(post({ result, messages: [], turnstileToken: "token" }), {
        env: VERCEL,
        fetchImpl,
      });
      expect(response.status).toBe(i < 30 ? 200 : 429);
    }
  });

  it("allows 300 calls a day across the whole app", async () => {
    fakeUpstash();
    const { fetchImpl } = cloudflareAndGemini();
    for (let i = 0; i < 301; i += 1) {
      const ip = `10.0.${Math.floor(i / 250)}.${i % 250}`;
      const response = await handleConsult(post({ result, messages: [], turnstileToken: "token" }, ip), {
        env: VERCEL,
        fetchImpl,
      });
      expect(response.status).toBe(i < 300 ? 200 : 429);
    }
  });
});

describe("consult guard in local dev", () => {
  it("skips Turnstile and Upstash when VERCEL_ENV is unset", async () => {
    const { fetchImpl, siteverify, gemini } = cloudflareAndGemini();
    const response = await handleConsult(post({ result, messages: [] }), {
      env: { GEMINI_API_KEY: "test-gemini-key" },
      fetchImpl,
    });
    expect(response.status).toBe(200);
    expect(siteverify).toHaveLength(0);
    expect(gemini).toHaveLength(1);
  });
});

describe("rateLimitKey", () => {
  it("keeps IPv4 and cuts IPv6 to its /64", () => {
    expect(rateLimitKey("198.51.100.7")).toBe("198.51.100.7");
    expect(rateLimitKey("2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(rateLimitKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(rateLimitKey("::1")).toBe("0:0:0:0::/64");
    expect(rateLimitKey("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(rateLimitKey("::ffff:203.0.113.5")).toBe("203.0.113.5");
    expect(rateLimitKey("2001:db8:1:2:3:4:192.0.2.1")).toBe("2001:db8:1:2::/64");
  });
});
