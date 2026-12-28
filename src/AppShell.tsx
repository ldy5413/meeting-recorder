import { t } from "./i18n";
import type { ReactNode } from "react";
import type { State } from "../shared/types";

export type Page =
  "library" | "ambient" | "meeting" | "tracking" | "ask" | "settings";
export function Icon({ name }: { name: string }) {
  const paths: Record<string, string> = {
    star: "m12 3 2.8 5.8 6.4.9-4.6 4.5 1.1 6.3-5.7-3-5.7 3 1.1-6.3-4.6-4.5 6.4-.9z",
    layers: "m12 3 10 5-10 5L2 8z M2 12l10 5 10-5 M2 16l10 5 10-5",
    copy: "M9 8h11v13H9z M5 16H4V3h11v2",
    palette:
      "M12 3a9 9 0 1 0 0 18h1a2 2 0 0 0 1.5-3.4A2.5 2.5 0 0 1 16.4 13.5H18a3 3 0 0 0 3-3C21 6.2 17 3 12 3z M7 12h.5 M10 8h.5 M15 8h.5",
    wave: "M3 10v4 M7.5 6v12 M12 3v18 M16.5 7v10 M21 10v4",
    note: "M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z M14 3v6h6 M8 13h8 M8 17h5",
    library: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
    project:
      "M3 7V6a2 2 0 0 1 2-2h5l2.5 3H20a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M3 10h19",
    check: "M21 12a9 9 0 1 1-5-8 M9 11l3 3 9-10",
    ask: "M10 3H6a3 3 0 0 0-3 3v15l5-4h10a3 3 0 0 0 3-3v-2 M17 2q0 5 5 5-5 0-5 5 0-5-5-5 5 0 5-5Z M7 12h4",
    mic: "M9 6a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0z M5 10v1a7 7 0 0 0 14 0v-1 M12 18v4 M9 22h6",
    language:
      "M3 5h12 M9 3v2 M5 9l6 6 M13 5c-1 7-5 10-10 12 M12 21l5-12 5 12 M14 17h6",
    video: "M3 6h12v12H3z M15 10l6-4v12l-6-4",
    trash: "M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7 M14 10v7",
    clock: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M12 7v5l3 2",
    shield: "M12 2 4 5v6q0 7 8 11 8-4 8-11V5z M9 12l2 2 4-4",
    chevron: "m9 6 6 6-6 6",
    workspace:
      "M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z M9 4v16",
    search: "M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14 M15 15l6 6",
    settings: "M4 7h16 M4 17h16 M8 4v6 M16 14v6",
    template: "M3 3h18v18H3z M3 8h18 M9 8v13",
    database:
      "M4 6c0-4 16-4 16 0s-16 4-16 0v12c0 4 16 4 16 0V6 M4 12c0 4 16 4 16 0",
    arrow: "M4 12h16 m-6-6 6 6-6 6",
    upload: "M12 16V3 m-5 5 5-5 5 5 M4 14v7h16v-7",
    plus: "M12 4v16 M4 12h16",
    menu: "M3 6h18 M3 12h18 M3 18h18",
  };
  return (
    <svg
      className="icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name] ?? paths.note} />
    </svg>
  );
}

export function Sidebar({
  state,
  page,
  project,
  navigate,
  chooseProject,
  create,
  open,
  expanded,
  closeMenu,
}: {
  state: State;
  page: Page;
  project: string;
  navigate: (page: Page) => void;
  chooseProject: (id: string) => void;
  create: () => void;
  open: (modal: string) => void;
  expanded: boolean;
  closeMenu: () => void;
}) {
  return (
    <aside className={`sidebar ${expanded ? "mobile-open" : ""}`}>
      <button
        className="mobile-close icon-btn"
        aria-label={t("关闭导航")}
        onClick={closeMenu}
      >
        ×
      </button>
      <button className="brand" onClick={() => navigate("library")}>
        <img className="brand-mark" src="./app-icon.png" alt="" />
        {t("会议手记")}
      </button>
      <button className="primary new" onClick={create}>
        {t("＋ 新建会议")}
      </button>
      <nav className="nav-group" aria-label={t("主要导航")}>
        <div className="nav-label">{t("个人工作区")}</div>
        <button
          className={`nav-item ${page === "library" && !project ? "active" : ""}`}
          aria-current={page === "library" && !project ? "page" : undefined}
          onClick={() => chooseProject("")}
        >
          <Icon name="library" />
          {t("会议库")}
          <span className="count num">{state.meetings.length}</span>
        </button>
        <button
          className={`nav-item ${page === "ambient" ? "active" : ""}`}
          aria-current={page === "ambient" ? "page" : undefined}
          onClick={() => navigate("ambient")}
        >
          <Icon name="clock" />
          {t("全天工作台")}
        </button>
        <button
          className={`nav-item ${page === "tracking" && !project ? "active" : ""}`}
          aria-current={page === "tracking" && !project ? "page" : undefined}
          onClick={() => navigate("tracking")}
        >
          <Icon name="layers" />
          {t("项目记忆")}
        </button>
        <button
          className={`nav-item ${page === "ask" ? "active" : ""}`}
          aria-current={page === "ask" ? "page" : undefined}
          onClick={() => navigate("ask")}
        >
          <Icon name="ask" />
          {t("有据问答")}
        </button>
      </nav>
      <nav className="nav-group project-nav" aria-label={t("项目")}>
        <div className="nav-label">{t("项目")}</div>
        {state.projects.map((p) => (
          <button
            key={p.id}
            className={`nav-item ${(page === "library" || page === "tracking") && project === p.id ? "active" : ""}`}
            onClick={() => chooseProject(p.id)}
            title={p.name}
          >
            <Icon name="project" />
            <span className="nav-name">{p.name}</span>
          </button>
        ))}
        <button
          className={`nav-item ${page === "library" && project === "unassigned" ? "active" : ""}`}
          onClick={() => chooseProject("unassigned")}
        >
          <Icon name="note" />
          {t("未归入项目")}
        </button>
        <button className="nav-item" onClick={() => open("project")}>
          <Icon name="plus" />
          {t("新建项目")}
        </button>
      </nav>
      <div className="sidebar-bottom">
        <button className="nav-item" onClick={() => open("templates")}>
          <Icon name="template" />
          {t("分析模板")}
        </button>
        <button
          className="nav-item project-default-link"
          onClick={() => open("defaults")}
        >
          <Icon name="settings" />
          {t("项目默认设置")}
        </button>
        <button
          className={`nav-item ${page === "settings" ? "active" : ""}`}
          aria-label={t("服务与备份")}
          onClick={() => navigate("settings")}
        >
          <Icon name="database" />
          {t("设置与备份")}
        </button>
        <div className="profile">
          <span className="avatar">{t("我")}</span>
          <div>
            <strong>{t("个人空间")}</strong>
            <small>{t("本地会议库 · 数据保存在本机")}</small>
          </div>
        </div>
      </div>
    </aside>
  );
}

export function WorkspaceHeader({
  page,
  menu,
  search,
  appearance,
  query,
  setQuery,
  expanded,
  version,
}: {
  page: Page;
  menu: () => void;
  search: () => void;
  appearance: () => void;
  query: string;
  setQuery: (s: string) => void;
  expanded: boolean;
  version?: string;
}) {
  const names: Record<Page, string> = {
    library: t("会议库"),
    meeting: t("会议详情"),
    tracking: t("项目记忆"),
    ask: t("有据问答"),
    ambient: t("全天工作台"),
    settings: t("设置"),
  };
  return (
    <header className="topbar">
      <div className="breadcrumbs">
        <button
          className="icon-btn mobile-nav"
          aria-label={t("打开导航")}
          aria-expanded={expanded}
          onClick={menu}
        >
          <Icon name="menu" />
        </button>
        <span className="crumb-project">
          <Icon name="workspace" />
          {t("个人工作区")}
          <Icon name="chevron" />
        </span>
        <strong>{names[page]}</strong>
      </div>
      <div className="topbar-end">
        <span className="local-label row">
          <Icon name="shield" />
          {t("本地优先")}
        </span>
        {page === "library" ? (
          <div className="search-field">
            <Icon name="search" />
            <input
              type="search"
              id="library-search"
              aria-label={t("搜索会议")}
              placeholder={t("搜索会议名称")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {!query && <kbd>Ctrl K</kbd>}
          </div>
        ) : (
          <button
            className="icon-btn"
            aria-label={t("搜索会议 Ctrl K")}
            onClick={search}
          >
            <Icon name="search" />
          </button>
        )}
        <button
          className="icon-btn theme-shortcut"
          aria-label={t("切换主题")}
          title={t("切换主题")}
          onClick={appearance}
        >
          <Icon name="palette" />
        </button>
        <details
          className="about-menu"
          onKeyDown={(event) => {
            if (event.key === "Escape") event.currentTarget.open = false;
          }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget))
              event.currentTarget.open = false;
          }}
        >
          <summary>{t("关于")}</summary>
          <div className="about-content">
            <div className="about-brand">
              <img src="./app-icon.png" alt="" width="40" height="40" />
              <strong>{t("会议手记")}</strong>
            </div>
            <p className="app-version">
              {t("版本")} {version ? `v${version}` : t("版本未知")}
            </p>
            <p>{t("录制会议、提炼纪要，按依据追溯结论。")}</p>
          </div>
        </details>
      </div>
    </header>
  );
}

export function PageHeading({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children?: ReactNode;
}) {
  return (
    <header className="page-heading">
      <div>
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      {children && <div className="heading-actions">{children}</div>}
    </header>
  );
}
