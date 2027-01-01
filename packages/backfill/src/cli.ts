#!/usr/bin/env node
// cinder-backfill: command line for the backfill tools. Runs next to the target Postgres (Bun, or Node 20.19+ on the
// built dist/).
//
// Every command takes --database ID for a named Firestore database (loaded into the schema @cinderdb/admin uses for
// it, docstore_<id>) or --schema NAME; the default is the (default) database in public.
//
//   load    --pg URL --job ID (--export DIR [--snapshot-time ISO] | --api --project ID [--collections a,b]) [--config FILE]
//           [--concurrency 8] [--batch 5000] [--conflict newer|different] [--defer-indexes] [--restart]
//           [--no-origin-ledger] [--allow-empty]
//   verify  --pg URL (--export DIR | --api --project ID [--collections a,b]) [--config FILE] [--sample 0.01]
//           [--ignore-newer-than ISO|snapshot] [--report FILE] [--allow-empty]
//   tail    --pg URL --project ID --since ISO [--config FILE] [--detect-deletes] [--loop SECONDS]
//
// --config FILE is JSON: { "include": [...], "exclude": [...], "ageFilters": [...],
//                          "tail": [{ "collectionId": "convos", "updatedField": "updatedAt" }, ...] }
// --api and tail use firebase-admin with the ambient credentials (GOOGLE_APPLICATION_CREDENTIALS) or
// FIRESTORE_EMULATOR_HOST, on the project from --project (else GOOGLE_CLOUD_PROJECT or GCLOUD_PROJECT); there
// is no guessed default project. The project, database, emulator host and Postgres target are printed to
// stderr before anything is read. A source without documents is an error unless --allow-empty.
// Nothing in this tool writes to Firestore.

import { readFile } from "node:fs/promises";
import { ApiSource } from "./api-reader";
import { ExportSource, readExportStartMicros } from "./export-reader";
import type { AgeFilter, FilterConfig } from "./filters";
import { runLoad, type ConflictMode } from "./load";
import { makePool } from "./pg-util";
import { runTail, runTailLoop, type TailCollection } from "./tail";
import type { DocSource } from "./types";
import { runVerify } from "./verify";
import { schemaForDatabaseId } from "@cinderdb/core";

const USAGE = `usage: cinder-backfill <load|verify|tail> --pg URL [options]

  load    --job ID (--export DIR [--snapshot-time ISO] | --api --project ID [--collections a,b])
  verify  (--export DIR | --api --project ID [--collections a,b]) [--sample 0.01] [--report FILE]
  tail    --project ID --since ISO --config FILE [--detect-deletes] [--loop SECONDS]

  --project ID     Firestore project for --api and tail (else GOOGLE_CLOUD_PROJECT or GCLOUD_PROJECT)
  --database ID    a named Firestore database (loads into the schema docstore_<id>)
  --allow-empty    accept a source without documents (otherwise load and verify fail on it)

Options and examples: the @cinderdb/backfill README.`;

class UsageError extends Error {}

function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string | true> } {
  const [cmd = "", ...rest] = argv;
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith("--")) throw new UsageError(`unexpected argument ${a}`);
    const key = a.slice(2);
    const val = rest[i + 1];
    if (val === undefined || val.startsWith("--")) flags[key] = true;
    else {
      flags[key] = val;
      i++;
    }
  }
  return { cmd, flags };
}

/**
 * The Firestore project for --api and tail: --project, else GOOGLE_CLOUD_PROJECT, else GCLOUD_PROJECT. Never a
 * project firebase-admin would guess (a default from the credentials or gcloud), which silently reads the wrong
 * database: often an empty one, so a load "succeeds" with 0 documents.
 */
function resolveProject(flag: string | undefined, env: Record<string, string | undefined> = process.env): { project: string; from: string } {
  if (flag) return { project: flag, from: "--project" };
  if (env.GOOGLE_CLOUD_PROJECT) return { project: env.GOOGLE_CLOUD_PROJECT, from: "GOOGLE_CLOUD_PROJECT" };
  if (env.GCLOUD_PROJECT) return { project: env.GCLOUD_PROJECT, from: "GCLOUD_PROJECT" };
  throw new UsageError(
    "pass --project <id> (or set GOOGLE_CLOUD_PROJECT): the Firestore project to read. Without it firebase-admin would guess one, which can be a different, empty database."
  );
}

/** Postgres URL without the password, for the "using ..." line. */
function describePg(url: string, schema?: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.port ? ":" + u.port : ""}${u.pathname}${schema ? ` schema ${schema}` : ""}`;
  } catch {
    return "(unparsable URL)";
  }
}

async function firestore(projectFlag: string | undefined, databaseId: string | undefined, pgLabel: string) {
  const { project, from } = resolveProject(projectFlag);
  const emu = process.env.FIRESTORE_EMULATOR_HOST;
  const where = emu ? `emulator ${emu}` : `live Firestore API (credentials: ${process.env.GOOGLE_APPLICATION_CREDENTIALS ? "GOOGLE_APPLICATION_CREDENTIALS" : "application default"})`;
  console.error(`[backfill] Firestore project ${project} (from ${from}), database ${databaseId ?? "(default)"}, ${where}; Postgres ${pgLabel}`);
  const { initializeApp } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  const app = initializeApp({ projectId: project }, `backfill-${Date.now()}`);
  const db = databaseId ? getFirestore(app, databaseId) : getFirestore(app);
  // Integers beyond 2^53 arrive exactly only as BigInts.
  db.settings({ useBigInt: true });
  return db;
}

async function main(argv: string[]): Promise<number> {
  const { cmd, flags } = parseArgs(argv);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h" || flags.help) {
    console.log(USAGE);
    return cmd ? 0 : 2;
  }
  if (!["load", "verify", "tail"].includes(cmd)) throw new UsageError(`unknown command ${cmd}`);
  const str = (k: string) => (typeof flags[k] === "string" ? (flags[k] as string) : undefined);
  const need = (k: string) => str(k) ?? (() => { throw new UsageError(`--${k} is required`); })();
  const config: FilterConfig & { tail?: TailCollection[]; ageFilters?: AgeFilter[] } = str("config") ? JSON.parse(await readFile(str("config")!, "utf8")) : {};
  const filter: FilterConfig = { include: config.include, exclude: config.exclude, ageFilters: config.ageFilters };
  const schema = str("schema") ?? (str("database") ? schemaForDatabaseId(str("database")!) : undefined);
  const pgUrl = need("pg");
  const pgLabel = describePg(pgUrl, schema);
  // Fail on a missing project before connecting anywhere.
  if (cmd === "tail" || (flags.api && !str("export"))) resolveProject(str("project"));
  const pool = makePool(pgUrl, Number(str("concurrency") ?? 8) + 2, schema);

  const makeSource = async (): Promise<DocSource> => {
    if (str("export")) {
      console.error(`[backfill] export ${str("export")}; Postgres ${pgLabel}`);
      return new ExportSource(str("export")!, { snapshotTime: str("snapshot-time") });
    }
    if (flags.api) {
      const db = await firestore(str("project"), str("database"), pgLabel);
      const collectionIds = str("collections")?.split(",").filter(Boolean);
      // verify without --collections: discovered ids plus every collection id already in Postgres.
      let alsoCollectionIds: string[] | undefined;
      if (cmd === "verify" && !collectionIds) {
        const r = await pool.query(`select distinct coll_id from docstore_docs where not deleted`).catch((e: any) => {
          if (e?.code === "42P01") return { rows: [] as { coll_id: string }[] };
          throw e;
        });
        alsoCollectionIds = r.rows.map((x: { coll_id: string }) => x.coll_id);
        console.error(`[backfill] --collections not given: discovered ids plus ${alsoCollectionIds.length} collection ids found in Postgres`);
      }
      return new ApiSource(db, {
        collectionIds,
        alsoCollectionIds,
        maxDocsPerSecond: str("max-docs-per-sec") ? Number(str("max-docs-per-sec")) : undefined,
      });
    }
    throw new UsageError("pass --export DIR or --api --project ID");
  };

  try {
    if (cmd === "load") {
      const report = await runLoad({
        pool,
        source: await makeSource(),
        job: need("job"),
        filter,
        concurrency: Number(str("concurrency") ?? 8),
        batchDocs: str("batch") ? Number(str("batch")) : undefined,
        conflict: (str("conflict") as ConflictMode) ?? "newer",
        deferIndexes: !!flags["defer-indexes"],
        restart: !!flags.restart,
        originLedger: !flags["no-origin-ledger"],
        allowEmpty: !!flags["allow-empty"],
      });
      console.log(JSON.stringify(report, null, 2));
    } else if (cmd === "verify") {
      let ignore: number | undefined;
      const ign = str("ignore-newer-than");
      if (ign === "snapshot") ignore = str("export") ? await readExportStartMicros(str("export")!) : undefined;
      else if (ign) ignore = new Date(ign).getTime() * 1000;
      const report = await runVerify({
        pool,
        source: await makeSource(),
        filter,
        sampleRate: str("sample") ? Number(str("sample")) : 1,
        ignoreNewerThanMicros: ignore,
        concurrency: Number(str("concurrency") ?? 8),
        reportFile: str("report"),
        allowEmpty: !!flags["allow-empty"],
      });
      if (!str("report")) console.log(JSON.stringify(report, null, 2));
      for (const p of report.problems ?? []) console.error(`[backfill] verify failed: ${p}`);
      return report.ok ? 0 : 2;
    } else if (cmd === "tail") {
      const db = await firestore(str("project"), str("database"), pgLabel);
      const base = {
        pool,
        db,
        sinceMicros: new Date(need("since")).getTime() * 1000,
        collections: config.tail ?? [],
        filter,
        detectDeletes: !!flags["detect-deletes"],
        concurrency: Number(str("concurrency") ?? 8),
      };
      if (!base.collections.length) throw new Error("config.tail must list the collections to tail");
      const report = str("loop")
        ? await runTailLoop({ ...base, intervalMs: Number(str("loop")) * 1000, stop: () => false })
        : await runTail(base);
      console.log(JSON.stringify(report, null, 2));
    }
    return 0;
  } finally {
    await pool.end();
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    if (e instanceof UsageError) {
      console.error(`cinder-backfill: ${e.message}\n\n${USAGE}`);
      process.exit(2);
    }
    console.error(e instanceof Error && e.name === "EmptySourceError" ? `cinder-backfill: ${e.message}` : e);
    process.exit(1);
  }
);
