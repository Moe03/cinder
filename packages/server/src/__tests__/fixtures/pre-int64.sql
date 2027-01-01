-- A database created by the release before the "int" tag and numeric document ids (commit 043886a), as pg_dump --inserts.
-- users/__id*__ rows were written by its backfill, nums/counter by its increment past 2^53.
SET check_function_bodies = false;
CREATE FUNCTION public.docstore_apply(doc jsonb, ops jsonb, ts jsonb) RETURNS jsonb
    LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
    AS $$
declare op jsonb; kind text; p text[];
begin
  for op in select o.value from jsonb_array_elements(ops) o loop
    kind := op->>0;
    p := array(select jsonb_array_elements_text(op->1));
    if kind = 'set' then doc := "public".docstore_set(doc, p, op->2);
    elsif kind = 'delete' then doc := "public".docstore_del(doc, p);
    elsif kind = 'ts' then doc := "public".docstore_set(doc, p, ts);
    elsif kind = 'inc' then doc := "public".docstore_set(doc, p, "public".docstore_incr("public".docstore_get(doc, p), op->2));
    elsif kind = 'union' then doc := "public".docstore_set(doc, p, "public".docstore_union("public".docstore_get(doc, p), op->2));
    elsif kind = 'remove' then doc := "public".docstore_set(doc, p, "public".docstore_remove("public".docstore_get(doc, p), op->2));
    else raise exception 'docstore_apply: unknown op %', kind;
    end if;
  end loop;
  return doc;
end $$;
CREATE FUNCTION public.docstore_commit_ts() RETURNS timestamp with time zone
    LANGUAGE plpgsql
    AS $$
declare cur text; us bigint; lb timestamptz; t timestamptz; k bigint;
begin
  cur := current_setting('docstore.commit_ts', true);
  if cur is not null and cur <> '' then
    us := cur::bigint;
    return to_timestamp(us / 1000000) + ((us % 1000000)::text || ' microseconds')::interval;
  end if;
  lb := clock_timestamp();
  k := floor(extract(epoch from lb) * 1000)::bigint % 4294967296;
  if k >= 2147483648 then k := k - 4294967296; end if;
  perform pg_advisory_xact_lock_shared(1146045268, k::int4);
  t := greatest(clock_timestamp(), lb);
  perform set_config('docstore.commit_ts', ((extract(epoch from t) * 1000000)::bigint)::text, true);
  return t;
end $$;
CREATE FUNCTION public.docstore_del(doc jsonb, p text[]) RETURNS jsonb
    LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
    AS $$
begin
  if not "public".docstore_is_map(doc) or not (doc ? p[1]) then return doc; end if;
  if array_length(p, 1) = 1 then return doc - p[1]; end if;
  if not "public".docstore_is_map(doc -> p[1]) then return doc; end if;
  return doc || jsonb_build_object(p[1], "public".docstore_del(doc -> p[1], p[2:]));
end $$;
CREATE FUNCTION public.docstore_f8(x double precision) RETURNS bytea
    LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
    AS $$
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
end $$;
CREATE FUNCTION public.docstore_get(doc jsonb, p text[]) RETURNS jsonb
    LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
    AS $$
declare cur jsonb := doc; seg text;
begin
  foreach seg in array p loop
    if not "public".docstore_is_map(cur) or not (cur ? seg) then return null; end if;
    cur := cur -> seg;
  end loop;
  return cur;
end $$;
CREATE FUNCTION public.docstore_i8(x bigint) RETURNS bytea
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    AS $$
  select set_byte(int8send(x), 0, get_byte(int8send(x), 0) # 128)
$$;
CREATE FUNCTION public.docstore_incr(cur jsonb, operand jsonb) RETURNS jsonb
    LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
    AS $$
declare a numeric; b numeric;
begin
  if "public".docstore_num(cur) is null then return operand; end if;
  if jsonb_typeof(cur) = 'number' and jsonb_typeof(operand) = 'number' then
    a := (cur #>> '{}')::numeric; b := (operand #>> '{}')::numeric;
    if a = trunc(a) and b = trunc(b) and position('.' in cur::text) = 0 and position('.' in operand::text) = 0
       and position('e' in lower(cur::text)) = 0 and position('e' in lower(operand::text)) = 0 then
      return to_jsonb(greatest(least(a + b, 9223372036854775807), -9223372036854775808));
    end if;
  end if;
  return "public".docstore_num_json("public".docstore_num(cur) + "public".docstore_num(operand));
end $$;
CREATE FUNCTION public.docstore_is_map(v jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  select v is not null and jsonb_typeof(v) = 'object' and "public".docstore_tag(v) is null
$$;
CREATE FUNCTION public.docstore_key(v jsonb) RETURNS bytea
    LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
    AS $$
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
    return '\x19'::bytea || convert_to(v #>> '{}', 'UTF8') || '\x0001'::bytea;
  elsif t = 'number' then
    return '\x10'::bytea || "public".docstore_f8((v #>> '{}')::float8);
  elsif t = 'boolean' then
    return case when v = 'true'::jsonb then '\x0a01'::bytea else '\x0a00'::bytea end;
  elsif t = 'null' then
    return '\x05'::bytea;
  elsif t = 'array' then
    r := '\x2d'::bytea;
    for e in select a.value from jsonb_array_elements(v) a loop
      r := r || "public".docstore_key(e);
    end loop;
    return r || '\x00'::bytea;
  end if;
  -- Fast paths (same result as the generic code below): timestamps are the most common tagged value in
  -- order keys and a plain map has no '__t' key, so neither needs the docstore_tag() call (~2 us each).
  if v->>'__t' = 'ts' and jsonb_typeof(v->'s') = 'number' and jsonb_typeof(v->'n') = 'number' then
    return '\x14'::bytea || "public".docstore_i8((v->>'s')::numeric::bigint) || int4send((v->>'n')::numeric::int);
  end if;
  if v ? '__t' then tag := "public".docstore_tag(v); end if;
  if tag = 'ts' then
    return '\x14'::bytea || "public".docstore_i8((v->>'s')::numeric::bigint) || int4send((v->>'n')::numeric::int);
  elsif tag = 's0' then
    -- string with NUL characters: parts joined by an escaped NUL (00 ff), same terminator as strings.
    r := '\x19'::bytea;
    i := 0;
    for seg in select jsonb_array_elements_text(v->'v') loop
      if i > 0 then r := r || '\x00ff'::bytea; end if;
      r := r || convert_to(seg, 'UTF8');
      i := i + 1;
    end loop;
    return r || '\x0001'::bytea;
  elsif tag = 'num' then
    if v->>'v' = 'NaN' then return '\x0f'::bytea; end if;
    return '\x10'::bytea || "public".docstore_f8((v->>'v')::float8);
  elsif tag = 'ref' then
    r := '\x23'::bytea;
    foreach seg in array string_to_array(v->>'p', '/') loop
      r := r || convert_to(seg, 'UTF8') || '\x00'::bytea;
    end loop;
    return r || '\x00'::bytea;
  elsif tag = 'bytes' then
    raw := decode(v->>'b', 'base64');
    r := '\x1e'::bytea;
    for i in 0..length(raw) - 1 loop
      if get_byte(raw, i) = 0 then r := r || '\x00ff'::bytea;
      else r := r || substring(raw from i + 1 for 1); end if;
    end loop;
    return r || '\x0001'::bytea;
  elsif tag = 'geo' then
    return '\x28'::bytea || "public".docstore_f8((v->>'lat')::float8) || "public".docstore_f8((v->>'lng')::float8);
  elsif tag = 'vec' then
    r := '\x30'::bytea || int4send(jsonb_array_length(v->'v'));
    for e in select a.value from jsonb_array_elements(v->'v') a loop
      r := r || "public".docstore_f8((e #>> '{}')::float8);
    end loop;
    return r;
  end if;
  r := '\x32'::bytea;
  for raw, e in select "public".docstore_keybytes(m.key), m.value from jsonb_each(v) m order by 1 loop
    r := r || '\x01'::bytea || raw || '\x0001'::bytea || "public".docstore_key(e);
  end loop;
  return r || '\x00'::bytea;
end $$;
CREATE FUNCTION public.docstore_keybytes(k text) RETURNS bytea
    LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
    AS $$
declare r bytea := ''::bytea; i int := 2; c text; n int := length(k);
begin
  if left(k, 1) <> chr(1) then return convert_to(k, 'UTF8'); end if;
  while i <= n loop
    c := substr(k, i, 1);
    if c = chr(1) and i < n then
      i := i + 1;
      if substr(k, i, 1) = chr(2) then r := r || '\x00ff'::bytea; else r := r || '\x01'::bytea; end if;
    else
      r := r || convert_to(c, 'UTF8');
    end if;
    i := i + 1;
  end loop;
  return r;
end $$;
CREATE FUNCTION public.docstore_ksum_final(st double precision[]) RETURNS double precision
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$ select st[1] - st[2] $$;
CREATE FUNCTION public.docstore_ksum_step(st double precision[], v double precision) RETURNS double precision[]
    LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
    AS $$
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
end $$;
CREATE FUNCTION public.docstore_now_ts() RETURNS jsonb
    LANGUAGE sql STABLE PARALLEL SAFE
    AS $$
  select jsonb_build_object('__t', 'ts', 's', floor(us / 1000000)::bigint, 'n', ((us - floor(us / 1000000) * 1000000) * 1000)::bigint)
  from (select (extract(epoch from now()) * 1000000)::numeric as us) x
$$;
CREATE FUNCTION public.docstore_num(v jsonb) RETURNS double precision
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  select case
    when jsonb_typeof(v) = 'number' then (v #>> '{}')::float8
    when "public".docstore_tag(v) = 'num' then (v->>'v')::float8
    else null end
$$;
CREATE FUNCTION public.docstore_num_json(x double precision) RETURNS jsonb
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  select case
    when x <> x then '{"__t":"num","v":"NaN"}'::jsonb
    when x = 'Infinity'::float8 then '{"__t":"num","v":"Infinity"}'::jsonb
    when x = '-Infinity'::float8 then '{"__t":"num","v":"-Infinity"}'::jsonb
    else to_jsonb(x) end
$$;
CREATE FUNCTION public.docstore_remove(cur jsonb, items jsonb) RETURNS jsonb
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  select case when jsonb_typeof(cur) <> 'array' or cur is null then '[]'::jsonb else coalesce((
    select jsonb_agg(x.value order by x.ord) from jsonb_array_elements(cur) with ordinality x(value, ord)
    where not exists (select 1 from jsonb_array_elements(items) i where "public".docstore_key(i.value) = "public".docstore_key(x.value))
  ), '[]'::jsonb) end
$$;
CREATE FUNCTION public.docstore_rt_before_write() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
declare lv bigint; k bigint;
begin
  if coalesce(current_setting('docstore.rt_locked', true), '') <> 'on' then
    select last_value into lv from docstore_version_seq;
    k := lv % 4294967296;
    if k >= 2147483648 then k := k - 4294967296; end if;
    perform pg_advisory_xact_lock_shared(1146045267, k::int4);
    perform set_config('docstore.rt_locked', 'on', true);
  end if;
  new.version := nextval('docstore_version_seq');
  return new;
end $$;
CREATE FUNCTION public.docstore_rt_fetch(p_last bigint, p_limit integer) RETURNS TABLE(safe bigint, path text, parent text, coll_id text, doc_id text, data jsonb, version bigint, deleted boolean, create_us bigint, update_us bigint)
    LANGUAGE plpgsql
    AS $$
declare h bigint; s bigint; r bigint; mu bigint;
begin
  select x.head, x.safe, x.read_us into h, s, r from docstore_rt_horizon() x;
  -- Read time for s (header, "Read times"): also below every committed row above s. Skipped while an in-flight
  -- writer holds s where it was, so a held watermark does not rescan the rows piling up above it.
  if s > p_last or s = h then
    select (extract(epoch from min(d.update_time)) * 1000000)::bigint into mu from docstore_docs d where d.version > s;
    if mu is not null and mu - 1 < r then r := mu - 1; end if;
  else
    r := null;
  end if;
  return query select s, null::text, null::text, null::text, null::text, null::jsonb,
                      h, null::boolean, null::bigint, r;
  if p_limit > 0 and s > p_last then
    return query
      select s, d.path, d.parent, d.coll_id, d.doc_id, d.data, d.version, d.deleted,
             (extract(epoch from d.create_time) * 1000000)::bigint,
             (extract(epoch from d.update_time) * 1000000)::bigint
        from docstore_docs d
       where d.version > p_last and d.version <= s
       order by d.version
       limit p_limit;
  end if;
end $$;
COMMENT ON FUNCTION public.docstore_rt_fetch(p_last bigint, p_limit integer) IS 'docstore-rt:as9od0:6060';
CREATE FUNCTION public.docstore_rt_horizon(OUT head bigint, OUT safe bigint, OUT read_us bigint) RETURNS record
    LANGUAGE plpgsql
    AS $$
declare called boolean; min_key bigint; c0 timestamptz; now_ms bigint; min_ms bigint;
begin
  -- Order matters: the clock and the sequence head first, then in-flight locks (see header comment).
  c0 := clock_timestamp();
  select last_value, is_called into head, called from docstore_version_seq;
  if not called then head := head - 1; end if;
  now_ms := floor(extract(epoch from c0) * 1000)::bigint;
  -- Time keys are milliseconds mod 2^32; a key up to 2^31 ms ahead of c0 was taken after it and bounds nothing.
  select min(head - (((head - objid::bigint) % 4294967296) + 4294967296) % 4294967296)
           filter (where classid = 1146045267),
         min(now_ms - (case when x.back > 2147483648 then 0 else x.back end))
           filter (where classid = 1146045268)
    into min_key, min_ms
    from pg_locks, lateral (select (((now_ms - objid::bigint) % 4294967296) + 4294967296) % 4294967296 as back) x
   where locktype = 'advisory' and classid in (1146045267, 1146045268) and objsubid = 2
     and database = (select oid from pg_database where datname = current_database());
  safe := head;
  if min_key is not null and min_key - 1 < head then safe := min_key - 1; end if;
  read_us := (extract(epoch from c0) * 1000000)::bigint - 1;
  if min_ms is not null and min_ms * 1000 - 1 < read_us then read_us := min_ms * 1000 - 1; end if;
end $$;
CREATE FUNCTION public.docstore_rt_notify() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  -- One notifying transaction at a time (header, "Wake-ups"); re-entrant within a transaction.
  if pg_try_advisory_xact_lock(4922226941500608084::bigint) then
    perform pg_notify('docstore_changes', new.parent || '|' || new.version);
  end if;
  return null;
end $$;
CREATE FUNCTION public.docstore_rt_read_us(p bigint) RETURNS bigint
    LANGUAGE plpgsql
    AS $$
declare r bigint; mu bigint;
begin
  select x.read_us into r from docstore_rt_horizon() x;
  select (extract(epoch from min(d.update_time)) * 1000000)::bigint into mu from docstore_docs d where d.version > p;
  if mu is not null and mu - 1 < r then r := mu - 1; end if;
  return r;
end $$;
CREATE FUNCTION public.docstore_rt_safe_version() RETURNS bigint
    LANGUAGE sql
    AS $$ select safe from docstore_rt_horizon() $$;
CREATE FUNCTION public.docstore_select(doc jsonb, paths jsonb) RETURNS jsonb
    LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
    AS $$
declare r jsonb := '{}'::jsonb; pj jsonb; p text[]; v jsonb;
begin
  for pj in select x.value from jsonb_array_elements(paths) x loop
    p := array(select jsonb_array_elements_text(pj));
    v := "public".docstore_get(doc, p);
    if v is not null then r := "public".docstore_set(r, p, v); end if;
  end loop;
  return r;
end $$;
CREATE FUNCTION public.docstore_set(doc jsonb, p text[], val jsonb) RETURNS jsonb
    LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
    AS $$
declare base jsonb := case when "public".docstore_is_map(doc) then doc else '{}'::jsonb end;
begin
  if array_length(p, 1) is null then return val; end if;
  if array_length(p, 1) = 1 then
    return base || jsonb_build_object(p[1], val);
  end if;
  return base || jsonb_build_object(p[1], "public".docstore_set(base -> p[1], p[2:], val));
end $$;
CREATE FUNCTION public.docstore_tag(v jsonb) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    AS $$
  select case
    when jsonb_typeof(v) <> 'object' or jsonb_typeof(v->'__t') <> 'string' then null
    when v->>'__t' = 'ts'    and jsonb_typeof(v->'s') = 'number' and jsonb_typeof(v->'n') = 'number' then 'ts'
    when v->>'__t' = 'ref'   and jsonb_typeof(v->'p') = 'string' then 'ref'
    when v->>'__t' = 'bytes' and jsonb_typeof(v->'b') = 'string' then 'bytes'
    when v->>'__t' = 'geo'   and jsonb_typeof(v->'lat') = 'number' and jsonb_typeof(v->'lng') = 'number' then 'geo'
    when v->>'__t' = 'vec'   and jsonb_typeof(v->'v') = 'array' then 'vec'
    when v->>'__t' = 'num'   and v->>'v' in ('NaN', 'Infinity', '-Infinity') then 'num'
    when v->>'__t' = 's0'    and jsonb_typeof(v->'v') = 'array' then 's0'
    else null end
$$;
CREATE FUNCTION public.docstore_trigger_log_write() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
declare had boolean; has boolean;
begin
  if not exists (select 1 from docstore_trigger_collections where coll_id in (new.coll_id, '*')) then
    return null;
  end if;
  had := tg_op = 'UPDATE' and not old.deleted;
  has := not new.deleted;
  -- tombstone placeholders (transaction reads of missing docs) and delete-of-deleted are no-ops
  if not had and not has then return null; end if;
  -- metadata-only rewrites do not fire, as in Firestore
  if had and has and old.data = new.data then return null; end if;
  insert into docstore_trigger_log (version, path, coll_id, before_data, after_data,
                                    before_create_us, before_update_us, after_create_us, after_update_us)
  values (new.version, new.path, new.coll_id,
          case when had then old.data end,
          case when has then new.data end,
          case when had then (extract(epoch from old.create_time) * 1000000)::bigint end,
          case when had then (extract(epoch from old.update_time) * 1000000)::bigint end,
          case when has then (extract(epoch from new.create_time) * 1000000)::bigint end,
          case when has then (extract(epoch from new.update_time) * 1000000)::bigint end)
  on conflict (version) do nothing;
  return null;
end $$;
CREATE FUNCTION public.docstore_ts_json(t timestamp with time zone) RETURNS jsonb
    LANGUAGE sql STABLE PARALLEL SAFE
    AS $$
  select jsonb_build_object('__t', 'ts', 's', floor(us / 1000000)::bigint, 'n', ((us - floor(us / 1000000) * 1000000) * 1000)::bigint)
  from (select (extract(epoch from t) * 1000000)::numeric as us) x
$$;
CREATE FUNCTION public.docstore_union(cur jsonb, items jsonb) RETURNS jsonb
    LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
    AS $$
declare r jsonb := case when jsonb_typeof(cur) = 'array' then cur else '[]'::jsonb end; e jsonb;
begin
  for e in select a.value from jsonb_array_elements(items) a loop
    if not exists (select 1 from jsonb_array_elements(r) x where "public".docstore_key(x.value) = "public".docstore_key(e)) then
      r := r || jsonb_build_array(e);
    end if;
  end loop;
  return r;
end $$;
CREATE AGGREGATE public.docstore_ksum(double precision) (
    SFUNC = public.docstore_ksum_step,
    STYPE = double precision[],
    INITCOND = '{0,0}',
    FINALFUNC = public.docstore_ksum_final
);
CREATE TABLE public.cdc_ledger (
    path text NOT NULL COLLATE pg_catalog."C",
    src_us bigint NOT NULL,
    deleted boolean NOT NULL,
    event_id text NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL,
    row_version bigint
);
CREATE TABLE public.docstore_backfill_jobs (
    job text NOT NULL,
    source_kind text NOT NULL,
    snapshot_micros bigint,
    shards jsonb NOT NULL,
    config jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone
);
CREATE TABLE public.docstore_backfill_rejects (
    job text NOT NULL,
    path text NOT NULL,
    reason text NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE public.docstore_backfill_shards (
    job text NOT NULL,
    shard text NOT NULL,
    cursor text,
    done boolean DEFAULT false NOT NULL,
    docs bigint DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE SEQUENCE public.docstore_version_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
CREATE TABLE public.docstore_docs (
    path text NOT NULL COLLATE pg_catalog."C",
    parent text NOT NULL COLLATE pg_catalog."C",
    coll_id text NOT NULL COLLATE pg_catalog."C",
    doc_id text NOT NULL COLLATE pg_catalog."C",
    data jsonb NOT NULL,
    version bigint DEFAULT nextval('public.docstore_version_seq'::regclass) NOT NULL,
    deleted boolean DEFAULT false NOT NULL,
    create_time timestamp with time zone DEFAULT now() NOT NULL,
    update_time timestamp with time zone DEFAULT now() NOT NULL
)
WITH (autovacuum_vacuum_scale_factor='0.01', autovacuum_vacuum_threshold='5000', autovacuum_vacuum_insert_scale_factor='0.02', autovacuum_analyze_scale_factor='0.005', autovacuum_analyze_threshold='5000', autovacuum_vacuum_cost_limit='2000', fillfactor='90');
ALTER TABLE ONLY public.docstore_docs ALTER COLUMN parent SET STATISTICS 2000;
ALTER TABLE ONLY public.docstore_docs ALTER COLUMN coll_id SET STATISTICS 1000;
CREATE TABLE public.docstore_trigger_collections (
    coll_id text NOT NULL COLLATE pg_catalog."C",
    added_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE public.docstore_trigger_cursors (
    handler text NOT NULL,
    "position" bigint NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone,
    last_error text,
    lease_owner text,
    lease_until timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE public.docstore_trigger_dead_letters (
    id bigint NOT NULL,
    handler text NOT NULL,
    version bigint NOT NULL,
    path text NOT NULL,
    kind text NOT NULL,
    attempts integer NOT NULL,
    error text,
    event jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    replayed_at timestamp with time zone,
    replay_requested_at timestamp with time zone,
    replay_requested_by text,
    replay_lease_until timestamp with time zone,
    replay_attempted_at timestamp with time zone,
    replay_error text
);
CREATE SEQUENCE public.docstore_trigger_dead_letters_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
ALTER SEQUENCE public.docstore_trigger_dead_letters_id_seq OWNED BY public.docstore_trigger_dead_letters.id;
CREATE TABLE public.docstore_trigger_log (
    version bigint NOT NULL,
    path text NOT NULL COLLATE pg_catalog."C",
    coll_id text NOT NULL COLLATE pg_catalog."C",
    before_data jsonb,
    after_data jsonb,
    before_create_us bigint,
    before_update_us bigint,
    after_create_us bigint,
    after_update_us bigint,
    logged_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE public.docstore_trigger_schedules (
    name text NOT NULL,
    last_slot timestamp with time zone,
    last_status text,
    last_error text,
    last_run_at timestamp with time zone,
    last_ms integer
);
CREATE TABLE public.docstore_write_keys (
    scope text NOT NULL COLLATE pg_catalog."C",
    key text NOT NULL COLLATE pg_catalog."C",
    result jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL
)
WITH (autovacuum_vacuum_scale_factor='0.05', autovacuum_vacuum_threshold='1000');
ALTER TABLE ONLY public.docstore_trigger_dead_letters ALTER COLUMN id SET DEFAULT nextval('public.docstore_trigger_dead_letters_id_seq'::regclass);
INSERT INTO public.cdc_ledger VALUES ('users/__id7__', 1700000000000000, false, 'backfill:old', '2026-12-27 15:46:51.781053+02', 13);
INSERT INTO public.cdc_ledger VALUES ('users/__id-3__', 1700000000000000, false, 'backfill:old', '2026-12-27 15:46:51.781053+02', 14);
INSERT INTO public.cdc_ledger VALUES ('users/__id10__', 1700000000000000, false, 'backfill:old', '2026-12-27 15:46:51.781053+02', 15);
INSERT INTO public.cdc_ledger VALUES ('users/__id10__/posts/__id2__', 1700000000000000, false, 'backfill:old', '2026-12-27 15:46:51.781053+02', 16);
INSERT INTO public.cdc_ledger VALUES ('users/__id7__/posts/p2', 1700000000000000, false, 'backfill:old', '2026-12-27 15:46:51.781053+02', 17);
INSERT INTO public.docstore_docs VALUES ('nums/small', 'nums', 'nums', 'small', '{"l": [1, 2], "n": 7}', 2, false, '2026-12-27 15:46:51.776131+02', '2026-12-27 15:46:51.776131+02');
INSERT INTO public.docstore_docs VALUES ('nums/safe-max', 'nums', 'nums', 'safe-max', '{"n": 9007199254740991}', 3, false, '2026-12-27 15:46:51.776131+02', '2026-12-27 15:46:51.776131+02');
INSERT INTO public.docstore_docs VALUES ('nums/double-2p60', 'nums', 'nums', 'double-2p60', '{"n": 1152921504606847000}', 4, false, '2026-12-27 15:46:51.776131+02', '2026-12-27 15:46:51.776131+02');
INSERT INTO public.docstore_docs VALUES ('nums/double-1e300', 'nums', 'nums', 'double-1e300', '{"n": 1000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000}', 5, false, '2026-12-27 15:46:51.776131+02', '2026-12-27 15:46:51.776131+02');
INSERT INTO public.docstore_docs VALUES ('nums/frac', 'nums', 'nums', 'frac', '{"n": 1.5}', 6, false, '2026-12-27 15:46:51.776131+02', '2026-12-27 15:46:51.776131+02');
INSERT INTO public.docstore_docs VALUES ('users/alice', 'users', 'users', 'alice', '{"n": 3, "ref": {"p": "users/bob", "__t": "ref"}}', 8, false, '2026-12-27 15:46:51.776131+02', '2026-12-27 15:46:51.776131+02');
INSERT INTO public.docstore_docs VALUES ('users/bob', 'users', 'users', 'bob', '{"n": 4}', 9, false, '2026-12-27 15:46:51.776131+02', '2026-12-27 15:46:51.776131+02');
INSERT INTO public.docstore_docs VALUES ('users/alice/posts/p1', 'users/alice/posts', 'posts', 'p1', '{"t": "a"}', 10, false, '2026-12-27 15:46:51.776131+02', '2026-12-27 15:46:51.776131+02');
INSERT INTO public.docstore_docs VALUES ('users/odd', 'users', 'users', 'odd', '{"n": 5}', 11, false, '2026-12-27 15:46:51.776131+02', '2026-12-27 15:46:51.776131+02');
INSERT INTO public.docstore_docs VALUES ('nums/counter', 'nums', 'nums', 'counter', '{"n": 9007199254740995}', 12, false, '2026-12-27 15:46:51.776131+02', '2026-12-27 15:46:51.779103+02');
INSERT INTO public.docstore_docs VALUES ('users/__id7__', 'users', 'users', '__id7__', '{"n": 7, "big": 9007199254740992}', 13, false, '2023-11-15 00:13:20+02', '2023-11-15 00:13:20+02');
INSERT INTO public.docstore_docs VALUES ('users/__id-3__', 'users', 'users', '__id-3__', '{"n": -3, "ref": {"p": "users/__id7__", "__t": "ref"}, "deep": {"l": [{"p": "users/__id10__", "__t": "ref"}]}}', 14, false, '2023-11-15 00:13:20+02', '2023-11-15 00:13:20+02');
INSERT INTO public.docstore_docs VALUES ('users/__id10__', 'users', 'users', '__id10__', '{"n": 10}', 15, false, '2023-11-15 00:13:20+02', '2023-11-15 00:13:20+02');
INSERT INTO public.docstore_docs VALUES ('users/__id10__/posts/__id2__', 'users/__id10__/posts', 'posts', '__id2__', '{"t": "a"}', 16, false, '2023-11-15 00:13:20+02', '2023-11-15 00:13:20+02');
INSERT INTO public.docstore_docs VALUES ('users/__id7__/posts/p2', 'users/__id7__/posts', 'posts', 'p2', '{"t": "a"}', 17, false, '2023-11-15 00:13:20+02', '2023-11-15 00:13:20+02');
SELECT pg_catalog.setval('public.docstore_trigger_dead_letters_id_seq', 1, false);
SELECT pg_catalog.setval('public.docstore_version_seq', 17, true);
ALTER TABLE ONLY public.cdc_ledger
    ADD CONSTRAINT cdc_ledger_pkey PRIMARY KEY (path);
ALTER TABLE ONLY public.docstore_backfill_jobs
    ADD CONSTRAINT docstore_backfill_jobs_pkey PRIMARY KEY (job);
ALTER TABLE ONLY public.docstore_backfill_rejects
    ADD CONSTRAINT docstore_backfill_rejects_pkey PRIMARY KEY (job, path);
ALTER TABLE ONLY public.docstore_backfill_shards
    ADD CONSTRAINT docstore_backfill_shards_pkey PRIMARY KEY (job, shard);
ALTER TABLE ONLY public.docstore_docs
    ADD CONSTRAINT docstore_docs_pkey PRIMARY KEY (path);
ALTER TABLE ONLY public.docstore_trigger_collections
    ADD CONSTRAINT docstore_trigger_collections_pkey PRIMARY KEY (coll_id);
ALTER TABLE ONLY public.docstore_trigger_cursors
    ADD CONSTRAINT docstore_trigger_cursors_pkey PRIMARY KEY (handler);
ALTER TABLE ONLY public.docstore_trigger_dead_letters
    ADD CONSTRAINT docstore_trigger_dead_letters_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.docstore_trigger_log
    ADD CONSTRAINT docstore_trigger_log_pkey PRIMARY KEY (version);
ALTER TABLE ONLY public.docstore_trigger_schedules
    ADD CONSTRAINT docstore_trigger_schedules_pkey PRIMARY KEY (name);
ALTER TABLE ONLY public.docstore_write_keys
    ADD CONSTRAINT docstore_write_keys_pkey PRIMARY KEY (scope, key);
CREATE INDEX docstore_docs_coll_idx ON public.docstore_docs USING btree (coll_id) WHERE (NOT deleted);
CREATE INDEX docstore_docs_data_gin ON public.docstore_docs USING gin (data jsonb_path_ops);
CREATE INDEX docstore_docs_parent_idx ON public.docstore_docs USING btree (parent, doc_id) WHERE (NOT deleted);
CREATE INDEX docstore_docs_version_idx ON public.docstore_docs USING btree (version);
CREATE INDEX docstore_ix_16x90vi1hiy5h8 ON public.docstore_docs USING btree (parent, public.docstore_key((data #> '{n}'::text[])), doc_id) WHERE ((coll_id = 'nums'::text) AND (NOT deleted));
CREATE INDEX docstore_ix_1s3ili02ws23q ON public.docstore_docs USING btree (parent, public.docstore_key((data #> '{ref}'::text[])), doc_id) WHERE ((coll_id = 'users'::text) AND (NOT deleted));
CREATE INDEX docstore_ix_lgeyzovy5fl ON public.docstore_docs USING btree (public.docstore_key((data #> '{t}'::text[])), string_to_array(path, '/'::text)) WHERE ((coll_id = 'posts'::text) AND (NOT deleted));
CREATE INDEX docstore_trigger_dead_letters_handler_idx ON public.docstore_trigger_dead_letters USING btree (handler, created_at);
CREATE INDEX docstore_trigger_dead_letters_replay_idx ON public.docstore_trigger_dead_letters USING btree (handler, version) WHERE (replay_requested_at IS NOT NULL);
CREATE INDEX docstore_trigger_log_coll_idx ON public.docstore_trigger_log USING btree (coll_id, version);
CREATE INDEX docstore_write_keys_created_idx ON public.docstore_write_keys USING btree (created_at);
CREATE STATISTICS public.docstore_docs_parent_coll (ndistinct, dependencies) ON parent, coll_id FROM public.docstore_docs;
CREATE TRIGGER docstore_rt_notify AFTER INSERT OR UPDATE ON public.docstore_docs FOR EACH ROW EXECUTE FUNCTION public.docstore_rt_notify();
CREATE TRIGGER docstore_rt_version BEFORE INSERT OR UPDATE ON public.docstore_docs FOR EACH ROW EXECUTE FUNCTION public.docstore_rt_before_write();
CREATE TRIGGER docstore_trigger_log AFTER INSERT OR UPDATE ON public.docstore_docs FOR EACH ROW EXECUTE FUNCTION public.docstore_trigger_log_write();
RESET check_function_bodies;
