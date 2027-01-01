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
import * as ns from "firebase-admin-real/firestore";

export type RealFirestore = typeof ns;

// `var` and function declarations are hoisted, so this also works when called during a cycle.
// eslint-disable-next-line no-var
var resolved: RealFirestore | undefined;

function genuine(m: any): any {
  try {
    const cand = m && typeof m.getFirestore === "function" ? m : m?.default;
    if (!cand || cand.__cinderSwitch || typeof cand.getFirestore !== "function") return null;
    return cand;
  } catch {
    // A binding still in its temporal dead zone means we are inside a cycle with the switch.
    return null;
  }
}

/** The real `firebase-admin/firestore` module. */
export function realFirestore(): RealFirestore {
  if (!resolved) resolved = (genuine(ns) ?? loadRealByPath<RealFirestore>("./firestore")) as RealFirestore;
  return resolved;
}

// Types of the real module, re-exported for the entry files.
export type * from "firebase-admin-real/firestore";
