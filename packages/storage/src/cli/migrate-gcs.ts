/**
 * Copy every object of a Google Cloud Storage / Firebase Storage bucket to a cinder backend, keeping object names,
 * content types, cache control and custom metadata. Resumable (checkpoint file), idempotent, dry run by default.
 *
 *   cinder-storage-migrate --source my-app.appspot.com --to fs:./data --checkpoint ./cp.json [--apply]
 *   cinder-storage-migrate --source my-app.appspot.com --to s3 --checkpoint ./cp.json --apply
 *   cinder-storage-migrate --source my-app.appspot.com --to bunny --checkpoint ./cp.json --apply
 *
 * Source credentials: the usual Google Application Default Credentials (GOOGLE_APPLICATION_CREDENTIALS, or
 * `gcloud auth application-default login`). Needs the optional dependency `@google-cloud/storage`.
 *
 * Destination settings come from the environment, never from flags (so they stay out of shell history):
 *   s3:     CINDER_S3_BUCKET, CINDER_S3_ACCESS_KEY_ID, CINDER_S3_SECRET_ACCESS_KEY,
 *           CINDER_S3_REGION (default us-east-1), CINDER_S3_ENDPOINT (R2, MinIO, ...)
 *   bunny:  CINDER_BUNNY_STORAGE_ZONE, CINDER_BUNNY_ACCESS_KEY, CINDER_BUNNY_ENDPOINT (optional)
 *   private buckets (--private): CINDER_CAPABILITY_SECRET (at least 32 characters, keep it: links depend on it)
 */
import { parseArgs } from "node:util";
import { createStorage } from "../admin.js";
import { bunnyAdapter } from "../adapters/bunny.js";
import { fsAdapter } from "../adapters/fs.js";
import { s3Adapter } from "../adapters/s3.js";
import type { StorageAdapter } from "../adapters/types.js";
import { copyBucket, type SourceBucket } from "../migrate.js";

const USAGE = `Usage: cinder-storage-migrate --source <gcs-bucket> --to <fs:DIR|s3|bunny> --checkpoint <file> [options]

Options:
  --dest-bucket <name>   Bucket name on the cinder side (default: same as --source)
  --prefix <p>           Only objects whose name starts with this
  --layout-prefix <t>    Backend folder per bucket, "{bucket}" is replaced (default "{bucket}/"; "" = no folder)
  --private              The destination bucket is private (capability keys; needs CINDER_CAPABILITY_SECRET)
  --page-size <n>        Objects per listing page (default 500)
  --concurrency <n>      Parallel copies (default 8)
  --max-pages <n>        Stop after n pages this run (resume later with the same checkpoint)
  --overwrite            Copy even when the destination has an object of the same size
  --retry-failed         Retry the objects the checkpoint lists as failed first
  --no-verify            Do not check MD5 / CRC32C after download
  --apply                Write to the destination (without it: dry run, nothing is written)
  -h, --help             This text`;

function env(name: string, required = true): string | undefined {
  const v = process.env[name];
  if (required && !v) throw new Error(`${name} is not set`);
  return v || undefined;
}

function adapterFor(to: string): StorageAdapter {
  if (to.startsWith("fs:")) return fsAdapter({ root: to.slice(3) });
  if (to === "s3") {
    return s3Adapter({
      bucket: env("CINDER_S3_BUCKET")!,
      accessKeyId: env("CINDER_S3_ACCESS_KEY_ID")!,
      secretAccessKey: env("CINDER_S3_SECRET_ACCESS_KEY")!,
      region: env("CINDER_S3_REGION", false),
      endpoint: env("CINDER_S3_ENDPOINT", false),
    });
  }
  if (to === "bunny") {
    return bunnyAdapter({
      storageZone: env("CINDER_BUNNY_STORAGE_ZONE")!,
      accessKey: env("CINDER_BUNNY_ACCESS_KEY")!,
      endpoint: env("CINDER_BUNNY_ENDPOINT", false),
    });
  }
  throw new Error(`--to must be fs:<dir>, s3 or bunny, not "${to}"`);
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      source: { type: "string" },
      to: { type: "string" },
      checkpoint: { type: "string" },
      "dest-bucket": { type: "string" },
      prefix: { type: "string" },
      "layout-prefix": { type: "string" },
      private: { type: "boolean", default: false },
      "page-size": { type: "string" },
      concurrency: { type: "string" },
      "max-pages": { type: "string" },
      overwrite: { type: "boolean", default: false },
      "retry-failed": { type: "boolean", default: false },
      "no-verify": { type: "boolean", default: false },
      apply: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help || !values.source || !values.to || !values.checkpoint) {
    console.log(USAGE);
    return values.help ? 0 : 2;
  }
  const destBucket = values["dest-bucket"] ?? values.source;
  const storage = createStorage({
    adapter: adapterFor(values.to),
    defaultBucket: destBucket,
    prefix: values["layout-prefix"],
    privateBuckets: values.private ? [destBucket] : undefined,
    capabilitySecret: values.private ? env("CINDER_CAPABILITY_SECRET") : undefined,
  });

  let gcs: any;
  try {
    gcs = await import("@google-cloud/storage" as string);
  } catch {
    console.error("This command needs @google-cloud/storage: npm install @google-cloud/storage");
    return 1;
  }
  const source = new gcs.Storage().bucket(values.source) as SourceBucket;

  if (!values.apply) console.log("Dry run: nothing is written. Add --apply to copy.");
  const num = (v: string | undefined) => (v === undefined ? undefined : Number(v));
  const cp = await copyBucket({
    source,
    dest: storage.bucket(destBucket),
    checkpointPath: values.checkpoint,
    prefix: values.prefix,
    pageSize: num(values["page-size"]),
    concurrency: num(values.concurrency),
    maxPages: num(values["max-pages"]),
    overwrite: values.overwrite,
    retryFailed: values["retry-failed"],
    verify: !values["no-verify"],
    dryRun: !values.apply,
    sourceQuery: { projection: "full" },
    onProgress: (c) => console.log(`page ${c.pages}: copied ${c.copied}, skipped ${c.skipped}, failed ${c.failed.length}, ${c.bytes} bytes`),
  });
  console.log(JSON.stringify({ ...cp, failed: cp.failed.length }, null, 2));
  if (cp.metadataDropped) console.warn(`${cp.metadataDropped} objects had custom metadata the destination cannot store (dropped).`);
  if (cp.failed.length) console.warn(`${cp.failed.length} objects failed; see ${values.checkpoint} and re-run with --retry-failed.`);
  return cp.failed.length ? 1 : 0;
}
