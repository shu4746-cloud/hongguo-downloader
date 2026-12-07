import path from "node:path";
import { fileURLToPath } from "node:url";

export const BASE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = path.resolve(process.env.HG_DATA_DIR || BASE_DIR);
export const CACHE_DIR = path.join(DATA_DIR, "out", "cache");

export function safeTitle(value) {
  let name = String(value || "未命名").replace(/[\x00-\x1f\\/:*?"<>|]/g, "_").replace(/[. ]+$/g, "").trim();
  if (!name || name === "." || name === "..") name = "未命名";
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name)) name = "_" + name;
  return name.slice(0, 100);
}
