// A compact way to write rules corpus cases.

import type { RulesCase } from "../oracle/harness";
import type { OracleAuth, OracleFilter, OracleQuery, OracleWrite, Verdict, Wire } from "../oracle/firestore";

export type Auth = OracleAuth | null;
export type Data = Record<string, Wire>;

export const user = (uid: string, claims?: Record<string, unknown>): OracleAuth => ({ uid, ...(claims ? { claims } : {}) });
export const verified = (uid: string, email: string, claims: Record<string, unknown> = {}): OracleAuth =>
  user(uid, { email, email_verified: true, ...claims });
export const anon: Auth = null;

export const ts = (s: number, n = 0): Wire => ({ __t: "ts", s, n });
export const ref = (p: string): Wire => ({ __t: "ref", p });
export const geo = (lat: number, lng: number): Wire => ({ __t: "geo", lat, lng });
export const serverTimestamp: Wire = { __fv: "serverTimestamp" };
export const deleteField: Wire = { __fv: "delete" };
export const increment = (v: number): Wire => ({ __fv: "increment", v });
export const arrayUnion = (...v: Wire[]): Wire => ({ __fv: "arrayUnion", v });
export const arrayRemove = (...v: Wire[]): Wire => ({ __fv: "arrayRemove", v });

/** Seconds since the epoch, offset by `days` from now. */
export const daysFromNow = (days: number): Wire => ts(Math.floor(Date.now() / 1000) + Math.round(days * 86400));

export const where = (field: string, op: string, value: Wire): OracleFilter => ({ field, op, value });
export const or = (...filters: OracleFilter[]): OracleFilter => ({ op: "or", filters });

export const CROSS_DOC = "the @cinderdb/policy engine checks each document of a batch alone";
export const MISSING_DELETE = "the @cinderdb/policy engine denies deleting a missing document";
export const NAME_QUERY = "the @cinderdb/policy engine answers __name__ queries with the get rule";

interface Opts {
  expect?: Verdict;
  policy?: string;
}

function mk(name: string, auth: Auth, op: RulesCase["op"], o: Opts = {}): RulesCase {
  return { name, auth, op, ...(o.expect ? { expect: o.expect } : {}), ...(o.policy ? { policyEngineDiffers: o.policy } : {}) };
}

export const get = (name: string, auth: Auth, path: string, o?: Opts) => mk(name, auth, { kind: "get", path }, o);

export const list = (name: string, auth: Auth, parent: string, filters: OracleFilter[] = [], extra: Partial<OracleQuery> = {}, o?: Opts) =>
  mk(name, auth, { kind: "list", query: { parent, where: filters, ...extra } }, o);

export const group = (name: string, auth: Auth, collectionId: string, filters: OracleFilter[] = [], extra: Partial<OracleQuery> = {}, o?: Opts) =>
  mk(name, auth, { kind: "list", query: { parent: "", collectionId, allDescendants: true, where: filters, ...extra } }, o);

export const write = (name: string, auth: Auth, writes: OracleWrite[], o?: Opts) =>
  mk(name, auth, { kind: "write", writes }, o);

export const set = (path: string, data: Data, merge?: true | string[]): OracleWrite => ({ op: "set", path, data, ...(merge ? { merge } : {}) });
export const create = (path: string, data: Data): OracleWrite => ({ op: "create", path, data });
export const update = (path: string, data: Data): OracleWrite => ({ op: "update", path, data });
export const del = (path: string): OracleWrite => ({ op: "delete", path });

export const allow: Opts = { expect: "allow" };
export const deny: Opts = { expect: "deny" };
