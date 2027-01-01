// Child process for the outbox crash/resume test. One handler records each delivery in `delivered` and
// SIGKILLs its own process (no cleanup, lease left behind) when it receives the event named by CRASH_ON.
// Prints "idle" once it has caught up. REGISTER_ONLY=1 starts, registers the handler, and exits.
// Synthetic data only, local database only.
import pg from "pg";
import { EventRunner, onCinderEvent } from "../event-runner";

const pool = new pg.Pool({ connectionString: process.env.TEST_DB_URL!, max: 5 });
pool.on("error", () => {});
const crashOn = process.env.CRASH_ON!;

const handler = onCinderEvent({ kinds: "crash.test.event", name: "crashy" }, async (event) => {
  if (event.subject === crashOn) {
    process.kill(process.pid, "SIGKILL");
    await new Promise(() => {});
  }
  await pool.query(`insert into delivered (who, id, subject) values ('crash', $1, $2)`, [event.id, event.subject]);
});

const runner = new EventRunner({ pool, listen: process.env.TEST_DB_URL!, definitions: [handler], leaseMs: 1500, pollIntervalMs: 100, batchSize: 3, log: () => {} });
await runner.start();
if (process.env.REGISTER_ONLY === "1") {
  await runner.stop();
  await pool.end();
  process.exit(0);
}
// The lease of a killed predecessor expires after leaseMs; drain waits for it.
await runner.drain(20_000);
process.on("SIGTERM", async () => {
  await runner.stop();
  await pool.end();
  process.exit(0);
});
process.stdout.write("idle\n");
