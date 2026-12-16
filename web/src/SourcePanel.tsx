import { useEffect, useRef, useState } from "react";
import { api, type Doc, type DocMeta } from "./api";

export interface SourceTarget {
  docId: string;
  start: number;
  end: number;
  label?: string;
}

/** 右侧原文面板：打开文档原文并高亮引用片段，客服可以自己核对 */
export function SourcePanel({
  target,
  docs,
  onOpen,
  onClose,
}: {
  target: SourceTarget | null;
  docs: DocMeta[];
  onOpen: (t: SourceTarget) => void;
  onClose: () => void;
}) {
  const [doc, setDoc] = useState<Doc | null>(null);
  const [error, setError] = useState<string | null>(null);
  const markRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!target) return;
    setError(null);
    if (doc?.id === target.docId) return;
    setDoc(null);
    api.doc(target.docId).then(setDoc).catch((e: Error) => setError(e.message));
  }, [target?.docId]);

  useEffect(() => {
    markRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [doc, target?.start, target?.end]);

  if (!target) {
    return (
      <aside className="panel">
        <div className="panel-head">
          <strong>知识库目录</strong>
          <span className="muted">{docs.length} 篇</span>
        </div>
        <ul className="doc-list">
          {docs.map((d) => (
            <li key={d.id}>
              <button className="link" onClick={() => onOpen({ docId: d.id, start: 0, end: 0 })}>
                <span className={`tag tag-${d.category}`}>{d.category}</span>
                {d.title}
              </button>
              <span className="muted small">更新于 {d.updatedAt}</span>
            </li>
          ))}
        </ul>
      </aside>
    );
  }

  const hasMark = doc && target.end > target.start;
  return (
    <aside className="panel">
      <div className="panel-head">
        <div>
          <strong>{doc?.title ?? "加载中…"}</strong>
          {doc && <span className="muted small"> · {doc.category} · 更新于 {doc.updatedAt}</span>}
          {target.label && <div className="panel-label">{target.label}</div>}
        </div>
        <button className="icon" onClick={onClose} title="关闭（Esc）">×</button>
      </div>
      {error && <div className="error">{error}</div>}
      {doc && (
        <pre className="doc-text">
          {hasMark ? (
            <>
              {doc.text.slice(0, target.start)}
              <mark ref={markRef}>{doc.text.slice(target.start, target.end)}</mark>
              {doc.text.slice(target.end)}
            </>
          ) : (
            doc.text
          )}
        </pre>
      )}
    </aside>
  );
}
