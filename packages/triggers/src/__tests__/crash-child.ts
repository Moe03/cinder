// Child process for the crash/resume test. Runs one handler that records each delivery in
// `delivered` and SIGKILLs its own process (no cleanup, lease left behind) when it receives the
// document named by CRASH_ON. Synthetic data only, local database only.
import pg from "pg";
import { onDocumentWritten } from "../functions";
import { TriggerRunner } from "../runner";

const pool = new pg.Pool({ connectionString: process.env.TEST_DB_URL!, max: 5 });
pool.on("error", () => {});
const crashOn = process.env.CRASH_ON!;

const handler = onDocumentWritten({ document: "crash/{id}", name: "crashy" }, async (event) => {
  if (event.params.id === crashOn) {
    process.kill(process.pid, "SIGKILL");
    await new Promise(() => {});
  }
  await pool.query(`insert into delivered (who, version, doc) values ('child', $1, $2)`, [event.version, event.params.id]);
});

const runner = new TriggerRunner({ pool, listen: process.env.TEST_DB_URL!, definitions: [handler], leaseMs: 1500, pollIntervalMs: 100, batchSize: 3 });
await runner.start();
process.stdout.write("ready\n");
