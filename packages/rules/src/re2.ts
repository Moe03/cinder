// Translates the RE2 syntax Firebase rules use into an equivalent JavaScript RegExp, and rejects what RE2 rejects
// (lookaround, backreferences). Covers flags groups ((?i), (?s:...)), named groups (?P<n>), POSIX classes, \pL,
// \A, \z and \Q...\E.

import { fail } from "./values";

const POSIX: Record<string, string> = {
  alnum: "0-9A-Za-z",
  alpha: "A-Za-z",
  ascii: "\\x00-\\x7F",
  blank: "\\t ",
  cntrl: "\\x00-\\x1F\\x7F",
  digit: "0-9",
  graph: "!-~",
  lower: "a-z",
  print: " -~",
  punct: "!-\\/:-@\\[-`{-~",
  space: "\\t\\n\\v\\f\\r ",
  upper: "A-Z",
  word: "0-9A-Za-z_",
  xdigit: "0-9A-Fa-f",
};

const SYNTAX = new Set([..."^$\\.*+?()[]{}|/"]);

function escapeChar(c: string): string {
  if (SYNTAX.has(c)) return "\\" + c;
  if (/[A-Za-z0-9_\s]/.test(c) || c.codePointAt(0)! > 127) return c;
  return "\\x" + c.codePointAt(0)!.toString(16).padStart(2, "0");
}

export interface Translated {
  source: string;
  flags: string;
}

/** Returns the JS source and flags for an RE2 pattern; throws a rules error for an invalid or unsupported pattern. */
/** RE2 refuses counted repetitions above 1000 (`a{1001}`); JS has no such limit. */
function checkRepeatCounts(re: string): void {
  let inClass = false;
  for (let i = 0; i < re.length; i++) {
    const c = re[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
      continue;
    }
    if (c === "[") {
      inClass = true;
      if (re[i + 1] === "]") i++;
      continue;
    }
    if (c !== "{") continue;
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(re.slice(i));
    if (m && (Number(m[1]) > 1000 || (m[2] && Number(m[2]) > 1000))) fail("bad repetition operator: counts above 1000 are not allowed");
  }
}

export function translateRe2(re: string): Translated {
  checkRepeatCounts(re);
  let i = 0;
  let out = "";
  let flags = "";
  // Leading flags apply to the whole pattern.
  const lead = /^\(\?([imsU]+)\)/.exec(re);
  if (lead) {
    if (lead[1].includes("U")) fail("the U (ungreedy) flag is not supported");
    flags = [...new Set(lead[1])].join("");
    i = lead[0].length;
  }
  // Each open group remembers how many extra ")" its inline flags opened.
  const pending: number[] = [0];
  while (i < re.length) {
    const c = re[i];
    if (c === "\\") {
      const n = re[i + 1];
      if (n === undefined) fail("trailing backslash in regular expression");
      if (n === "Q") {
        const end = re.indexOf("\\E", i + 2);
        const lit = end < 0 ? re.slice(i + 2) : re.slice(i + 2, end);
        out += [...lit].map(escapeChar).join("");
        i = end < 0 ? re.length : end + 2;
        continue;
      }
      if (/[1-9]/.test(n)) fail("backreferences are not supported by RE2");
      if (n === "A") out += "^";
      else if (n === "z") out += "$(?![\\s\\S])";
      else if (n === "p" || n === "P") {
        if (re[i + 2] === "{") {
          const end = re.indexOf("}", i + 3);
          if (end < 0) fail("bad \\p class");
          out += `\\${n}{${re.slice(i + 3, end)}}`;
          i = end + 1;
          continue;
        }
        out += `\\${n}{${re[i + 2]}}`;
        i += 3;
        continue;
      } else if (/[dDwWsSbBnrtfv]/.test(n)) out += "\\" + n;
      else if (n === "x") {
        if (re[i + 2] === "{") {
          const end = re.indexOf("}", i + 3);
          out += `\\u{${re.slice(i + 3, end)}}`;
          i = end + 1;
          continue;
        }
        out += re.slice(i, i + 4);
        i += 4;
        continue;
      } else if (/[A-Za-z0-9]/.test(n)) fail(`invalid escape \\${n} in regular expression`);
      else out += escapeChar(n);
      i += 2;
      continue;
    }
    if (c === "[") {
      // Character class: copy, translating POSIX classes and escapes.
      let j = i + 1;
      let cls = "[";
      if (re[j] === "^") {
        cls += "^";
        j++;
      }
      if (re[j] === "]") {
        cls += "\\]";
        j++;
      }
      for (;;) {
        if (j >= re.length) fail("missing closing ] in regular expression");
        const d = re[j];
        if (d === "]") break;
        if (d === "[" && re[j + 1] === ":") {
          const end = re.indexOf(":]", j + 2);
          if (end < 0) fail("bad POSIX class");
          let name = re.slice(j + 2, end);
          const neg = name.startsWith("^");
          if (neg) name = name.slice(1);
          if (!POSIX[name]) fail(`unknown POSIX class [:${name}:]`);
          if (neg) fail("negated POSIX classes are not supported");
          cls += POSIX[name];
          j = end + 2;
          continue;
        }
        if (d === "\\") {
          const n = re[j + 1];
          if (n === "p" || n === "P") {
            if (re[j + 2] === "{") {
              const end = re.indexOf("}", j + 3);
              cls += `\\${n}{${re.slice(j + 3, end)}}`;
              j = end + 1;
            } else {
              cls += `\\${n}{${re[j + 2]}}`;
              j += 3;
            }
            continue;
          }
          if (/[dDwWsSnrtfv\\\]\[^-]/.test(n)) cls += "\\" + n;
          else if (/[A-Za-z0-9]/.test(n)) fail(`invalid escape \\${n} in character class`);
          else cls += escapeChar(n);
          j += 2;
          continue;
        }
        if (d === "[" || d === "/" || d === "|" || d === "(" || d === ")" || d === "{" || d === "}") cls += "\\" + d;
        else cls += d;
        j++;
      }
      out += cls + "]";
      i = j + 1;
      continue;
    }
    if (c === "(") {
      if (re.startsWith("(?P<", i)) {
        out += "(?<";
        i += 4;
        pending.push(0);
        continue;
      }
      if (re.startsWith("(?=", i) || re.startsWith("(?!", i) || re.startsWith("(?<=", i) || re.startsWith("(?<!", i)) {
        fail("lookaround is not supported by RE2");
      }
      const m = /^\(\?([imsU-]*)(:|\))/.exec(re.slice(i));
      if (m) {
        if (m[1].includes("U")) fail("the U (ungreedy) flag is not supported");
        const mod = m[1] ? `(?${m[1]}:` : "(?:";
        if (m[2] === ":") {
          out += mod;
          pending.push(0);
        } else {
          // (?i) in the middle: applies to the rest of the enclosing group.
          out += mod;
          pending[pending.length - 1]++;
        }
        i += m[0].length;
        continue;
      }
      if (re[i + 1] === "?") fail("unsupported group syntax in regular expression");
      out += "(";
      pending.push(0);
      i++;
      continue;
    }
    if (c === ")") {
      if (pending.length === 1) fail("unexpected ) in regular expression");
      const extra = pending.pop()!;
      out += ")".repeat(extra) + ")";
      i++;
      continue;
    }
    if (c === "/") {
      out += "\\/";
      i++;
      continue;
    }
    out += c;
    i++;
  }
  if (pending.length !== 1) fail("missing ) in regular expression");
  out += ")".repeat(pending[0]);
  return { source: out, flags };
}

const cache = new Map<string, RegExp>();

/** A JS RegExp for an RE2 pattern. `whole` anchors it to the full string (matches()). */
export function re2(pattern: string, mode: "whole" | "global"): RegExp {
  const key = `${mode}\u0000${pattern}`;
  let r = cache.get(key);
  if (!r) {
    const t = translateRe2(pattern);
    try {
      r = new RegExp(mode === "whole" ? `^(?:${t.source})$` : t.source, t.flags + (mode === "global" ? "gu" : "u"));
    } catch {
      return fail(`invalid regular expression '${pattern}'`);
    }
    if (cache.size > 500) cache.clear();
    cache.set(key, r);
  }
  r.lastIndex = 0;
  return r;
}
