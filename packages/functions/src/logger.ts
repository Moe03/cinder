// firebase-functions/logger: structured JSON lines, one per entry, in the Cloud Logging shape
// ({"severity": "INFO", "message": "...", ...fields}). INFO and below go to stdout, WARNING and above to stderr.

import { format } from "node:util";

export type LogSeverity = "DEBUG" | "INFO" | "NOTICE" | "WARNING" | "ERROR" | "CRITICAL" | "ALERT" | "EMERGENCY";

export interface LogEntry {
  severity: LogSeverity;
  message?: string;
  [key: string]: unknown;
}

const LOUD = new Set<LogSeverity>(["WARNING", "ERROR", "CRITICAL", "ALERT", "EMERGENCY"]);

/** JSON of an entry. Only a real cycle becomes "[Circular]": the same object twice is written twice. */
function safeStringify(v: unknown): string {
  const above: unknown[] = [];
  return JSON.stringify(v, function (this: unknown, _k, val) {
    if (typeof val === "bigint") return val.toString();
    if (val instanceof Error) return { name: val.name, message: val.message, stack: val.stack };
    if (val && typeof val === "object") {
      // `this` is the object that holds val: whatever was entered after it is finished.
      while (above.length && above.at(-1) !== this) above.pop();
      if (above.includes(val)) return "[Circular]";
      above.push(val);
    }
    return val;
  });
}

/** Writes one entry as is. */
export function write(entry: LogEntry): void {
  const line = safeStringify(entry) + "\n";
  if (LOUD.has(entry.severity)) process.stderr.write(line);
  else process.stdout.write(line);
}

function entryFrom(severity: LogSeverity, args: unknown[]): LogEntry {
  // A trailing plain object becomes structured fields, as firebase-functions does.
  const last = args[args.length - 1];
  let fields: Record<string, unknown> = {};
  if (last && typeof last === "object" && (last as object).constructor === Object) {
    fields = last as Record<string, unknown>;
    args = args.slice(0, -1);
  }
  const message = format(...(args as [any, ...any[]]));
  // No text: the object's own `message`, if it has one, stays.
  return { ...fields, severity, ...(message ? { message } : {}) };
}

export function debug(...args: unknown[]): void {
  write(entryFrom("DEBUG", args));
}
export function log(...args: unknown[]): void {
  write(entryFrom("INFO", args));
}
export function info(...args: unknown[]): void {
  write(entryFrom("INFO", args));
}
export function warn(...args: unknown[]): void {
  write(entryFrom("WARNING", args));
}
export function error(...args: unknown[]): void {
  write(entryFrom("ERROR", args));
}
