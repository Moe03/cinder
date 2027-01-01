// Firestore trigger document patterns, as firebase-functions accepts them:
//   "users/{uid}/agents/{agentId}"   one segment per {param}
//   "clients/{clientId}"             literal collection, wildcard document
//   "{coll}/{docId}"                 wildcard collection (matches any top-level document)
//   "logs/{rest=**}"                 a "=**" param captures one or more trailing segments (Eventarc style)
// A pattern must name a document (even number of segments), unless it ends with a "=**" param.

export interface CompiledPattern {
  pattern: string;
  /** Collection ids this pattern can fire for ("*" = any). Used to filter what the database logs. */
  collIds: string[];
  match(path: string): Record<string, string> | null;
}

type Seg = { kind: "lit"; value: string } | { kind: "param"; name: string } | { kind: "rest"; name: string };

export function compilePattern(pattern: string): CompiledPattern {
  const clean = pattern.replace(/^\/+|\/+$/g, "").replace(/^documents\//, "");
  if (!clean) throw new Error(`trigger pattern is empty`);
  const raw = clean.split("/");
  const segs: Seg[] = raw.map((s, i) => {
    const m = /^\{([A-Za-z_][A-Za-z0-9_]*)(=\*\*)?\}$/.exec(s);
    if (!m) {
      if (s.includes("{") || s.includes("}") || s === "") throw new Error(`bad segment "${s}" in trigger pattern ${pattern}`);
      return { kind: "lit", value: s };
    }
    if (m[2]) {
      if (i !== raw.length - 1) throw new Error(`"=**" must be the last segment in ${pattern}`);
      return { kind: "rest", name: m[1]! };
    }
    return { kind: "param", name: m[1]! };
  });
  const names = segs.filter((s) => s.kind !== "lit").map((s) => (s as { name: string }).name);
  if (new Set(names).size !== names.length) throw new Error(`duplicate param in trigger pattern ${pattern}`);
  const hasRest = segs[segs.length - 1]!.kind === "rest";
  if (!hasRest && segs.length % 2 !== 0) throw new Error(`trigger pattern must point at documents: ${pattern}`);

  let collIds: string[];
  if (hasRest) collIds = ["*"];
  else {
    const coll = segs[segs.length - 2]!;
    collIds = coll.kind === "lit" ? [coll.value] : ["*"];
  }

  return {
    pattern: clean,
    collIds,
    match(path: string) {
      const parts = path.split("/");
      if (hasRest) {
        if (parts.length < segs.length || parts.length % 2 !== 0) return null;
      } else if (parts.length !== segs.length) return null;
      const params: Record<string, string> = {};
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i]!;
        if (s.kind === "lit") {
          if (parts[i] !== s.value) return null;
        } else if (s.kind === "param") params[s.name] = parts[i]!;
        else params[s.name] = parts.slice(i).join("/");
      }
      return params;
    },
  };
}
