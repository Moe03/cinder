// The ONLY place the switch imports the real firebase-admin, through the specifier
// `firebase-admin-real*`, which every resolver maps to node_modules/firebase-admin/lib/...:
//   Next (turbopack/webpack)  resolveAlias in next.config (../resolve/next.cjs)
//   Bun                       ./tsconfig.json `paths` (Bun uses the nearest tsconfig per file), or the
//                             app tsconfig / --tsconfig-override snippet in ../README.md
//   Node / ts-node            ../resolve/register.cjs
// `firebase-admin` itself cannot be used here: aliases match only the request string, so it would
// resolve back to the switch. If a resolver still hands back the switch, genuine() notices on first
// use and ../lib/real-path.ts loads the package by absolute path instead.

// real-path first: in a misconfigured cycle it must already be evaluated when the fallback runs.
import { loadRealByPath } from "../lib/real-path";
import * as ns from "firebase-admin-real";

export type RealAdmin = typeof ns;

// `var` and function declarations are hoisted, so this also works when called during a cycle.
// eslint-disable-next-line no-var
var resolved: RealAdmin | undefined;

function genuine(m: any): any {
  try {
    const cand = m && typeof m.initializeApp === "function" ? m : m?.default;
    if (!cand || cand.__cinderSwitch || typeof cand.initializeApp !== "function") return null;
    return cand;
  } catch {
    // A binding still in its temporal dead zone means we are inside a cycle with the switch.
    return null;
  }
}

/** The real `firebase-admin` module. */
export function realAdmin(): RealAdmin {
  if (!resolved) resolved = (genuine(ns) ?? loadRealByPath<RealAdmin>(".")) as RealAdmin;
  return resolved;
}

// `firebase-admin` uses `export =`, so its types are reached through the namespace type.
export type AdminNamespace = typeof ns;
