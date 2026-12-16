import { useState } from "react";
import { api, type AskResult, type Citation } from "./api";
import type { SourceTarget } from "./SourcePanel";

const DOWN_REASONS = ["答案错误", "引用和答案对不上", "答非所问", "知识库有但没答出来"];

const REFUSAL_REASON: Record<string, string> = {
  out_of_scope: "问题与产品无关",
  retrieval_gate: "检索不到相关内容",
  passage_gate: "检索到的资料都不能回答问题",
  answer_gate: "回答没有答到问题的点上",
  model_insufficient: "资料不足以回答",
  verification_failed: "引用校验未通过",
  generation_error: "生成失败",
};

const STATUS_TEXT: Record<AskResult["status"], string> = {
  answered: "有出处",
  partial: "部分回答：没有依据的内容已删除",
  refused: "不知道",
};

function sourcePath(c: { docTitle: string; headings: string[] }) {
  return [c.docTitle, ...c.headings.slice(1)].join(" › ");
}

export function AnswerCard({
  question,
  result,
  onOpenSource,
  active,
}: {
  question: string;
  result: AskResult;
  onOpenSource: (t: SourceTarget) => void;
  active: SourceTarget | null;
}) {
  const [copied, setCopied] = useState<string | null>(null);
  const [rated, setRated] = useState<"up" | "down" | null>(null);
  const [askReason, setAskReason] = useState(false);
  const [gapSent, setGapSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const byN = new Map(result.citations.map((c) => [c.n, c]));
  const plain = result.sentences.map((s) => s.text).join("");
  const withSources =
    plain + "\n\n" + result.citations.map((c) => `[${c.n}] ${sourcePath(c)}：${c.quote}`).join("\n");

  const copy = async (text: string, key: string) => {
    await navigator.clipboard.writeText(text);
    setCopied(key);
    setTimeout(() => setCopied(null), 1500);
  };

  const open = (c: Citation) =>
    onOpenSource({ docId: c.docId, start: c.start, end: c.end, label: `引用 [${c.n}] · ${sourcePath(c)}` });

  const rate = async (rating: "up" | "down", reason?: string) => {
    try {
      await api.feedback({ traceId: result.traceId, question, rating, reason });
      setRated(rating);
      setAskReason(false);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const sendGap = async () => {
    try {
      await api.gap({ traceId: result.traceId, question });
      setGapSent(true);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <section className={`card status-${result.status}`}>
      <div className="card-head">
        <span className={`badge badge-${result.status}`}>{STATUS_TEXT[result.status]}</span>
        <span className="muted small">
          {result.mode === "llm" ? "大模型生成 · 已逐句校验引用" : result.mode === "judge" ? "判断模型摘录原文" : "离线模式 · 直接摘录原文"}
        </span>
      </div>

      {result.status === "refused" ? (
        <>
          <p className="refusal">{result.refusal}</p>
          {result.related.length > 0 && (
            <div className="related">
              <div className="muted small">以下内容可能相关，但不足以回答，请自行判断：</div>
              {result.related.map((r) => (
                <button
                  key={`${r.docId}-${r.start}`}
                  className="related-item"
                  onClick={() => onOpenSource({ docId: r.docId, start: r.start, end: r.end, label: `可能相关 · ${sourcePath(r)}` })}
                >
                  <strong>{sourcePath(r)}</strong>
                  <span className="muted">{r.preview}…</span>
                </button>
              ))}
            </div>
          )}
          <div className="actions">
            <button onClick={sendGap} disabled={gapSent}>
              {gapSent ? "已提交知识缺口" : "提交知识缺口"}
            </button>
            {!rated && <button className="ghost" onClick={() => rate("down", "知识库有但没答出来")}>知识库里其实有</button>}
          </div>
        </>
      ) : (
        <>
          <p className="answer">
            {result.sentences.map((s, i) => (
              <span key={i}>
                {s.text}
                {s.citationNs.map((n) => {
                  const c = byN.get(n)!;
                  return (
                    <button
                      key={n}
                      className={`cite ${active?.docId === c.docId && active.start === c.start ? "active" : ""}`}
                      title={c.quote}
                      onClick={() => open(c)}
                    >
                      {n}
                    </button>
                  );
                })}
              </span>
            ))}
          </p>

          <ol className="citations">
            {result.citations.map((c) => (
              <li key={c.n}>
                <button className="link" onClick={() => open(c)}>
                  <span className="cite static">{c.n}</span>
                  <span className="muted">{sourcePath(c)}</span>
                </button>
                <blockquote>{c.quote}</blockquote>
              </li>
            ))}
          </ol>

          <div className="actions">
            <button onClick={() => copy(plain, "plain")}>{copied === "plain" ? "已复制" : "复制回复"}</button>
            <button className="ghost" onClick={() => copy(withSources, "src")}>
              {copied === "src" ? "已复制" : "复制（含出处）"}
            </button>
            <span className="spacer" />
            {rated ? (
              <span className="muted small">{rated === "up" ? "已标记有用" : "已记录问题，会进入 badcase 复盘"}</span>
            ) : askReason ? (
              DOWN_REASONS.map((r) => (
                <button key={r} className="chip" onClick={() => rate("down", r)}>{r}</button>
              ))
            ) : (
              <>
                <button className="icon" title="有用" onClick={() => rate("up")}>👍</button>
                <button className="icon" title="有问题" onClick={() => setAskReason(true)}>👎</button>
              </>
            )}
          </div>
        </>
      )}

      {error && <div className="error">{error}</div>}

      <details className="trace">
        <summary>
          执行过程 · {result.trace.reduce((s, t) => s + t.ms, 0)}ms
          {result.refusalReason && ` · 拒答原因：${REFUSAL_REASON[result.refusalReason] ?? result.refusalReason}`}
        </summary>
        {result.trace.map((t, i) => (
          <div key={i} className="trace-step">
            <div><strong>{t.name}</strong> <span className="muted">{t.ms}ms</span></div>
            <pre>{JSON.stringify(t.detail, null, 2)}</pre>
          </div>
        ))}
        <div className="muted small">traceId: {result.traceId}</div>
      </details>
    </section>
  );
}
