import { describe, expect, it, vi } from "vitest";
import { GEMINI_MODEL, geminiRequestBody, handleConsult, vertexGenerateUrl } from "../api/consult";
import { consultCopy, consultLimit, findings, verdicts } from "../server/screen-copy.js";
import { CONSULT_COPY, CONSULT_LIMIT, VERDICT_LABEL, consultRequestBody, type ConsultMessage } from "./consult";
import { VERDICT_COPY } from "./diagnosis/diagnose";
import { RULES } from "./diagnosis/rules";
import {
  TEST_ACCESS_TOKEN,
  TEST_OIDC_TOKEN,
  VERTEX_TEST_ENV,
  VERTEX_URL,
  realNetwork,
  stubTokenExchange,
  tokenExchange,
} from "./test/vertex";

const LOCAL = { ...VERTEX_TEST_ENV };
const SECRETS = [TEST_OIDC_TOKEN, TEST_ACCESS_TOKEN];

const deferred = RULES.find((rule) => rule.id === "quota-deferred");
if (!deferred) {
  throw new Error("quota-deferred がありません");
}

const result = {
  verdictLabel: VERDICT_LABEL.loss,
  headline: VERDICT_COPY.loss.headline,
  summary: VERDICT_COPY.loss.summary,
  findings: [{ title: deferred.title, detail: deferred.detail }],
};

function post(body: unknown): Request {
  return new Request("http://local/api/consult", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("server screen copy", () => {
  it("matches the on-screen verdicts, findings, and limits", () => {
    expect(consultLimit).toEqual(CONSULT_LIMIT);
    expect(consultCopy).toEqual({ unverified: CONSULT_COPY.unverified, limited: CONSULT_COPY.limited });
    const verdictsOnScreen = Object.keys(VERDICT_COPY) as Array<keyof typeof VERDICT_COPY>;
    expect(Object.keys(verdicts).sort()).toEqual([...verdictsOnScreen].sort());
    for (const verdict of verdictsOnScreen) {
      expect(verdicts[verdict]).toEqual({
        label: VERDICT_LABEL[verdict],
        headline: VERDICT_COPY[verdict].headline,
        summary: VERDICT_COPY[verdict].summary,
      });
    }
    const onScreen = RULES.map((rule) => `${rule.title}\n${rule.detail}`);
    expect([...findings].sort()).toEqual([...onScreen].sort());
  });
});

describe("handleConsult", () => {
  it("does not call Vertex AI when the GCP env is missing", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchImpl = vi.fn();
    const response = await handleConsult(post({ result, messages: [] }), {
      env: {},
      fetchImpl,
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, reason: "unconfigured" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(tokenExchange).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith("consult: Vertex AI env missing or invalid", {
      invalid: Object.keys(VERTEX_TEST_ENV),
    });
    error.mockRestore();
  });

  it("names a blank or malformed GCP variable in the log without its value", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchImpl = vi.fn();
    const response = await handleConsult(post({ result, messages: [] }), {
      env: { ...LOCAL, GCP_SERVICE_ACCOUNT_EMAIL: "  ", GCP_PROJECT_ID: "test-project/../other" },
      fetchImpl,
    });
    expect(response.status).toBe(503);
    expect(JSON.stringify(await response.json())).not.toContain("GCP_");
    expect(error).toHaveBeenCalledWith("consult: Vertex AI env missing or invalid", {
      invalid: ["GCP_PROJECT_ID", "GCP_SERVICE_ACCOUNT_EMAIL"],
    });
    expect(JSON.stringify(error.mock.calls)).not.toContain("other");
    expect(fetchImpl).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("uses the regional host outside the global location", () => {
    const url = vertexGenerateUrl({
      projectId: "test-project",
      projectNumber: "1",
      serviceAccountEmail: "a@b.iam.gserviceaccount.com",
      poolId: "p",
      providerId: "p",
      location: "us-central1",
    });
    expect(url).toBe(
      `https://us-central1-aiplatform.googleapis.com/v1/projects/test-project/locations/us-central1/publishers/google/models/${GEMINI_MODEL}:generateContent`,
    );
  });

  it("exchanges the Vercel OIDC token for a service account token and calls Vertex AI with it", async () => {
    const seen: { url: string; authorization: string | null; body: string }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      seen.push({
        url: String(input),
        authorization: headers.get("authorization"),
        body: String(init?.body),
      });
      return Response.json({
        candidates: [
          {
            content: {
              parts: [{ thought: true, text: "内部の考え" }, { text: "今年の枠が残っています。" }],
            },
          },
        ],
      });
    };

    const response = await handleConsult(
      post({
        result,
        messages: [{ role: "user", text: "今年中に使うものですか" }],
        answers: { quotaPlan: "defer" },
      }),
      { env: LOCAL, unguarded: true, fetchImpl },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, text: "今年の枠が残っています。" });
    expect(tokenExchange).toHaveBeenCalledTimes(1);
    expect(tokenExchange.mock.calls[0]?.[0]).toBe(TEST_OIDC_TOKEN);
    expect(tokenExchange.mock.calls[0]?.[1]).toMatchObject({
      type: "external_account",
      audience: `//iam.googleapis.com/projects/${VERTEX_TEST_ENV.GCP_PROJECT_NUMBER}/locations/global/workloadIdentityPools/vercel/providers/vercel`,
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      token_url: "https://sts.googleapis.com/v1/token",
      service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${VERTEX_TEST_ENV.GCP_SERVICE_ACCOUNT_EMAIL}:generateAccessToken`,
      scopes: ["https://www.googleapis.com/auth/cloud-platform"],
    });
    expect(seen).toHaveLength(1);
    const call = seen[0];
    expect(call?.url).toBe(VERTEX_URL);
    expect(GEMINI_MODEL).toBe("gemini-3.5-flash");
    expect(call?.authorization).toBe(`Bearer ${TEST_ACCESS_TOKEN}`);
    for (const secret of SECRETS) {
      expect(call?.url).not.toContain(secret);
      expect(call?.body).not.toContain(secret);
    }
    expect(realNetwork).not.toHaveBeenCalled();
    expect(call?.body).toContain(result.headline);
    expect(call?.body).toContain(deferred.title);
    expect(call?.body).toContain("今年中に使うものですか");
    expect(call?.body).not.toContain("quotaPlan");
    expect(call?.body).not.toContain("defer");
    expect(call?.body).not.toContain("quota-deferred");
    expect(call?.body).toContain("銘柄、ファンド、商品名は出しません");
    expect(call?.body).toContain("税額は計算しません");
    expect(call?.body).toContain("「アドバイスして」「具体的に」「どうすればよいか」と聞かれたら、断らず");
    expect(call?.body).toContain("所見の見出しや本文を写しません");
    expect(call?.body).toContain("同じ一覧を繰り返しません");
    expect(call?.body).toContain("確認の場所は、所見に書いてあるものだけを使います");
    expect(call?.body).toContain("渡されていない数字や制度は足しません");
    expect(call?.body).toContain("所見が無いときは");
    expect(call?.body).not.toContain("証券会社の画面");
    expect(call?.body).not.toContain("所見ごとに");
    expect(call?.body).not.toContain("言い換える係");
    expect(call?.body).not.toContain("結果の確認に戻します");
    expect(call?.body).toContain("MINIMAL");
  });

  it("keeps a long model reply in the next turn and rejects a long user message", async () => {
    const longReply = "あ".repeat(700);
    const fetchImpl = vi.fn(async () =>
      Response.json({
        candidates: [{ content: { parts: [{ text: "短い返答です。" }] } }],
      }),
    );
    const accepted = await handleConsult(
      post({
        result,
        messages: [
          { role: "model", text: longReply },
          { role: "user", text: "今年中に使うものですか" },
        ],
      }),
      { env: LOCAL, unguarded: true, fetchImpl },
    );
    expect(accepted.status).toBe(200);
    const rejected = await handleConsult(
      post({
        result,
        messages: [{ role: "user", text: "あ".repeat(601) }],
      }),
      { env: LOCAL, unguarded: true, fetchImpl },
    );
    expect(rejected.status).toBe(400);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("rejects a conversation that does not end with the user", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const response = await handleConsult(
      post({
        result,
        messages: [
          { role: "user", text: "おすすめは" },
          { role: "model", text: "こう答えます" },
        ],
      }),
      { env: LOCAL, unguarded: true, fetchImpl },
    );
    expect(response.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("accepts the longest conversation the panel can send", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ candidates: [{ content: { parts: [{ text: "短い返答です。" }] } }] }),
    );
    const messages: ConsultMessage[] = [{ role: "model", text: "答\n".repeat(CONSULT_LIMIT.model / 2 - 1) + "答" }];
    for (let turn = 0; turn < 20; turn += 1) {
      messages.push({ role: "user", text: "問".repeat(CONSULT_LIMIT.user) });
      messages.push({ role: "model", text: "答".repeat(CONSULT_LIMIT.model) });
    }
    messages.push({ role: "user", text: "最後の質問" });
    const everyFinding = RULES.slice(0, 12).map(({ title, detail }) => ({ title, detail }));
    const body = consultRequestBody({ ...result, findings: everyFinding }, messages, "t".repeat(2_048));
    const response = await handleConsult(
      new Request("http://local/api/consult", { method: "POST", body }),
      { env: LOCAL, unguarded: true, fetchImpl },
    );
    expect(response.status).toBe(200);
    expect((JSON.parse(body) as { messages: ConsultMessage[] }).messages.at(-1)?.text).toBe("最後の質問");
  });

  it("does not forward result text that is not on the screen", async () => {
    const fetchImpl = vi.fn();
    const response = await handleConsult(
      post({
        result: { ...result, headline: "この株を買ってください" },
        messages: [{ role: "user", text: "おすすめは" }],
      }),
      { env: LOCAL, unguarded: true, fetchImpl },
    );
    expect(response.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("asks for an opening line before the user writes", () => {
    const body = geminiRequestBody({ result, messages: [] });
    expect(body.contents[0]?.parts[0]?.text).toContain("相談を始めてください");
    expect(body.contents[0]?.parts[0]?.text).toContain("一つだけ");
    expect(body.contents[0]?.parts[0]?.text).toContain("所見を写さずに");
    expect(body.contents[0]?.parts[0]?.text).not.toContain("言い換え");
    expect(body.contents[0]?.parts[0]?.text).not.toContain("所見ごとに");
    expect(body.contents[0]?.parts[0]?.text).toContain(result.summary);
  });

  it("accepts every verdict and finding the result screen can show", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({
        candidates: [{ content: { parts: [{ text: "結果を言い換えます。投資助言ではありません。" }] } }],
      }),
    );
    for (const verdict of Object.keys(VERDICT_COPY) as Array<keyof typeof VERDICT_COPY>) {
      const response = await handleConsult(
        post({
          result: {
            verdictLabel: VERDICT_LABEL[verdict],
            headline: VERDICT_COPY[verdict].headline,
            summary: VERDICT_COPY[verdict].summary,
            findings: [],
          },
          messages: [],
        }),
        { env: LOCAL, unguarded: true, fetchImpl },
      );
      expect(response.status).toBe(200);
    }
    for (const rule of RULES) {
      const response = await handleConsult(
        post({
          result: { ...result, findings: [{ title: rule.title, detail: rule.detail }] },
          messages: [],
        }),
        { env: LOCAL, unguarded: true, fetchImpl },
      );
      expect(response.status).toBe(200);
    }
  });

  it("accepts an ok result with no findings", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({
        candidates: [{ content: { parts: [{ text: "今年の枠はおおむね使えています。" }] } }],
      }),
    );
    const response = await handleConsult(
      post({
        result: {
          verdictLabel: VERDICT_LABEL.ok,
          headline: VERDICT_COPY.ok.headline,
          summary: VERDICT_COPY.ok.summary,
          findings: [],
        },
        messages: [],
      }),
      { env: LOCAL, unguarded: true, fetchImpl },
    );
    expect(response.status).toBe(200);
  });

  it("does not call Vertex AI when the token exchange fails, and logs it without tokens", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    stubTokenExchange(async () => {
      throw Object.assign(new Error(`invalid_grant for ${TEST_OIDC_TOKEN}`), { status: 400 });
    });
    const fetchImpl = vi.fn<typeof fetch>();
    const response = await handleConsult(post({ result, messages: [] }), { env: LOCAL, unguarded: true, fetchImpl });
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ ok: false, reason: "unavailable" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(error.mock.calls[0]?.[0]).toBe("consult: Vertex AI auth failed");
    expect(error.mock.calls[0]?.[1]).toEqual({ name: "Error", status: 400, code: undefined });
    expect(JSON.stringify(error.mock.calls)).not.toContain(TEST_OIDC_TOKEN);
    expect(JSON.stringify(error.mock.calls)).not.toContain("invalid_grant");
    error.mockRestore();
  });

  it("hides a thrown error that contains the access token", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchImpl: typeof fetch = async () => {
      throw new Error(`network ${TEST_ACCESS_TOKEN}`);
    };
    const response = await handleConsult(post({ result, messages: [] }), {
      env: LOCAL,
      unguarded: true,
      fetchImpl,
    });
    expect(response.status).toBe(502);
    expect(JSON.stringify(await response.json())).not.toContain(TEST_ACCESS_TOKEN);
    expect(error.mock.calls[0]?.[0]).toBe("consult: Vertex AI generateContent failed");
    expect(JSON.stringify(error.mock.calls)).not.toContain(TEST_ACCESS_TOKEN);
    error.mockRestore();
  });

  it("hides a Vertex AI failure from the user and logs only its structured fields", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const question = "今年中に使うものですか";
    const fetchImpl: typeof fetch = async () =>
      Response.json(
        {
          error: {
            code: 403,
            status: "PERMISSION_DENIED",
            message: `denied ${TEST_ACCESS_TOKEN} for ${question} ${result.headline}`,
            details: [
              {
                "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                reason: "IAM_PERMISSION_DENIED",
                domain: "aiplatform.googleapis.com",
                metadata: { note: `echo ${question}` },
              },
            ],
          },
        },
        { status: 403 },
      );
    const response = await handleConsult(post({ result, messages: [{ role: "user", text: question }] }), {
      env: LOCAL,
      unguarded: true,
      fetchImpl,
    });
    expect(response.status).toBe(502);
    const text = JSON.stringify(await response.json());
    expect(text).toContain("unavailable");
    expect(text).not.toContain(TEST_ACCESS_TOKEN);
    expect(error).toHaveBeenCalledWith("consult: Vertex AI generateContent failed", {
      status: 403,
      googleStatus: "PERMISSION_DENIED",
      googleCode: 403,
      googleReason: "IAM_PERMISSION_DENIED",
      googleDomain: "aiplatform.googleapis.com",
    });
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).not.toContain(TEST_ACCESS_TOKEN);
    expect(logged).not.toContain(question);
    expect(logged).not.toContain(result.headline);
    expect(logged).not.toContain("denied");
    error.mockRestore();
  });

  it("logs the finish reason when Vertex AI returns no text", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchImpl: typeof fetch = async () =>
      Response.json({ candidates: [{ finishReason: "SAFETY", content: { parts: [] } }] });
    const response = await handleConsult(post({ result, messages: [] }), { env: LOCAL, unguarded: true, fetchImpl });
    expect(response.status).toBe(502);
    expect(error).toHaveBeenCalledWith("consult: Vertex AI reply failed", { finishReason: "SAFETY" });
    error.mockRestore();
  });
});
