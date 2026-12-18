export const themes = {
  dusk: "暮色紫",
  forest: "松林青",
  coast: "海湾蓝",
  amber: "落日橙",
  night: "星夜",
} as const;
export type Theme = keyof typeof themes;
const key = "meeting-recorder:theme";

export function readTheme(): Theme {
  let theme: Theme = "dusk";
  try {
    const stored = localStorage.getItem(key);
    if (stored && Object.hasOwn(themes, stored)) theme = stored as Theme;
  } catch {
    // The default palette also works when browser storage is unavailable.
  }
  return theme;
}

export function applyStoredTheme() {
  document.documentElement.dataset.theme = readTheme();
}

export function saveTheme(theme: Theme) {
  if (theme === "dusk") localStorage.removeItem(key);
  else localStorage.setItem(key, theme);
  document.documentElement.dataset.theme = theme;
}
