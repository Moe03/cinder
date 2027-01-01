// functions.config() (v1 runtime config), read the way the Firebase emulator does: CLOUD_RUNTIME_CONFIG holds the
// JSON (or a path to a JSON file); otherwise .runtimeconfig.json in the working directory; otherwise {}.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

let cached: Record<string, any> | null = null;

export function config(): Record<string, any> {
  if (cached) return cached;
  const raw = process.env.CLOUD_RUNTIME_CONFIG;
  let text: string | null = null;
  if (raw && raw.trim().startsWith("{")) text = raw;
  else if (raw && existsSync(raw)) text = readFileSync(raw, "utf8");
  else if (existsSync(join(process.cwd(), ".runtimeconfig.json"))) text = readFileSync(join(process.cwd(), ".runtimeconfig.json"), "utf8");
  cached = text ? (JSON.parse(text) as Record<string, any>) : {};
  return cached;
}

/** Test helper: forget the cached config. */
export function _resetConfig(): void {
  cached = null;
}
