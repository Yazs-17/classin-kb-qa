import { useEffect, useRef, useState } from "react";
import { AnswerCard } from "./AnswerCard";
import { api, type AskResult, type Category, type DocMeta, type Health } from "./api";
import { SourcePanel, type SourceTarget } from "./SourcePanel";

const CATEGORIES: (Category | null)[] = [null, "售前", "售后", "操作"];
const HISTORY_KEY = "kbqa.history";
const EXAMPLES = ["专业版的回放能保存多长时间？", "退款要扣手续费吗", "旧手机号停用了怎么换绑", "回放能自动生成文字稿吗？"];

function loadHistory(): string[] {
  try {
    return JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]");
  } catch {
    return [];
  }
}

export function App() {
  const [health, setHealth] = useState<Health | null>(null);
  const [docs, setDocs] = useState<DocMeta[]>([]);
  const [question, setQuestion] = useState("");
  const [category, setCategory] = useState<Category | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [current, setCurrent] = useState<{ question: string; result: AskResult } | null>(null);
  const [source, setSource] = useState<SourceTarget | null>(null);
  const [history, setHistory] = useState<string[]>(loadHistory);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const deepLinked = useRef(false);

  useEffect(() => {
    api.health().then(setHealth).catch(() => setError("后端服务未启动"));
    api.docs().then(setDocs).catch(() => {});
    // 支持从工单系统带问题跳转过来：/?q=客户的问题
    const q = new URLSearchParams(location.search).get("q");
    if (q && !deepLinked.current) {
      deepLinked.current = true; // 开发模式 StrictMode 会执行两次 effect，避免重复提问
      submit(q);
    }
  }, []);

  // 快捷键：/ 聚焦搜索框，Esc 关闭原文面板
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "/" && document.activeElement !== inputRef.current) {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
      if (e.key === "Escape") setSource(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const submit = async (q = question) => {
    const text = q.trim();
    if (!text || loading) return;
    setQuestion(text);
    setLoading(true);
    setError(null);
    setSource(null);
    try {
      const result = await api.ask(text, category);
      setCurrent({ question: text, result });
      const next = [text, ...history.filter((h) => h !== text)].slice(0, 8);
      setHistory(next);
      localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
      // 有引用时自动打开第一条原文，客服一眼就能核对
      const first = result.citations[0];
      if (first) setSource({ docId: first.docId, start: first.start, end: first.end, label: `引用 [1] · ${first.docTitle}` });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="layout">
      <main className="main">
        <header className="top">
          <h1>客服知识库</h1>
          {health && (
            <span className="muted small">
              {health.mode === "llm" ? `模型：${health.model}` : "离线模式（未配置模型）"} · 向量检索
              {health.vector ? "开" : "关"} · {health.docs} 篇文档
            </span>
          )}
        </header>

        <div className="search">
          <textarea
            ref={inputRef}
            rows={2}
            value={question}
            placeholder="输入客户的问题，Enter 提问，Shift+Enter 换行，按 / 随时回到这里"
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
            maxLength={300}
            autoFocus
          />
          <div className="search-bar">
            <div className="chips">
              {CATEGORIES.map((c) => (
                <button key={c ?? "all"} className={`chip ${category === c ? "on" : ""}`} onClick={() => setCategory(c)}>
                  {c ?? "全部"}
                </button>
              ))}
            </div>
            <button className="primary" onClick={() => submit()} disabled={loading || !question.trim()}>
              {loading ? "查询中…" : "提问"}
            </button>
          </div>
        </div>

        {error && <div className="error">{error}</div>}

        {current ? (
          <AnswerCard
            key={current.result.traceId}
            question={current.question}
            result={current.result}
            onOpenSource={setSource}
            active={source}
          />
        ) : (
          <section className="empty">
            <div className="muted">试试这些问题：</div>
            {EXAMPLES.map((q) => (
              <button key={q} className="chip" onClick={() => submit(q)}>{q}</button>
            ))}
          </section>
        )}

        {history.length > 0 && (
          <section className="history">
            <div className="muted small">最近查询</div>
            {history.map((h) => (
              <button key={h} className="chip" onClick={() => submit(h)}>{h}</button>
            ))}
          </section>
        )}
      </main>

      <SourcePanel target={source} docs={docs} onOpen={setSource} onClose={() => setSource(null)} />
    </div>
  );
}
