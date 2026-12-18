import { useEffect, useState } from "react";
import { localizeMessage, t } from "./i18n";

export function TitleSuggestions({
  current,
  stale,
  busy,
  generate,
  apply,
  cancel,
}: {
  current: string;
  stale: boolean;
  busy: boolean;
  generate: (previous?: string[]) => Promise<string[]>;
  apply: (title: string) => void;
  cancel: () => void;
}) {
  const [titles, setTitles] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(true);
  const [error, setError] = useState("");
  async function suggest() {
    setPending(true);
    setError("");
    try {
      const next = await generate(titles.length ? titles : undefined);
      setTitles(next);
      setDraft(next[0]);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPending(false);
    }
  }
  useEffect(() => {
    void suggest();
  }, []);
  return (
    <form
      className="title-suggestions"
      onSubmit={(e) => {
        e.preventDefault();
        if (!pending && !busy && draft.trim()) apply(draft.trim());
      }}
    >
      <h2>{t("生成会议标题")}</h2>
      <p className="muted">
        {t("当前标题")} · {current}
      </p>
      {stale && (
        <p className="warning">
          {t("此分析已过期，标题将根据所选历史版本生成。")}
        </p>
      )}
      {pending && <p role="status">{t("正在根据会议分析生成标题…")}</p>}
      {error && (
        <p role="alert" className="warning">
          {localizeMessage(error)}
        </p>
      )}
      {!!titles.length && (
        <>
          <div role="radiogroup" aria-label={t("推荐标题")}>
            {titles.map((title) => (
              <label className="checkbox" key={title}>
                <input
                  type="radio"
                  name="title"
                  checked={draft === title}
                  disabled={busy || pending}
                  onChange={() => setDraft(title)}
                />
                {title}
              </label>
            ))}
          </div>
          <label>
            {t("编辑标题")}
            <input
              required
              maxLength={300}
              value={draft}
              disabled={busy || pending}
              onChange={(e) => setDraft(e.target.value)}
            />
          </label>
        </>
      )}
      <div className="dialog-actions">
        <button type="button" disabled={busy || pending} onClick={suggest}>
          {titles.length ? t("换一批") : t("重试")}
        </button>
        <button type="button" disabled={busy} onClick={cancel}>
          {t("取消")}
        </button>
        <button className="primary" disabled={busy || pending || !draft.trim()}>
          {t("应用标题")}
        </button>
      </div>
    </form>
  );
}
