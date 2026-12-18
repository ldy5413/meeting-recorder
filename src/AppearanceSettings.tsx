import { useState } from "react";
import { readTheme, saveTheme, themes, type Theme } from "../shared/appearance";
import { t } from "./i18n";

export function AppearanceSettings() {
  const [theme, setTheme] = useState(readTheme);
  const [failed, setFailed] = useState(false);
  function select(next: Theme) {
    try {
      saveTheme(next);
      setTheme(next);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }
  return (
    <>
      <h2 id="theme-heading">{t("界面主题")}</h2>
      <p className="muted">
        {t("选择后立即应用于工作区和录制浮窗，偏好保存在本机。")}
      </p>
      <div
        className="theme-options"
        role="radiogroup"
        aria-labelledby="theme-heading"
      >
        {(Object.keys(themes) as Theme[]).map((id) => (
          <label className="theme-option" key={id}>
            <span className="theme-preview" data-theme={id} aria-hidden="true">
              <span className="theme-illustration" />
              <span className="theme-swatch" />
            </span>
            <span>{t(themes[id])}</span>
            <input
              type="radio"
              name="theme"
              value={id}
              checked={id === theme}
              onChange={() => select(id)}
            />
          </label>
        ))}
      </div>
      {failed && (
        <p role="alert" className="error-text">
          {t("无法保存主题，请检查本机存储是否可写。")}
        </p>
      )}
    </>
  );
}
