import { describe, expect, it } from "vitest";
import {
  CONSULT_COPY,
  CONSULT_LIMIT,
  EMPTY_THREAD,
  consultResult,
  readConsultReply,
  settleConsult,
} from "./consult";

describe("consultResult", () => {
  it("sends the on-screen wording and drops finding ids", () => {
    const diagnosis = {
      verdict: "loss" as const,
      headline: "今年の非課税枠を取りこぼしています",
      summary: "使い方のどこかで、今年の非課税枠を活かせていません。",
      findings: [
        {
          id: "quota-deferred" as const,
          severity: "loss" as const,
          title: "今年の枠を、来年に回す予定です",
          detail: "今年の非課税枠は、来年に繰り越せません。",
        },
      ],
    };
    const sent = consultResult(diagnosis);

    expect(sent).toEqual({
      verdictLabel: "損している",
      headline: "今年の非課税枠を取りこぼしています",
      summary: "使い方のどこかで、今年の非課税枠を活かせていません。",
      findings: [
        {
          title: "今年の枠を、来年に回す予定です",
          detail: "今年の非課税枠は、来年に繰り越せません。",
        },
      ],
    });
    expect(JSON.stringify(sent)).not.toContain("quota-deferred");
    expect(sent).not.toHaveProperty("answers");
  });

  it("uses the consult label and the unconfigured sentence", () => {
    expect(CONSULT_COPY.fab).toBe("AIに相談");
    expect(CONSULT_COPY.unconfigured).toBe("相談の準備ができていません");
    expect(CONSULT_COPY.note).toContain("投資助言ではありません");
    expect(CONSULT_LIMIT.messages).toBe(25);
    expect(CONSULT_COPY.note).toContain("銘柄の推奨や税額の計算はしません");
  });
});


describe("readConsultReply", () => {
  it("keeps the failure reasons the panel handles differently", () => {
    for (const reason of ["unconfigured", "unverified", "turnstile_required", "limited"] as const) {
      expect(readConsultReply({ ok: false, reason, message: "x" })).toEqual({ ok: false, reason });
    }
    expect(readConsultReply({ ok: false, reason: "something-else" })).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(readConsultReply({ ok: true, text: " 答え " })).toEqual({ ok: true, text: "答え" });
  });
});

describe("settleConsult", () => {
  const opened = settleConsult(EMPTY_THREAD, undefined, { ok: true, text: "まず枠の使い方を見ましょう" });
  const question = "積立の設定はどこで確認できますか";

  it("keeps a refused question as the draft and leaves the conversation as it was", () => {
    for (const reason of ["limited", "unverified", "unavailable"] as const) {
      const refused = settleConsult(opened, question, { ok: false, reason });

      expect(refused.messages).toEqual(opened.messages);
      expect(refused.draft).toBe(question);
    }
  });

  it("adds the question and the answer once a resend succeeds, and clears the draft", () => {
    const refused = settleConsult(opened, question, { ok: false, reason: "limited" });
    const answered = settleConsult(refused, refused.draft, { ok: true, text: "証券口座の積立設定です" });

    expect(answered).toEqual({
      messages: [
        { role: "model", text: "まず枠の使い方を見ましょう" },
        { role: "user", text: question },
        { role: "model", text: "証券口座の積立設定です" },
      ],
      draft: "",
    });
  });

  it("keeps an earlier draft when the opening request is refused", () => {
    const refused = settleConsult(opened, question, { ok: false, reason: "limited" });

    expect(settleConsult(refused, undefined, { ok: false, reason: "limited" }).draft).toBe(question);
  });

  it("drops the conversation when the server is not configured", () => {
    expect(settleConsult(opened, question, { ok: false, reason: "unconfigured" })).toEqual(EMPTY_THREAD);
  });
});
