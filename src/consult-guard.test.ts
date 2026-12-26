import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleConsult, rateLimitKey } from "../api/consult";
import { CONSULT_COPY, VERDICT_LABEL } from "./consult";
import { VERDICT_COPY } from "./diagnosis/diagnose";
import { VERTEX_TEST_ENV } from "./test/vertex";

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
  ...VERTEX_TEST_ENV,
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

const encoder = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64url(text: string): string {
  return atob(text.replace(/-/g, "+").replace(/_/g, "/"));
}

async function hmac(key: Uint8Array<ArrayBuffer>, data: string): Promise<Uint8Array<ArrayBuffer>> {
  const imported = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, encoder.encode(data)));
}

async function signPass(claims: unknown, label = "nisa:consult-pass:v1", secret = PASS_SECRET): Promise<string> {
  const key = await hmac(encoder.encode(secret), label);
  const payload = base64url(encoder.encode(JSON.stringify(claims)));
  return `${payload}.${base64url(await hmac(key, payload))}`;
}

function passFrom(response: Response): string {
  const header = response.headers.get("set-cookie") ?? "";
  const match = /^nisa_pass=([^;]+);/.exec(header);
  if (!match?.[1]) {
    throw new Error("no pass cookie");
  }
  return match[1];
}

function postWithPass(body: unknown, pass: string, ip = "198.51.100.7"): Request {
  const request = post(body, ip);
  request.headers.set("cookie", `theme=dark; nisa_pass=${pass}`);
  return request;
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

  it("stays guarded when VERCEL_ENV is missing", async () => {
    const { fetchImpl } = cloudflareAndGemini();
    const { VERCEL_ENV: _omit, ...env } = VERCEL;
    const unverified = await handleConsult(post({ result, messages: [] }), { env, fetchImpl });
    expect(unverified.status).toBe(403);
    expect(await unverified.json()).toEqual({ ok: false, reason: "turnstile_required" });
    const unset = await handleConsult(post({ result, messages: [] }), { env: { ...VERTEX_TEST_ENV }, fetchImpl });
    expect(unset.status).toBe(503);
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

  it("asks for Turnstile when a request has neither a token nor a pass", async () => {
    const { fetchImpl } = cloudflareAndGemini();
    const response = await handleConsult(post({ result, messages: [] }), { env: VERCEL, fetchImpl });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, reason: "turnstile_required" });
    expect(response.headers.get("set-cookie")).toBeNull();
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
    let reached: () => void = () => {};
    const upstashReached = new Promise<void>((resolve) => {
      reached = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(() => {
        reached();
        return new Promise<Response>(() => {});
      }),
    );
    const { fetchImpl, gemini } = cloudflareAndGemini();
    const pending = handleConsult(post({ result, messages: [], turnstileToken: "token" }), {
      env: VERCEL,
      fetchImpl,
    });
    await upstashReached;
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

describe("consult pass cookie on Vercel", () => {
  const NOW = Math.floor(new Date("2026-12-16T03:00:00Z").getTime() / 1000);
  const claims = { v: 1, exp: NOW + 1800, n: "AAAAAAAAAAAAAAAAAAAAAA", ip: "198.51.100.7" };

  async function firstPass() {
    const upstash = fakeUpstash();
    const cloud = cloudflareAndGemini();
    const response = await handleConsult(post({ result, messages: [], turnstileToken: "token-1" }), {
      env: VERCEL,
      fetchImpl: cloud.fetchImpl,
    });
    expect(response.status).toBe(200);
    return { ...cloud, upstash, response, pass: passFrom(response) };
  }

  it("sets a signed 30-minute pass with strict attributes once Turnstile passes", async () => {
    const { response, pass } = await firstPass();
    const attributes = (response.headers.get("set-cookie") ?? "").split("; ").slice(1);
    expect(new Set(attributes)).toEqual(
      new Set(["Max-Age=1800", "Path=/api/consult", "HttpOnly", "Secure", "SameSite=Strict"]),
    );
    const [payload] = pass.split(".");
    const decoded: unknown = JSON.parse(decodeBase64url(payload ?? ""));
    expect(decoded).toEqual({
      v: 1,
      exp: NOW + 1800,
      n: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/),
      ip: "198.51.100.7",
    });
    expect(pass).toBe(await signPass(decoded));
  });

  it("answers later messages with the pass and no token, without calling siteverify", async () => {
    const { pass } = await firstPass();
    const { fetchImpl, siteverify, gemini } = cloudflareAndGemini();
    for (let i = 1; i <= 3; i += 1) {
      vi.setSystemTime(new Date(`2026-12-16T03:0${i}:00Z`));
      const response = await handleConsult(postWithPass({ result, messages: [] }, pass), { env: VERCEL, fetchImpl });
      expect(response.status).toBe(200);
      expect(response.headers.get("set-cookie")).toBeNull();
    }
    expect(siteverify).toHaveLength(0);
    expect(gemini).toHaveLength(3);
  });

  it("skips siteverify even when a request carries both a valid pass and a token", async () => {
    const { pass } = await firstPass();
    const { fetchImpl, siteverify, gemini } = cloudflareAndGemini();
    const response = await handleConsult(postWithPass({ result, messages: [], turnstileToken: "t" }, pass), {
      env: VERCEL,
      fetchImpl,
    });
    expect(response.status).toBe(200);
    expect(siteverify).toHaveLength(0);
    expect(gemini).toHaveLength(1);
  });

  it("still counts every message against the per-IP limit", async () => {
    const { pass } = await firstPass();
    const { fetchImpl, gemini } = cloudflareAndGemini();
    const ask = () => handleConsult(postWithPass({ result, messages: [] }, pass), { env: VERCEL, fetchImpl });
    for (let i = 0; i < 7; i += 1) {
      expect((await ask()).status).toBe(200);
    }
    const ninth = await ask();
    expect(ninth.status).toBe(429);
    expect(await ninth.json()).toEqual({ ok: false, reason: "limited", message: CONSULT_COPY.limited });
    expect(gemini).toHaveLength(7);
  });

  const rejected: [string, () => Promise<string>][] = [
    ["expired", async () => signPass({ ...claims, exp: NOW - 1 })],
    ["signed for another app", async () => signPass(claims, "taishoku:consult-pass:v1")],
    ["signed with another secret", async () => signPass(claims, "nisa:consult-pass:v1", FAIL_SECRET)],
    ["a future version", async () => signPass({ ...claims, v: 2 })],
    ["missing its nonce", async () => signPass({ v: 1, exp: NOW + 1800, ip: "198.51.100.7" })],
    ["bound to another IP", async () => signPass({ ...claims, ip: "198.51.100.8" })],
    ["missing its IP", async () => signPass({ v: 1, exp: NOW + 1800, n: claims.n })],
    [
      "tampered",
      async () => {
        const [, signature] = (await signPass(claims)).split(".");
        return `${base64url(encoder.encode(JSON.stringify({ ...claims, exp: NOW + 86_400 })))}.${signature}`;
      },
    ],
    ["not two parts", async () => `${await signPass(claims)}.extra`],
    ["not base64url", async () => "e30=.e30="],
    ["empty", async () => ""],
  ];

  it.each(rejected)("falls back to Turnstile when the pass is %s", async (_name, make) => {
    const upstash = fakeUpstash();
    const pass = await make();
    const { fetchImpl, siteverify, gemini } = cloudflareAndGemini();
    const bare = await handleConsult(postWithPass({ result, messages: [] }, pass), { env: VERCEL, fetchImpl });
    expect(bare.status).toBe(403);
    expect(await bare.json()).toEqual({ ok: false, reason: "turnstile_required" });
    expect(upstash.keys).toEqual([]);
    expect(gemini).toHaveLength(0);
    const retried = await handleConsult(postWithPass({ result, messages: [], turnstileToken: "token-2" }, pass), {
      env: VERCEL,
      fetchImpl,
    });
    expect(retried.status).toBe(200);
    expect(siteverify.map((form) => form.get("response"))).toEqual(["token-2"]);
    expect(passFrom(retried)).not.toBe(pass);
  });

  it("refuses a pass replayed from another IP and accepts it from the same IPv6 /64", async () => {
    const upstash = fakeUpstash();
    const cloud = cloudflareAndGemini();
    const first = await handleConsult(post({ result, messages: [], turnstileToken: "token-1" }, "2001:db8:1:2::1"), {
      env: VERCEL,
      fetchImpl: cloud.fetchImpl,
    });
    const pass = passFrom(first);
    const ask = (ip: string) =>
      handleConsult(postWithPass({ result, messages: [] }, pass, ip), { env: VERCEL, fetchImpl: cloud.fetchImpl });
    expect((await ask("2001:db8:1:2::99")).status).toBe(200);
    const replayed = await ask("203.0.113.50");
    expect(replayed.status).toBe(403);
    expect(await replayed.json()).toEqual({ ok: false, reason: "turnstile_required" });
    expect((await ask("2001:db8:1:3::1")).status).toBe(403);
    expect(cloud.siteverify).toHaveLength(1);
    expect(cloud.gemini).toHaveLength(2);
    expect(upstash.keys.some((key) => key.includes("203.0.113.50"))).toBe(false);
  });

  it("stops accepting the pass 30 minutes after it was issued", async () => {
    const { pass } = await firstPass();
    const { fetchImpl } = cloudflareAndGemini();
    vi.setSystemTime(new Date("2026-12-16T03:29:59Z"));
    expect((await handleConsult(postWithPass({ result, messages: [] }, pass), { env: VERCEL, fetchImpl })).status).toBe(
      200,
    );
    vi.setSystemTime(new Date("2026-12-16T03:30:00Z"));
    const expired = await handleConsult(postWithPass({ result, messages: [] }, pass), { env: VERCEL, fetchImpl });
    expect(expired.status).toBe(403);
    expect(await expired.json()).toEqual({ ok: false, reason: "turnstile_required" });
  });

  it("does not issue a pass when Turnstile fails", async () => {
    const { fetchImpl } = cloudflareAndGemini();
    const response = await handleConsult(post({ result, messages: [], turnstileToken: "token" }), {
      env: { ...VERCEL, TURNSTILE_SECRET_KEY: FAIL_SECRET },
      fetchImpl,
    });
    expect(response.status).toBe(403);
    expect(response.headers.get("set-cookie")).toBeNull();
  });
});

describe("consult guard in local dev", () => {
  it("skips Turnstile and Upstash only when the caller says it is unguarded", async () => {
    const { fetchImpl, siteverify, gemini } = cloudflareAndGemini();
    const response = await handleConsult(post({ result, messages: [] }), {
      env: { ...VERTEX_TEST_ENV },
      fetchImpl,
      unguarded: true,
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
