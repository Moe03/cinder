// Postgres schema for docstore (docs/PROTOCOL.md "Database schema") plus the SQL helper functions the
// query compiler and the write path use:
//   docstore_key(jsonb) -> bytea      order-preserving key: bytewise order of keys == Firestore value order,
//                                     key equality == Firestore equality. Used for ==, ranges, in, orderBy, cursors.
//   docstore_name(path) -> text[]     order key of a document name: numeric ids (__id7__) before string ids, by number.
//   docstore_seg(text) -> text        the same for one segment; doc_id holds it (paths.ts segmentSortKey).
//   docstore_upgrade_value(jsonb)     a value of an older release in the current stored form (upgrade.ts).
//   docstore_apply(doc, ops, ts)      applies set/delete/transform ops to a document in one statement.
//   docstore_select(doc, paths)       select() projection.
//   docstore_now_ts()                 now() as an encoded Timestamp (kept for older callers; writes use the next two).
//   docstore_commit_ts()              the transaction's commit time in this schema (store.ts "Update times").
//   docstore_ts_json(timestamptz)     a time as an encoded Timestamp (serverTimestamp values).
//   docstore_ksum(float8)             compensated double sum for sum() / average() aggregations.

import { ttlIndexes, ttlPolicies } from "./ttl";
import type { Pool, PoolClient } from "pg";
import { DocstoreError } from "./errors";
import { parseFieldPath } from "./paths";
import { storedSegments } from "./values";

export type Queryable = Pick<Pool | PoolClient, "query">;

export const DEFAULT_SCHEMA = "public";

export function quoteIdent(id: string): string {
  return '"' + id.replace(/"/g, '""') + '"';
}

/**
 * SQL string literal. A string with a backslash is written as an escape string (E'...') with the backslashes
 * doubled, which reads the same whatever `standard_conforming_strings` is set to; a plain '...' literal would let a
 * client-supplied backslash end the literal early on a server where that setting is off.
 */
export function quoteLiteral(s: string): string {
  const q = s.replace(/'/g, "''");
  return s.includes("\\") ? "E'" + q.replace(/\\/g, "\\\\") + "'" : "'" + q + "'";
}

/** SQL literal for a text[] (used in expressions that must match index definitions textually). */
export function textArrayLiteral(segs: readonly string[]): string {
  const inner = segs.map((s) => '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"').join(",");
  return quoteLiteral("{" + inner + "}") + "::text[]";
}

/** Advisory lock namespace (first int4 key) of the default schema's version watermark lock ("DOCS", realtime). */
const VERSION_LOCK_NAMESPACE = 0x444f4353;

function fnv32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return h;
}

/**
 * Advisory lock namespace (first int4 key) of the commit-time lock of one schema: "DOCT" for the default schema, a
 * hash for the others that differs from every fixed namespace and from that schema's version lock namespace.
 * docstore_commit_ts() takes this lock before it reads the clock, and the realtime change feed reads it from
 * pg_locks to bound snapshot read times (store.ts "Update times").
 */
export function commitTimeLockNamespace(schema: string = DEFAULT_SCHEMA): number {
  if (!schema || schema === DEFAULT_SCHEMA) return 0x444f4354;
  const taken = new Set([0, VERSION_LOCK_NAMESPACE, 0x444f4354, 0x43444331, fnv32(schema) & 0x7fffffff]);
  let ns = fnv32(schema + "/commit-time") & 0x7fffffff;
  while (taken.has(ns)) ns = (ns + 1) & 0x7fffffff;
  return ns;
}

/**
 * SQL for the update time a statement gives a row that exists (store.ts "Update times"): the transaction's commit
 * time `ts` (an expression, docstore_commit_ts() read once per statement), or 1 microsecond past the row's update
 * time when another transaction committed the row (`row`: its alias) with a time not before it.
 */
export function rowUpdateTimeSql(ts: string, row = "t"): string {
  return `greatest(${ts}, case when ${row}.xmin = pg_current_xact_id()::xid then ${ts} else ${row}.update_time + interval '1 microsecond' end)`;
}

/** Transaction-local setting that holds the commit time of the current transaction in one schema. */
function commitTimeSetting(schema: string): string {
  return !schema || schema === DEFAULT_SCHEMA ? "docstore.commit_ts" : `docstore.commit_ts_${commitTimeLockNamespace(schema)}`;
}

/** Postgres truncates identifiers past 63 bytes. */
const MAX_IDENT = 63;

/** 64-bit FNV-1a of a string's UTF-16 code units, as 16 hex digits (stable, no crypto dependency). */
function fnv64hex(s: string): string {
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < s.length; i++) h = BigInt.asUintN(64, (h ^ BigInt(s.charCodeAt(i))) * 0x100000001b3n);
  return h.toString(16).padStart(16, "0");
}

/**
 * Schema name for a Firestore databaseId: '(default)' -> public, 'eu-data' -> docstore_eu_data. A name longer than
 * Postgres' 63-byte identifier limit keeps its first characters and ends in a hash of the full id, so two long ids
 * never share a schema (Postgres would otherwise cut both to the same 63 bytes).
 */
export function schemaForDatabaseId(databaseId: string | undefined): string {
  if (!databaseId || databaseId === "(default)") return DEFAULT_SCHEMA;
  const name = "docstore_" + databaseId.toLowerCase().replace(/[^a-z0-9_]/g, "_");
  if (name.length <= MAX_IDENT) return name;
  const suffix = "_" + fnv64hex(databaseId);
  return name.slice(0, MAX_IDENT - suffix.length) + suffix;
}

export function schemaSql(schema: string = DEFAULT_SCHEMA): string {
  const s = quoteIdent(schema);
  const seq = `${s}.docstore_version_seq`;
  return `
create schema if not exists ${s};
create sequence if not exists ${seq};
-- Version 1 is reserved for rows loaded from a Firestore export (the backfill tools insert version = 1 and the
-- live-copy tools read version = 1 as "came from Firestore"). A fresh schema's first own write must therefore never
-- get 1, or a reconcile would take it for a loaded row and could tombstone it. No-op once the sequence was used.
select setval('${seq.replace(/'/g, "''")}', 2, false) from ${seq} where not is_called and last_value < 2;

create table if not exists ${s}.docstore_docs (
  path        text collate "C" primary key,
  parent      text collate "C" not null,
  coll_id     text collate "C" not null,
  doc_id      text collate "C" not null,
  data        jsonb not null,
  version     bigint not null default nextval('${seq.replace(/'/g, "''")}'),
  deleted     boolean not null default false,
  create_time timestamptz not null default now(),
  update_time timestamptz not null default now()
);
create index if not exists docstore_docs_parent_idx  on ${s}.docstore_docs (parent, doc_id) where not deleted;
create index if not exists docstore_docs_coll_idx    on ${s}.docstore_docs (coll_id) where not deleted;
create index if not exists docstore_docs_version_idx on ${s}.docstore_docs (version);
create index if not exists docstore_docs_data_gin    on ${s}.docstore_docs using gin (data jsonb_path_ops);

-- Idempotency keys for client writes (browser gateway): a repeated (scope, key) returns the stored result.
create table if not exists ${s}.docstore_write_keys (
  scope      text collate "C" not null,
  key        text collate "C" not null,
  result     jsonb,
  created_at timestamptz not null default now(),
  primary key (scope, key)
);
create index if not exists docstore_write_keys_created_idx on ${s}.docstore_write_keys (created_at);

-- float8 -> 8 bytes whose unsigned bytewise order equals numeric order (-0 normalised to 0).
create or replace function ${s}.docstore_f8(x float8) returns bytea
language plpgsql immutable strict parallel safe as $f$
declare b bytea; i int;
begin
  if x = 0 then x := 0; end if;
  if x <> x then x := 'NaN'::float8; end if;
  b := float8send(x);
  if get_byte(b, 0) >= 128 then
    for i in 0..7 loop b := set_byte(b, i, 255 - get_byte(b, i)); end loop;
  else
    b := set_byte(b, 0, get_byte(b, 0) + 128);
  end if;
  return b;
end $f$;

-- int8 -> 8 bytes in order (sign bit flipped).
create or replace function ${s}.docstore_i8(x bigint) returns bytea
language sql immutable strict parallel safe as $f$
  select set_byte(int8send(x), 0, get_byte(int8send(x), 0) # 128)
$f$;

-- Key of an integer beyond 2^53 (the "int" tag): the largest double not above it, then, when that leaves a remainder,
-- ff and the remainder in 2 bytes. After a plain double's key comes the end of the key or a byte of at most 32, so
-- the integer sorts right after its double and before the next one, and an integer a double holds exactly has the
-- double's own key. Keys of plain numbers are the same as before the "int" tag existed.
create or replace function ${s}.docstore_i64(n bigint) returns bytea
language plpgsql immutable strict parallel safe as $f$
declare s int := 0; d bigint;
begin
  while (n >> s) > 9007199254740992 or (n >> s) < -9007199254740992 loop s := s + 1; end loop;
  d := (n >> s) << s;
  if d = n then return ${s}.docstore_f8(n::float8); end if;
  return ${s}.docstore_f8(d::float8) || '\\xff'::bytea || int2send((n - d)::int2);
end $f$;

-- Order key of one path segment (paths.ts segmentSortKey): numeric ids are 01 01 and 16 hex digits, strings that
-- start with U+0001 are 01 02 and the rest, everything else is itself.
create or replace function ${s}.docstore_seg(seg text) returns text
language plpgsql immutable strict parallel safe as $f$
declare n numeric;
begin
  if left(seg, 1) = chr(1) then return chr(1) || chr(2) || substr(seg, 2); end if;
  if left(seg, 4) = '__id' and seg ~ '^__id(0|-?[1-9][0-9]{0,18})__$' then
    n := substr(seg, 5, length(seg) - 6)::numeric;
    if n between -9223372036854775808 and 9223372036854775807 then
      return chr(1) || chr(1) || lpad(to_hex(n::bigint # (-9223372036854775808)::bigint), 16, '0');
    end if;
  end if;
  return seg;
end $f$;

create or replace function ${s}.docstore_name_special(path text) returns text[]
language sql immutable strict parallel safe as $f$
  select array(select ${s}.docstore_seg(x.seg) from unnest(string_to_array(path, '/')) with ordinality x(seg, ord) order by x.ord)
$f$;

-- Order key of a document name: compares segment by segment as Firestore does. Inlined by the planner, so a name
-- without a numeric id only costs two substring searches more than string_to_array().
create or replace function ${s}.docstore_name(path text) returns text[]
language sql immutable parallel safe as $f$
  select case when strpos(path, '__id') = 0 and strpos(path, chr(1)) = 0 then string_to_array(path, '/')
    else ${s}.docstore_name_special(path) end
$f$;

-- Is v a tagged Firestore value (see docs/PROTOCOL.md "Value encoding")? Returns the tag or null.
create or replace function ${s}.docstore_tag(v jsonb) returns text
language sql immutable strict parallel safe as $f$
  select case
    when jsonb_typeof(v) <> 'object' or jsonb_typeof(v->'__t') <> 'string' then null
    when v->>'__t' = 'ts'    and jsonb_typeof(v->'s') = 'number' and jsonb_typeof(v->'n') = 'number' then 'ts'
    when v->>'__t' = 'ref'   and jsonb_typeof(v->'p') = 'string' then 'ref'
    when v->>'__t' = 'bytes' and jsonb_typeof(v->'b') = 'string' then 'bytes'
    when v->>'__t' = 'geo'   and jsonb_typeof(v->'lat') = 'number' and jsonb_typeof(v->'lng') = 'number' then 'geo'
    when v->>'__t' = 'vec'   and jsonb_typeof(v->'v') = 'array' then 'vec'
    when v->>'__t' = 'num'   and v->>'v' in ('NaN', 'Infinity', '-Infinity') then 'num'
    when v->>'__t' = 'int'   and jsonb_typeof(v->'v') = 'string' then 'int'
    when v->>'__t' = 's0'    and jsonb_typeof(v->'v') = 'array' then 's0'
    else null end
$f$;

create or replace function ${s}.docstore_is_map(v jsonb) returns boolean
language sql immutable parallel safe as $f$
  select v is not null and jsonb_typeof(v) = 'object' and ${s}.docstore_tag(v) is null
$f$;

-- UTF-8 bytes of a stored map key in user form, NUL written as 00 ff (see values.ts escapeKey).
create or replace function ${s}.docstore_keybytes(k text) returns bytea
language plpgsql immutable strict parallel safe as $f$
declare r bytea := ''::bytea; i int := 2; c text; n int := length(k);
begin
  if left(k, 1) <> chr(1) then return convert_to(k, 'UTF8'); end if;
  while i <= n loop
    c := substr(k, i, 1);
    if c = chr(1) and i < n then
      i := i + 1;
      if substr(k, i, 1) = chr(2) then r := r || '\\x00ff'::bytea; else r := r || '\\x01'::bytea; end if;
    else
      r := r || convert_to(c, 'UTF8');
    end if;
    i := i + 1;
  end loop;
  return r;
end $f$;

-- Order-preserving key. Type bytes: null 05, bool 0a, NaN 0f, number 10, timestamp 14, string 19,
-- bytes 1e, reference 23, geopoint 28, array 2d, vector 30, map 32. Every key is prefix-free.
create or replace function ${s}.docstore_key(v jsonb) returns bytea
language plpgsql immutable strict parallel safe as $f$
declare
  t text := jsonb_typeof(v);
  tag text;
  r bytea;
  e jsonb;
  k text;
  raw bytea;
  i int;
  seg text;
begin
  if t = 'string' then
    return '\\x19'::bytea || convert_to(v #>> '{}', 'UTF8') || '\\x0001'::bytea;
  elsif t = 'number' then
    return '\\x10'::bytea || ${s}.docstore_f8((v #>> '{}')::float8);
  elsif t = 'boolean' then
    return case when v = 'true'::jsonb then '\\x0a01'::bytea else '\\x0a00'::bytea end;
  elsif t = 'null' then
    return '\\x05'::bytea;
  elsif t = 'array' then
    r := '\\x2d'::bytea;
    for e in select a.value from jsonb_array_elements(v) a loop
      r := r || ${s}.docstore_key(e);
    end loop;
    return r || '\\x00'::bytea;
  end if;
  -- Fast paths (same result as the generic code below): timestamps are the most common tagged value in
  -- order keys and a plain map has no '__t' key, so neither needs the docstore_tag() call (~2 us each).
  if v->>'__t' = 'ts' and jsonb_typeof(v->'s') = 'number' and jsonb_typeof(v->'n') = 'number' then
    return '\\x14'::bytea || ${s}.docstore_i8((v->>'s')::numeric::bigint) || int4send((v->>'n')::numeric::int);
  end if;
  if v ? '__t' then tag := ${s}.docstore_tag(v); end if;
  if tag = 'ts' then
    return '\\x14'::bytea || ${s}.docstore_i8((v->>'s')::numeric::bigint) || int4send((v->>'n')::numeric::int);
  elsif tag = 's0' then
    -- string with NUL characters: parts joined by an escaped NUL (00 ff), same terminator as strings.
    r := '\\x19'::bytea;
    i := 0;
    for seg in select jsonb_array_elements_text(v->'v') loop
      if i > 0 then r := r || '\\x00ff'::bytea; end if;
      r := r || convert_to(seg, 'UTF8');
      i := i + 1;
    end loop;
    return r || '\\x0001'::bytea;
  elsif tag = 'num' then
    if v->>'v' = 'NaN' then return '\\x0f'::bytea; end if;
    return '\\x10'::bytea || ${s}.docstore_f8((v->>'v')::float8);
  elsif tag = 'int' then
    return '\\x10'::bytea || ${s}.docstore_i64((v->>'v')::bigint);
  elsif tag = 'ref' then
    r := '\\x23'::bytea;
    -- "k": a path with a numeric id, which sorts by number (values.ts encodeRef).
    if v ? 'k' then
      foreach seg in array string_to_array(v->>'p', '/') loop
        r := r || convert_to(${s}.docstore_seg(seg), 'UTF8') || '\\x00'::bytea;
      end loop;
      return r || '\\x00'::bytea;
    end if;
    foreach seg in array string_to_array(v->>'p', '/') loop
      r := r || convert_to(seg, 'UTF8') || '\\x00'::bytea;
    end loop;
    return r || '\\x00'::bytea;
  elsif tag = 'bytes' then
    raw := decode(v->>'b', 'base64');
    r := '\\x1e'::bytea;
    for i in 0..length(raw) - 1 loop
      if get_byte(raw, i) = 0 then r := r || '\\x00ff'::bytea;
      else r := r || substring(raw from i + 1 for 1); end if;
    end loop;
    return r || '\\x0001'::bytea;
  elsif tag = 'geo' then
    return '\\x28'::bytea || ${s}.docstore_f8((v->>'lat')::float8) || ${s}.docstore_f8((v->>'lng')::float8);
  elsif tag = 'vec' then
    r := '\\x30'::bytea || int4send(jsonb_array_length(v->'v'));
    for e in select a.value from jsonb_array_elements(v->'v') a loop
      r := r || ${s}.docstore_f8((e #>> '{}')::float8);
    end loop;
    return r;
  end if;
  r := '\\x32'::bytea;
  for raw, e in select ${s}.docstore_keybytes(m.key), m.value from jsonb_each(v) m order by 1 loop
    r := r || '\\x01'::bytea || raw || '\\x0001'::bytea || ${s}.docstore_key(e);
  end loop;
  return r || '\\x00'::bytea;
end $f$;

-- Field read that only descends into maps (Firestore semantics: no array indexing, no tagged values).
create or replace function ${s}.docstore_get(doc jsonb, p text[]) returns jsonb
language plpgsql immutable parallel safe as $f$
declare cur jsonb := doc; seg text;
begin
  foreach seg in array p loop
    if not ${s}.docstore_is_map(cur) or not (cur ? seg) then return null; end if;
    cur := cur -> seg;
  end loop;
  return cur;
end $f$;

create or replace function ${s}.docstore_set(doc jsonb, p text[], val jsonb) returns jsonb
language plpgsql immutable parallel safe as $f$
declare base jsonb := case when ${s}.docstore_is_map(doc) then doc else '{}'::jsonb end;
begin
  if array_length(p, 1) is null then return val; end if;
  if array_length(p, 1) = 1 then
    return base || jsonb_build_object(p[1], val);
  end if;
  return base || jsonb_build_object(p[1], ${s}.docstore_set(base -> p[1], p[2:], val));
end $f$;

create or replace function ${s}.docstore_del(doc jsonb, p text[]) returns jsonb
language plpgsql immutable parallel safe as $f$
begin
  if not ${s}.docstore_is_map(doc) or not (doc ? p[1]) then return doc; end if;
  if array_length(p, 1) = 1 then return doc - p[1]; end if;
  if not ${s}.docstore_is_map(doc -> p[1]) then return doc; end if;
  return doc || jsonb_build_object(p[1], ${s}.docstore_del(doc -> p[1], p[2:]));
end $f$;

create or replace function ${s}.docstore_num(v jsonb) returns float8
language sql immutable parallel safe as $f$
  select case
    when jsonb_typeof(v) = 'number' then (v #>> '{}')::float8
    when ${s}.docstore_tag(v) in ('num', 'int') then (v->>'v')::float8
    else null end
$f$;

create or replace function ${s}.docstore_num_json(x float8) returns jsonb
language sql immutable parallel safe as $f$
  select case
    when x = 'NaN'::float8 then '{"__t":"num","v":"NaN"}'::jsonb
    when x = 'Infinity'::float8 then '{"__t":"num","v":"Infinity"}'::jsonb
    when x = '-Infinity'::float8 then '{"__t":"num","v":"-Infinity"}'::jsonb
    else to_jsonb(x) end
$f$;

-- The exact integer a stored number is, or null (doubles, not a number). A plain number at or beyond 2^53 is a double,
-- unless its digits are not those of its double: then an increment of an older release computed it as an integer.
create or replace function ${s}.docstore_int(v jsonb) returns numeric
language plpgsql immutable parallel safe as $f$
declare n numeric;
begin
  if jsonb_typeof(v) = 'number' then
    n := v::numeric;
    if scale(n) <> 0 then return null; end if;
    if n between -9007199254740991 and 9007199254740991 then return n; end if;
    if n between -9223372036854775808 and 9223372036854775807 and (n::float8)::text::numeric <> n then return n; end if;
    return null;
  end if;
  if v->>'__t' = 'int' then return (v->>'v')::numeric; end if;
  return null;
end $f$;

create or replace function ${s}.docstore_int_json(n numeric) returns jsonb
language sql immutable parallel safe as $f$
  select case when n between -9007199254740991 and 9007199254740991 then to_jsonb(n)
    else jsonb_build_object('__t', 'int', 'v', n::bigint::text) end
$f$;

-- Firestore increment: integer + integer is exact and stops at the int64 limits, anything else is float64
-- arithmetic; a missing or non-numeric field is replaced by the operand.
create or replace function ${s}.docstore_incr64(cur jsonb, operand jsonb) returns jsonb
language plpgsql immutable parallel safe as $f$
declare a numeric; b numeric;
begin
  if ${s}.docstore_num(cur) is null then return operand; end if;
  a := ${s}.docstore_int(cur); b := ${s}.docstore_int(operand);
  if a is not null and b is not null then
    return ${s}.docstore_int_json(greatest(least(a + b, 9223372036854775807), -9223372036854775808));
  end if;
  return ${s}.docstore_num_json(${s}.docstore_num(cur) + ${s}.docstore_num(operand));
end $f$;

-- The increment of releases before the "int" tag, for their processes (an "inc" op without the int64 mark): a result
-- beyond 2^53 is a plain number. A tagged value still gets exact arithmetic.
create or replace function ${s}.docstore_incr(cur jsonb, operand jsonb) returns jsonb
language plpgsql immutable parallel safe as $f$
declare a numeric; b numeric;
begin
  if cur->>'__t' = 'int' or operand->>'__t' = 'int' then return ${s}.docstore_incr64(cur, operand); end if;
  if ${s}.docstore_num(cur) is null then return operand; end if;
  if jsonb_typeof(cur) = 'number' and jsonb_typeof(operand) = 'number' then
    a := (cur #>> '{}')::numeric; b := (operand #>> '{}')::numeric;
    if a = trunc(a) and b = trunc(b) and position('.' in cur::text) = 0 and position('.' in operand::text) = 0
       and position('e' in lower(cur::text)) = 0 and position('e' in lower(operand::text)) = 0 then
      return to_jsonb(greatest(least(a + b, 9223372036854775807), -9223372036854775808));
    end if;
  end if;
  return ${s}.docstore_num_json(${s}.docstore_num(cur) + ${s}.docstore_num(operand));
end $f$;

create or replace function ${s}.docstore_union(cur jsonb, items jsonb) returns jsonb
language plpgsql immutable parallel safe as $f$
declare r jsonb := case when jsonb_typeof(cur) = 'array' then cur else '[]'::jsonb end; e jsonb;
begin
  for e in select a.value from jsonb_array_elements(items) a loop
    if not exists (select 1 from jsonb_array_elements(r) x where ${s}.docstore_key(x.value) = ${s}.docstore_key(e)) then
      r := r || jsonb_build_array(e);
    end if;
  end loop;
  return r;
end $f$;

create or replace function ${s}.docstore_remove(cur jsonb, items jsonb) returns jsonb
language sql immutable parallel safe as $f$
  select case when jsonb_typeof(cur) <> 'array' or cur is null then '[]'::jsonb else coalesce((
    select jsonb_agg(x.value order by x.ord) from jsonb_array_elements(cur) with ordinality x(value, ord)
    where not exists (select 1 from jsonb_array_elements(items) i where ${s}.docstore_key(i.value) = ${s}.docstore_key(x.value))
  ), '[]'::jsonb) end
$f$;

-- ops: [[kind, [path...], value, int64], ...]; kinds: set, delete, ts, inc, union, remove. int64 = true: "inc" may
-- write the "int" tag; int64 = "double": the operand is a double, so the sum is one too.
create or replace function ${s}.docstore_apply(doc jsonb, ops jsonb, ts jsonb) returns jsonb
language plpgsql immutable parallel safe as $f$
declare op jsonb; kind text; p text[];
begin
  for op in select o.value from jsonb_array_elements(ops) o loop
    kind := op->>0;
    p := array(select jsonb_array_elements_text(op->1));
    if kind = 'set' then doc := ${s}.docstore_set(doc, p, op->2);
    elsif kind = 'delete' then doc := ${s}.docstore_del(doc, p);
    elsif kind = 'ts' then doc := ${s}.docstore_set(doc, p, ts);
    elsif kind = 'inc' and op->3 = 'true'::jsonb then doc := ${s}.docstore_set(doc, p, ${s}.docstore_incr64(${s}.docstore_get(doc, p), op->2));
    elsif kind = 'inc' and op->3 = '"double"'::jsonb then
      doc := ${s}.docstore_set(doc, p, case when ${s}.docstore_num(${s}.docstore_get(doc, p)) is null then op->2
        else ${s}.docstore_num_json(${s}.docstore_num(${s}.docstore_get(doc, p)) + ${s}.docstore_num(op->2)) end);
    elsif kind = 'inc' then doc := ${s}.docstore_set(doc, p, ${s}.docstore_incr(${s}.docstore_get(doc, p), op->2));
    elsif kind = 'union' then doc := ${s}.docstore_set(doc, p, ${s}.docstore_union(${s}.docstore_get(doc, p), op->2));
    elsif kind = 'remove' then doc := ${s}.docstore_set(doc, p, ${s}.docstore_remove(${s}.docstore_get(doc, p), op->2));
    else raise exception 'docstore_apply: unknown op %', kind;
    end if;
  end loop;
  return doc;
end $f$;

-- A stored value in the form this release writes (upgrade.ts): references to numeric ids get "k", and integers past
-- 2^53 that an older release's increment computed exactly get the "int" tag. Returns v itself when nothing changes.
create or replace function ${s}.docstore_upgrade_value(v jsonb) returns jsonb
language plpgsql immutable parallel safe as $f$
declare t text := jsonb_typeof(v); n numeric; f float8;
begin
  if t = 'number' then
    n := v::numeric;
    if scale(n) <> 0 or n between -9007199254740991 and 9007199254740991 or n not between -9223372036854775808 and 9223372036854775807 then return v; end if;
    -- Digits that are a double's shortest form but not its exact value (1152921504606847000 for 2^60) were a double.
    -- Any other whole number is taken for an integer: a counter at 9007199254741002 left as a double would lose
    -- increments from now on, while a double turned into the equal integer still compares and reads the same.
    f := n::float8;
    if f::text::numeric = n and (abs(f) >= 9223372036854775808 or f::bigint <> n) then return v; end if;
    return ${s}.docstore_int_json(n);
  elsif t = 'array' then
    return coalesce((select jsonb_agg(${s}.docstore_upgrade_value(x.value) order by x.ord) from jsonb_array_elements(v) with ordinality x(value, ord)), v);
  elsif t = 'object' then
    if v ? '__t' then
      if v->>'__t' = 'ref' and not v ? 'k' and ${s}.docstore_name(v->>'p') <> string_to_array(v->>'p', '/') then return v || '{"k":1}'::jsonb; end if;
      return v;
    end if;
    return coalesce((select jsonb_object_agg(x.key, ${s}.docstore_upgrade_value(x.value)) from jsonb_each(v) x), v);
  end if;
  return v;
end $f$;

-- The reverse, for going back to an older release: "int" tags become plain numbers (all digits kept, which that
-- release reads rounded) and references lose the "k" mark.
create or replace function ${s}.docstore_downgrade_value(v jsonb) returns jsonb
language plpgsql immutable parallel safe as $f$
declare t text := jsonb_typeof(v);
begin
  if t = 'array' then
    return coalesce((select jsonb_agg(${s}.docstore_downgrade_value(x.value) order by x.ord) from jsonb_array_elements(v) with ordinality x(value, ord)), v);
  elsif t = 'object' then
    if v->>'__t' = 'int' then return to_jsonb((v->>'v')::numeric); end if;
    if v->>'__t' = 'ref' then return v - 'k'; end if;
    if v ? '__t' then return v; end if;
    return coalesce((select jsonb_object_agg(x.key, ${s}.docstore_downgrade_value(x.value)) from jsonb_each(v) x), v);
  end if;
  return v;
end $f$;

-- select() projection: paths is [[seg...], ...].
create or replace function ${s}.docstore_select(doc jsonb, paths jsonb) returns jsonb
language plpgsql immutable parallel safe as $f$
declare r jsonb := '{}'::jsonb; pj jsonb; p text[]; v jsonb;
begin
  for pj in select x.value from jsonb_array_elements(paths) x loop
    p := array(select jsonb_array_elements_text(pj));
    v := ${s}.docstore_get(doc, p);
    if v is not null then r := ${s}.docstore_set(r, p, v); end if;
  end loop;
  return r;
end $f$;

-- Compensated (Kahan) double sum, the summation Firestore applies to doubles in sum() and average(); fed in query order.
create or replace function ${s}.docstore_ksum_step(st float8[], v float8) returns float8[]
language plpgsql immutable parallel safe as $f$
declare t float8; vel float8;
begin
  if v is null then return st; end if;
  -- Once infinite the sum stays so (Postgres raises on a finite overflow, Firestore gives +/-Infinity).
  if st[1] = 'Infinity'::float8 or st[1] = '-Infinity'::float8 then return array[st[1] + v, 0::float8]; end if;
  if sign(v) = -sign(st[2]) and abs(v) > 1.7976931348623157e308 - abs(st[2]) then
    return array[sign(v) * 'Infinity'::float8, 0::float8];
  end if;
  t := v - st[2];
  if sign(t) = sign(st[1]) and abs(st[1]) > 1.7976931348623157e308 - abs(t) then
    return array[sign(t) * 'Infinity'::float8, 0::float8];
  end if;
  vel := st[1] + t;
  return array[vel, (vel - st[1]) - t];
end $f$;
create or replace function ${s}.docstore_ksum_final(st float8[]) returns float8
language sql immutable parallel safe as $f$ select st[1] - st[2] $f$;
create or replace aggregate ${s}.docstore_ksum(float8) (
  sfunc = ${s}.docstore_ksum_step, stype = float8[], finalfunc = ${s}.docstore_ksum_final, initcond = '{0,0}'
);

create or replace function ${s}.docstore_now_ts() returns jsonb
language sql stable parallel safe as $f$
  select jsonb_build_object('__t', 'ts', 's', floor(us / 1000000)::bigint, 'n', ((us - floor(us / 1000000) * 1000000) * 1000)::bigint)
  from (select (extract(epoch from now()) * 1000000)::numeric as us) x
$f$;

create or replace function ${s}.docstore_ts_json(t timestamptz) returns jsonb
language sql stable parallel safe as $f$
  select jsonb_build_object('__t', 'ts', 's', floor(us / 1000000)::bigint, 'n', ((us - floor(us / 1000000) * 1000000) * 1000)::bigint)
  from (select (extract(epoch from t) * 1000000)::numeric as us) x
$f$;

-- The commit time every write of the current transaction gets (store.ts "Update times"). The first call takes a
-- shared advisory lock keyed by the clock in milliseconds (mod 2^32), then reads the clock again: so while the
-- transaction runs, pg_locks shows a lower bound of its commit time. The value is kept for the transaction.
create or replace function ${s}.docstore_commit_ts() returns timestamptz
language plpgsql volatile as $f$
declare cur text; us bigint; lb timestamptz; t timestamptz; k bigint;
begin
  cur := current_setting('${commitTimeSetting(schema)}', true);
  if cur is not null and cur <> '' then
    us := cur::bigint;
    return to_timestamp(us / 1000000) + ((us % 1000000)::text || ' microseconds')::interval;
  end if;
  lb := clock_timestamp();
  k := floor(extract(epoch from lb) * 1000)::bigint % 4294967296;
  if k >= 2147483648 then k := k - 4294967296; end if;
  perform pg_advisory_xact_lock_shared(${commitTimeLockNamespace(schema)}, k::int4);
  t := greatest(clock_timestamp(), lb);
  perform set_config('${commitTimeSetting(schema)}', ((extract(epoch from t) * 1000000)::bigint)::text, true);
  return t;
end $f$;
`;
}

/** Create the table, sequence, indexes and helper functions (idempotent). */
export async function ensureSchema(pool: Queryable, opts: { schema?: string } = {}): Promise<void> {
  const schema = opts.schema ?? DEFAULT_SCHEMA;
  // Serialise concurrent ensureSchema calls (create function is not concurrency safe).
  const lockKey = 7400211;
  const client: any = typeof (pool as any).connect === "function" ? await (pool as Pool).connect() : pool;
  try {
    await client.query("select pg_advisory_lock($1)", [lockKey]);
    try {
      await client.query(schemaSql(schema));
    } finally {
      await client.query("select pg_advisory_unlock($1)", [lockKey]);
    }
  } finally {
    if (client !== pool) client.release();
  }
}

// ---------- composite indexes from firestore.indexes.json ----------

export interface FirestoreIndexField {
  fieldPath: string;
  order?: "ASCENDING" | "DESCENDING";
  arrayConfig?: "CONTAINS";
  vectorConfig?: unknown;
}

export interface FirestoreIndex {
  collectionGroup: string;
  queryScope?: "COLLECTION" | "COLLECTION_GROUP";
  fields: FirestoreIndexField[];
}

export interface FirestoreFieldOverride {
  collectionGroup: string;
  fieldPath: string;
  /** Delete documents once this timestamp field is in the past (see ttl.ts). */
  ttl?: boolean;
  /** The field's single-field indexes; [] exempts the field. */
  indexes?: { order?: "ASCENDING" | "DESCENDING"; arrayConfig?: "CONTAINS"; queryScope?: "COLLECTION" | "COLLECTION_GROUP" }[];
}

export interface FirestoreIndexesJson {
  indexes?: FirestoreIndex[];
  fieldOverrides?: (FirestoreFieldOverride | unknown)[];
}

/** SQL expression for the order key of a field. Query compilation uses the same text so the planner can match indexes. */
export function fieldKeyExpr(schema: string, segs: readonly string[], alias = ""): string {
  const a = alias ? alias + "." : "";
  return `${quoteIdent(schema)}.docstore_key(${a}data #> ${textArrayLiteral(segs)})`;
}

/** SQL order key of a document name across collections. Queries and indexes use the same text. */
export function nameKeyExpr(schema: string, alias = ""): string {
  return `${quoteIdent(schema)}.docstore_name(${alias ? alias + "." : ""}path)`;
}

function hash(s: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ c, 2246822519) >>> 0;
  }
  return h1.toString(36) + h2.toString(36);
}

export interface CompositeIndexPlan {
  name: string;
  sql: string;
  source: FirestoreIndex;
}

export interface CompositeIndexResult {
  created: CompositeIndexPlan[];
  skipped: { source: FirestoreIndex; reason: string }[];
}

/**
 * Single-field indexes from firestore.indexes.json `fieldOverrides` (Firestore keeps automatic
 * single-field indexes; the overrides that matter here are the COLLECTION_GROUP ones and explicit
 * orders). Each ordered entry becomes [field, __name__] in that scope; array-contains entries are
 * served by the GIN index.
 */
export function fieldOverrideIndexes(json: FirestoreIndexesJson): FirestoreIndex[] {
  const out: FirestoreIndex[] = [];
  for (const o of (json.fieldOverrides ?? []) as any[]) {
    if (!o || typeof o.collectionGroup !== "string" || typeof o.fieldPath !== "string" || !Array.isArray(o.indexes)) continue;
    for (const e of o.indexes) {
      if (!e || !e.order) continue;
      out.push({
        collectionGroup: o.collectionGroup,
        queryScope: e.queryScope === "COLLECTION_GROUP" ? "COLLECTION_GROUP" : "COLLECTION",
        fields: [{ fieldPath: o.fieldPath, order: e.order }],
      });
    }
  }
  return out;
}

/** Build (without running) the CREATE INDEX statements for firestore.indexes.json entries. */
export function planCompositeIndexes(
  json: FirestoreIndexesJson | FirestoreIndex[],
  opts: { schema?: string; concurrently?: boolean; fieldOverrides?: boolean } = {}
): CompositeIndexResult {
  const schema = opts.schema ?? DEFAULT_SCHEMA;
  const list = Array.isArray(json)
    ? json
    : [...(json.indexes ?? []), ...(opts.fieldOverrides === false ? [] : fieldOverrideIndexes(json))];
  const created: CompositeIndexPlan[] = [];
  const skipped: CompositeIndexResult["skipped"] = [];
  const seen = new Set<string>();
  // Array fields (any entry queries them with array-contains) never go into a btree key: one doc's key is the
  // whole encoded array, which can pass the btree row limit (~2.7 KB; a convo with huge tags fails the build
  // with "index row requires N bytes"). Equality / IN on an array field is served by the GIN index on data;
  // the composite keeps its other columns, so it still serves the order.
  const arrayFields = new Set<string>();
  for (const ix of list) {
    if (!ix || typeof ix.collectionGroup !== "string" || !Array.isArray(ix.fields)) continue;
    for (const f of ix.fields) if (f?.arrayConfig) arrayFields.add(`${ix.collectionGroup}|${f.fieldPath}`);
  }
  for (const ix of list) {
    if (!ix || typeof ix.collectionGroup !== "string" || !Array.isArray(ix.fields)) {
      skipped.push({ source: ix, reason: "malformed entry" });
      continue;
    }
    if (ix.fields.some((f) => f.vectorConfig)) {
      skipped.push({ source: ix, reason: "vector index (handled by the vector side table later)" });
      continue;
    }
    const group = ix.queryScope === "COLLECTION_GROUP";
    // Collection-group queries order and compare __name__ segment by segment (query.ts nameOrderExpr),
    // which differs from plain text order of path ("a-b/x" < "a/x" as text). Index the same expression.
    const nameCol = group ? nameKeyExpr(schema) : "doc_id";
    const keyCols: { expr: string; dir: "asc" | "desc" }[] = [];
    let lastDir: "asc" | "desc" = "asc";
    let hasName = false;
    for (const f of ix.fields) {
      if (f.arrayConfig) continue; // array-contains is served by the GIN index on data
      if (arrayFields.has(`${ix.collectionGroup}|${f.fieldPath}`)) continue; // array field: GIN, never btree (above)
      const dir = f.order === "DESCENDING" ? "desc" : "asc";
      if (f.fieldPath === "__name__") {
        hasName = true;
        keyCols.push({ expr: nameCol, dir });
      } else {
        lastDir = dir;
        keyCols.push({ expr: fieldKeyExpr(schema, storedSegments(parseFieldPath(f.fieldPath))), dir });
      }
    }
    if (!hasName) keyCols.push({ expr: nameCol, dir: lastDir });
    // A btree scans both ways, so an index and its exact mirror (every direction flipped) serve the same
    // queries. Store the mirror whose first key is ascending: firestore.indexes.json often lists both
    // (ts asc, n asc, __name__ asc) and (ts desc, n desc, __name__ desc), and they become one index.
    if (keyCols[0].dir === "desc") for (const c of keyCols) c.dir = c.dir === "asc" ? "desc" : "asc";
    const cols = [...(group ? [] : ["parent"]), ...keyCols.map((c) => `${c.expr} ${c.dir}`)];
    const def = `${group ? "G" : "C"}|${ix.collectionGroup}|${cols.join(",")}`;
    const name = `docstore_ix_${hash(def)}`;
    if (seen.has(name)) {
      skipped.push({ source: ix, reason: "duplicate" });
      continue;
    }
    seen.add(name);
    const sql =
      `create index ${opts.concurrently ? "concurrently " : ""}if not exists ${quoteIdent(name)} on ${quoteIdent(schema)}.docstore_docs ` +
      `(${cols.join(", ")}) where coll_id = ${quoteLiteral(ix.collectionGroup)} and not deleted`;
    created.push({ name, sql, source: ix });
  }
  return { created, skipped };
}

/**
 * Turn firestore.indexes.json entries into Postgres expression indexes on docstore_docs,
 * partial on coll_id. COLLECTION scope indexes lead with parent; COLLECTION_GROUP ones do not.
 */
export async function createCompositeIndexes(
  pool: Queryable,
  json: FirestoreIndexesJson | FirestoreIndex[] | string,
  opts: { schema?: string; concurrently?: boolean } = {}
): Promise<CompositeIndexResult> {
  const parsed = typeof json === "string" ? (JSON.parse(json) as FirestoreIndexesJson) : json;
  if (!parsed || (typeof parsed !== "object" && !Array.isArray(parsed))) {
    throw new DocstoreError("invalid-argument", "createCompositeIndexes: expected firestore.indexes.json content");
  }
  const plan = planCompositeIndexes(parsed, opts);
  for (const p of plan.created) await pool.query(p.sql);
  return plan;
}

// ---------- the full index set (migration step, never at boot) ----------

/**
 * Every btree expression index docstore needs: firestore.indexes.json composites, its fieldOverrides,
 * and `extraIndexes` (the single-field indexes Firestore keeps automatically that your queries rely on,
 * see indexes.ts).
 */
export function planDocstoreIndexes(
  json: FirestoreIndexesJson | string,
  opts: { schema?: string; concurrently?: boolean; extraIndexes?: readonly FirestoreIndex[] } = {}
): CompositeIndexResult {
  const parsed = typeof json === "string" ? (JSON.parse(json) as FirestoreIndexesJson) : json;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new DocstoreError("invalid-argument", "planDocstoreIndexes: expected firestore.indexes.json content");
  }
  // A field override with an `indexes` list states the single-field indexes of that field exactly (an empty list
  // is an exemption), so it replaces any automatic single-field index of the same field from extraIndexes.
  const overridden = new Set<string>();
  for (const o of (parsed.fieldOverrides ?? []) as any[]) {
    if (o && typeof o.collectionGroup === "string" && typeof o.fieldPath === "string" && Array.isArray(o.indexes)) overridden.add(`${o.collectionGroup}\u0000${o.fieldPath}`);
  }
  const extra = (opts.extraIndexes ?? []).filter((i) => !(i.fields.length === 1 && overridden.has(`${i.collectionGroup}\u0000${i.fields[0].fieldPath}`)));
  const list = [...(parsed.indexes ?? []), ...fieldOverrideIndexes(parsed), ...ttlIndexes(ttlPolicies(parsed)), ...extra];
  return planCompositeIndexes(list, { schema: opts.schema, concurrently: opts.concurrently });
}

/**
 * Planner statistics and autovacuum settings for docstore_docs. Every collection lives in this one
 * table (tens of millions of rows in a large deployment), so the global autovacuum defaults (20% dead rows) would let it bloat by
 * millions of rows between vacuums, and the planner multiplies the selectivities of parent and coll_id
 * although parent determines coll_id. Takes a SHARE UPDATE EXCLUSIVE lock briefly; not for boot.
 */
export function docstoreTableTuningSql(schema: string = DEFAULT_SCHEMA): string[] {
  const t = `${quoteIdent(schema)}.docstore_docs`;
  return [
    `alter table ${t} alter column parent set statistics 2000`,
    `alter table ${t} alter column coll_id set statistics 1000`,
    `create statistics if not exists ${quoteIdent(schema)}.docstore_docs_parent_coll (ndistinct, dependencies) on parent, coll_id from ${t}`,
    `alter table ${t} set (autovacuum_vacuum_scale_factor = 0.01, autovacuum_vacuum_threshold = 5000, ` +
      `autovacuum_vacuum_insert_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.005, ` +
      `autovacuum_analyze_threshold = 5000, autovacuum_vacuum_cost_limit = 2000, fillfactor = 90)`,
    `alter table ${quoteIdent(schema)}.docstore_write_keys set (autovacuum_vacuum_scale_factor = 0.05, autovacuum_vacuum_threshold = 1000)`,
  ];
}

export interface EnsureIndexesOptions {
  schema?: string;
  /** CREATE INDEX CONCURRENTLY, one at a time (default true; use false only before the table serves traffic). */
  concurrently?: boolean;
  /** Parallel builds when not concurrent (default 1). */
  parallel?: number;
  /** Extra single-field or collection-group indexes (see indexes.ts). Default none. */
  extraIndexes?: readonly FirestoreIndex[];
  /** Apply docstoreTableTuningSql (default true). */
  tuning?: boolean;
  /** ANALYZE the table after building, so expression-index statistics exist (default true). */
  analyze?: boolean;
  /** Drop docstore_ix_* indexes that are not in the plan (default false: only reported). */
  dropUnplanned?: boolean;
  /** Only report what would be done. */
  dryRun?: boolean;
  log?: (msg: string) => void;
}

export interface EnsureIndexesResult {
  plan: CompositeIndexResult;
  existing: string[];
  built: { name: string; ms: number }[];
  rebuiltInvalid: string[];
  unplanned: string[];
  dropped: string[];
  /** Builds that hit a data limit (btree row size, 54000) and were skipped; their INVALID leftover is dropped. */
  failed: { name: string; error: string }[];
}

/**
 * Reproducibly bring the docstore_ix_* index set to planDocstoreIndexes(json): builds missing indexes,
 * rebuilds INVALID leftovers of an interrupted CONCURRENTLY build, applies table tuning, analyzes.
 * Idempotent. Needs a Pool (concurrent builds cannot run inside a transaction).
 */
export async function ensureDocstoreIndexes(
  pool: Pool,
  json: FirestoreIndexesJson | string,
  opts: EnsureIndexesOptions = {}
): Promise<EnsureIndexesResult> {
  const schema = opts.schema ?? DEFAULT_SCHEMA;
  const concurrently = opts.concurrently !== false;
  const log = opts.log ?? (() => {});
  const plan = planDocstoreIndexes(json, { schema, concurrently, extraIndexes: opts.extraIndexes });
  const cur = await pool.query(
    `select c.relname as name, i.indisvalid as valid from pg_index i join pg_class c on c.oid = i.indexrelid ` +
      `join pg_class t on t.oid = i.indrelid join pg_namespace n on n.oid = t.relnamespace ` +
      `where n.nspname = $1 and t.relname = 'docstore_docs' and c.relname like 'docstore\\_ix\\_%'`,
    [schema]
  );
  const state = new Map<string, boolean>(cur.rows.map((r: any) => [r.name, r.valid]));
  const planned = new Set(plan.created.map((p) => p.name));
  const res: EnsureIndexesResult = { plan, existing: [], built: [], rebuiltInvalid: [], unplanned: [], dropped: [], failed: [] };
  const todo: CompositeIndexPlan[] = [];
  for (const p of plan.created) {
    const valid = state.get(p.name);
    if (valid === true) res.existing.push(p.name);
    else {
      if (valid === false) res.rebuiltInvalid.push(p.name);
      todo.push(p);
    }
  }
  res.unplanned = [...state.keys()].filter((n) => !planned.has(n)).sort();
  log(`indexes: ${plan.created.length} planned, ${res.existing.length} present, ${todo.length} to build, ${res.unplanned.length} unplanned`);
  if (opts.dryRun) return res;

  if (opts.tuning !== false) for (const sql of docstoreTableTuningSql(schema)) await pool.query(sql);
  const drop = (name: string) =>
    pool.query(`drop index ${concurrently ? "concurrently " : ""}if exists ${quoteIdent(schema)}.${quoteIdent(name)}`);
  for (const name of res.rebuiltInvalid) await drop(name);
  // INVALID leftovers of indexes no longer planned (e.g. a failed build before the plan changed) serve no reads
  // but still cost every write: always drop them.
  for (const name of res.unplanned.filter((n) => state.get(n) === false)) {
    await drop(name);
    res.dropped.push(name);
    log(`dropped invalid unplanned ${name}`);
  }

  const build = async (p: CompositeIndexPlan) => {
    const t0 = Date.now();
    try {
      // A CONCURRENTLY build can lose a deadlock against DDL elsewhere (40P01): drop the INVALID leftover, retry.
      for (let attempt = 1; ; attempt++) {
        try {
          await pool.query(p.sql);
          break;
        } catch (e: any) {
          if (e?.code !== "40P01" || attempt >= 3) throw e;
          log(`deadlock building ${p.name} (attempt ${attempt}); retrying`);
          await drop(p.name).catch(() => {});
          await new Promise((r) => setTimeout(r, 2000 * attempt));
        }
      }
    } catch (e: any) {
      // A data limit (program_limit_exceeded, e.g. "index row requires N bytes") must not stop the other builds.
      if (e?.code !== "54000") throw e;
      res.failed.push({ name: p.name, error: String(e.message ?? e) });
      log(`skipped ${p.name}: ${e.message}`);
      await drop(p.name).catch(() => {});
      return;
    }
    const ms = Date.now() - t0;
    res.built.push({ name: p.name, ms });
    log(`built ${p.name} (${p.source.queryScope === "COLLECTION_GROUP" ? "group " : ""}${p.source.collectionGroup}: ` +
      `${p.source.fields.map((f) => f.fieldPath).join(", ")}) in ${ms} ms`);
  };
  // CONCURRENTLY builds on one table serialize on its lock anyway; plain builds can share it.
  const width = concurrently ? 1 : Math.max(1, opts.parallel ?? 1);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(width, todo.length) }, async () => {
      while (next < todo.length) await build(todo[next++]);
    })
  );
  if (opts.dropUnplanned) {
    for (const name of res.unplanned) {
      await drop(name);
      res.dropped.push(name);
      log(`dropped unplanned ${name}`);
    }
  }
  if (opts.analyze !== false && (res.built.length || res.dropped.length || opts.tuning !== false)) {
    const t0 = Date.now();
    await pool.query(`analyze ${quoteIdent(schema)}.docstore_docs`);
    log(`analyze ${Date.now() - t0} ms`);
  }
  return res;
}
