import { writeFileSync } from "node:fs";

export function saveAmbientMarkdown(path: string, content: string) {
  writeFileSync(path, content, "utf8");
  return path;
}
