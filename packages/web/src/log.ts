// Firestore's setLogLevel: what this SDK writes to the console. "error" (the default) keeps warnings and errors,
// "silent" drops them, "debug" adds connection and request traces.

export type LogLevel = "debug" | "error" | "silent";

let level: LogLevel = "error";

export function setLogLevel(logLevel: LogLevel): void {
  if (logLevel !== "debug" && logLevel !== "error" && logLevel !== "silent") throw new Error(`Invalid log level: ${String(logLevel)}`);
  level = logLevel;
}

export function getLogLevel(): LogLevel {
  return level;
}

export function logDebug(...args: unknown[]): void {
  if (level === "debug") console.debug("[cinder/firestore]", ...args);
}

export function logWarn(...args: unknown[]): void {
  if (level !== "silent") console.warn("[cinder/firestore]", ...args);
}

export function logError(...args: unknown[]): void {
  if (level !== "silent") console.error("[cinder/firestore]", ...args);
}
