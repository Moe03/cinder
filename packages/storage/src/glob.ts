/**
 * Cloud Storage `matchGlob` syntax (https://cloud.google.com/storage/docs/json_api/v1/objects/list#list-objects-and-prefixes-using-glob):
 *   *        any characters except "/"          **       any characters, "/" included
 *   ?        one character except "/"           [abc]    one of the characters ([!abc] / [^abc] negates)
 *   {a,b}    one of the alternatives            \x       a literal x
 * Runtime-neutral.
 */

const SPECIAL = /[.*+?^${}()|[\]\\/]/g;

function escapeLiteral(s: string): string {
  return s.replace(SPECIAL, "\\$&");
}

function translate(glob: string, i: number, stopAt: string | null): [string, number] {
  let out = "";
  while (i < glob.length) {
    const c = glob[i];
    if (stopAt && stopAt.includes(c)) return [out, i];
    if (c === "\\") {
      if (i + 1 < glob.length) {
        out += escapeLiteral(glob[i + 1]);
        i += 2;
      } else {
        out += "\\\\";
        i++;
      }
    } else if (c === "*") {
      if (glob[i + 1] === "*") {
        // "**/" also matches no folder at all ("a/**/b" matches "a/b").
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
      } else {
        out += "[^/]*";
        i++;
      }
    } else if (c === "?") {
      out += "[^/]";
      i++;
    } else if (c === "[") {
      const close = glob.indexOf("]", i + 2);
      if (close < 0) {
        out += "\\[";
        i++;
        continue;
      }
      let body = glob.slice(i + 1, close);
      let neg = false;
      if (body[0] === "!" || body[0] === "^") {
        neg = true;
        body = body.slice(1);
      }
      out += `[${neg ? "^" : ""}${body.replace(/[\\\]^]/g, "\\$&")}]`;
      i = close + 1;
    } else if (c === "{") {
      const alts: string[] = [];
      let j = i + 1;
      for (;;) {
        const [part, k] = translate(glob, j, ",}");
        alts.push(part);
        if (k >= glob.length) {
          // Unclosed brace: treat "{" literally.
          return [out + "\\{" + translate(glob, i + 1, stopAt)[0], glob.length];
        }
        j = k + 1;
        if (glob[k] === "}") break;
      }
      out += `(?:${alts.join("|")})`;
      i = j;
    } else {
      out += escapeLiteral(c);
      i++;
    }
  }
  return [out, i];
}

export function globToRegExp(glob: string): RegExp {
  return new RegExp(`^${translate(glob, 0, null)[0]}$`, "s");
}

/** The literal text before the first wildcard, so a listing can start below it. */
export function globLiteralPrefix(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "\\" && i + 1 < glob.length) {
      out += glob[++i];
      continue;
    }
    if ("*?[{".includes(c)) break;
    out += c;
  }
  return out;
}
