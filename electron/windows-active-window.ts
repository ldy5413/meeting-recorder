import { nativeRequest } from "./native-worker";

export interface ActiveWindow {
  process: string;
  title: string;
}

export function parseActiveWindow(value: unknown): ActiveWindow | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    !("process" in value) ||
    typeof value.process !== "string" ||
    !value.process.trim() ||
    !("title" in value) ||
    typeof value.title !== "string"
  )
    return undefined;
  return {
    process: value.process.trim(),
    title: value.title.split("\n", 1)[0].trim(),
  };
}

export async function readActiveWindow(): Promise<ActiveWindow | undefined> {
  if (process.platform !== "win32") return undefined;
  try {
    return parseActiveWindow(await nativeRequest("foreground"));
  } catch {
    return undefined;
  }
}
