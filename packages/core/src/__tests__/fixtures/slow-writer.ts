// A second server process for write-ordering tests: one DocStore on its own pool, driven line by line over stdin
// (JSON commands) so a test can hold a transaction open at an exact step while the parent process reads.
// Usage: bun slow-writer.ts <postgres url>. Replies one JSON line per command: {"ok":true,"res":...} or {"ok":false,"error":"..."}.
// Synthetic test data only.
import pg from "pg";
import { DocStore } from "../../index";

const url = process.argv[2];
if (!url) throw new Error("usage: slow-writer.ts <postgres url>");
const pool = new pg.Pool({ connectionString: url, max: 2 });
pool.on("error", () => {});
const store = new DocStore(pool);
let client: pg.PoolClient | null = null;

const reply = (x: unknown) => process.stdout.write(JSON.stringify(x) + "\n");

async function run(cmd: any): Promise<unknown> {
  switch (cmd.op) {
    case "begin":
      client = await pool.connect();
      await client.query("begin");
      return (await client.query(`select (extract(epoch from now()) * 1000000)::bigint::text as us`)).rows[0].us;
    case "read":
      return store.get(cmd.path, client!);
    case "write":
      return store._apply(client!, store._prepare(cmd.ops));
    case "commit":
      await client!.query("commit");
      client!.release();
      client = null;
      return null;
    case "auto":
      return store.commit(cmd.ops);
    case "sql":
      return (await (client ?? pool).query(cmd.text)).rows;
    case "exit":
      await pool.end();
      process.exit(0);
  }
  throw new Error(`unknown op ${cmd.op}`);
}

for await (const line of console) {
  if (!line.trim()) continue;
  try {
    reply({ ok: true, res: await run(JSON.parse(line)) });
  } catch (e: any) {
    reply({ ok: false, error: String(e?.message ?? e) });
  }
}
await pool.end();
