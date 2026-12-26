import type { Diagnosis, Verdict } from "./diagnosis/types";

export const VERDICT_LABEL: Record<Verdict, string> = {
  loss: "損している",
  risky: "危うい",
  ok: "概ね良い",
};

export const CONSULT_COPY = {
  fab: "AIに相談",
  title: "AIに相談",
  close: "閉じる",
  unconfigured: "相談の準備ができていません",
  opening: "診断結果を読んでいます",
  sending: "送っています",
  failed: "相談を続けられませんでした。閉じて、もう一度開いてください。",
  unverified: "利用の確認が取れませんでした。閉じて、もう一度開いてください。",
  limited: "相談できる回数を超えました。時間をおいて、もう一度開いてください。",
  send: "送る",
  placeholder: "次に何を確認すればよいか",
  note: "この結果について、次に確認することを相談できます。投資助言ではありません。銘柄の推奨や税額の計算はしません。",
} as const;

export type ConsultFinding = {
  title: string;
  detail: string;
};

export type ConsultResult = {
  verdictLabel: string;
  headline: string;
  summary: string;
  findings: ConsultFinding[];
};

export type ConsultMessage = {
  role: "user" | "model";
  text: string;
};

export type ConsultFailure = "unconfigured" | "unavailable" | "unverified" | "turnstile_required" | "limited";

export type ConsultReply = { ok: true; text: string } | { ok: false; reason: ConsultFailure };

const FAILURES: readonly ConsultFailure[] = ["unconfigured", "unverified", "turnstile_required", "limited"];

export type ConsultThread = {
  messages: readonly ConsultMessage[];
  draft: string;
};

export const EMPTY_THREAD: ConsultThread = { messages: [], draft: "" };

export function settleConsult(
  thread: ConsultThread,
  question: string | undefined,
  reply: ConsultReply,
): ConsultThread {
  if (reply.ok) {
    const asked: ConsultMessage[] = question
      ? [...thread.messages, { role: "user", text: question }]
      : [...thread.messages];
    return { messages: [...asked, { role: "model", text: reply.text }], draft: "" };
  }
  if (reply.reason === "unconfigured") {
    return EMPTY_THREAD;
  }
  return { messages: thread.messages, draft: question ?? thread.draft };
}

export const CONSULT_LIMIT = {
  user: 600,
  model: 2_000,
  messages: 1 + 12 * 2,
  body: 32_000,
} as const;

export function consultResult(diagnosis: Diagnosis): ConsultResult {
  return {
    verdictLabel: VERDICT_LABEL[diagnosis.verdict],
    headline: diagnosis.headline,
    summary: diagnosis.summary,
    findings: diagnosis.findings.map((finding) => ({
      title: finding.title,
      detail: finding.detail,
    })),
  };
}

/** Drops the oldest messages until the request fits what the server accepts. */
export function consultRequestBody(
  result: ConsultResult,
  messages: readonly ConsultMessage[],
  turnstileToken: string | undefined,
): string {
  let sent = messages.slice(-CONSULT_LIMIT.messages);
  let body = JSON.stringify({ result, messages: sent, turnstileToken });
  while (body.length > CONSULT_LIMIT.body && sent.length > 1) {
    sent = sent.slice(1);
    body = JSON.stringify({ result, messages: sent, turnstileToken });
  }
  return body;
}

export function readConsultReply(payload: unknown): ConsultReply {
  if (typeof payload !== "object" || payload === null) {
    return { ok: false, reason: "unavailable" };
  }
  if (
    "ok" in payload &&
    payload.ok === true &&
    "text" in payload &&
    typeof payload.text === "string" &&
    payload.text.trim().length > 0
  ) {
    return { ok: true, text: payload.text.trim() };
  }
  const reason = "reason" in payload ? FAILURES.find((failure) => failure === payload.reason) : undefined;
  if (reason) {
    return { ok: false, reason };
  }
  return { ok: false, reason: "unavailable" };
}
