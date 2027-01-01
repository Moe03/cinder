// The WebChannel transport at the protocol level (raw HTTP, no SDK): handshake framing, authentication inside the
// handshake body, error messages, resending unacknowledged arrays on a new back channel, long polling, unknown and
// terminated sessions. The browser SDK itself is tested in browser-sdk.test.ts.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { pgGate } from "@cinderdb/core/testing";
import { startCinder, ADMIN_TOKEN, type Cinder } from "./harness";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });
const DB = "projects/demo-wire/databases/(default)";

/** Splits a `<len>\n<json>` chunk stream into the JSON values. */
function chunks(text: string): any[] {
  const out: any[] = [];
  let i = 0;
  while (i < text.length) {
    const nl = text.indexOf("\n", i);
    if (nl < 0) break;
    const n = Number(text.slice(i, nl));
    out.push(JSON.parse(text.slice(nl + 1, nl + 1 + n)));
    i = nl + 1 + n;
  }
  return out;
}

describe("WebChannel protocol", () => {
  let c: Cinder;
  let base: string;
  beforeAll(async () => {
    c = await startCinder({
      authenticate: async (t) => (t === "good-user-token" ? { uid: "u1", claims: {}, expiresAt: Date.now() + 3600_000 } : null),
      policy: { check: async (ctx: any) => ctx.uid === "u1" },
      webchannel: { longPollMs: 300 },
    });
    base = `http://127.0.0.1:${c.port}/google.firestore.v1.Firestore`;
  });
  afterAll(async () => {
    await c?.close();
  });

  const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
  async function handshake(method: "Listen" | "Write", headers: string, msgs: unknown[]) {
    const body: Record<string, string> = { headers, count: String(msgs.length), ofs: "0" };
    msgs.forEach((m, i) => (body[`req${i}___data__`] = JSON.stringify(m)));
    const r = await fetch(`${base}/${method}/channel?VER=8&database=${encodeURIComponent(DB)}&RID=1&CVER=22&zx=a&t=1`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://app.example" },
      body: form(body),
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe("http://app.example");
    expect(r.headers.get("access-control-allow-credentials")).toBe("true");
    const [[[id, c0]]] = chunks(await r.text());
    expect(id).toBe(0);
    expect(c0[0]).toBe("c");
    expect(c0.slice(2)).toEqual(["", 8, 12, 30000]);
    return c0[1] as string;
  }
  /** Reads a back channel until `until` holds for the arrays seen, then aborts it. */
  async function back(method: string, sid: string, aid: number, until: (arrays: any[]) => boolean, ci = "0") {
    const ac = new AbortController();
    const r = await fetch(`${base}/${method}/channel?VER=8&database=${encodeURIComponent(DB)}&RID=rpc&SID=${encodeURIComponent(sid)}&AID=${aid}&CI=${ci}&TYPE=xmlhttp&zx=b&t=1`, { signal: ac.signal });
    expect(r.status).toBe(200);
    const reader = r.body!.getReader();
    let text = "";
    const arrays: any[] = [];
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
      arrays.length = 0;
      for (const ch of chunks(text)) arrays.push(...ch);
      if (until(arrays)) break;
    }
    ac.abort();
    return arrays;
  }

  test("an invalid token in the handshake headers ends the stream with UNAUTHENTICATED, never anonymous", async () => {
    const sid = await handshake("Listen", "Authorization:Bearer forged\r\nContent-Type:text/plain\r\n", [{ database: DB, addTarget: { documents: { documents: [`${DB}/documents/a/b`] }, targetId: 2 } }]);
    const arrays = await back("Listen", sid, 0, (a) => a.length > 0);
    expect(arrays[0][1][0].error).toMatchObject({ status: "UNAUTHENTICATED" });
  });

  test("the caller authenticated in the handshake is judged by the policy", async () => {
    const target = (id: number) => ({ database: DB, addTarget: { documents: { documents: [`${DB}/documents/notes/n1`] }, targetId: id } });
    const anon = await handshake("Listen", "", [target(2)]);
    const denied = await back("Listen", anon, 0, (a) => a.some((x) => x[1][0]?.targetChange?.targetChangeType === "REMOVE"));
    expect(denied.find((x) => x[1][0]?.targetChange?.targetChangeType === "REMOVE")[1][0].targetChange.cause.code).toBe(7);
    const user = await handshake("Listen", "Authorization:Bearer good-user-token\r\n", [target(2)]);
    const ok = await back("Listen", user, 0, (a) => a.some((x) => x[1][0]?.targetChange?.targetChangeType === "CURRENT"));
    expect(ok.map((x) => x[1][0]?.targetChange?.targetChangeType).filter(Boolean)).toContain("CURRENT");
  });

  test("unacknowledged arrays are sent again on the next back channel; acknowledged ones are not", async () => {
    const sid = await handshake("Write", `Authorization:Bearer ${ADMIN_TOKEN}\r\n`, [{ database: DB }]);
    const first = await back("Write", sid, 0, (a) => a.length >= 1);
    expect(first[0][0]).toBe(1);
    expect(first[0][1][0].streamToken).toBeTruthy();
    // The client never acknowledged array 1 (AID=0): a new back channel repeats it.
    const again = await back("Write", sid, 0, (a) => a.length >= 1);
    expect(again[0]).toEqual(first[0]);
    // A forward request with a commit, acknowledging array 1.
    const r = await fetch(`${base}/Write/channel?VER=8&database=${encodeURIComponent(DB)}&SID=${encodeURIComponent(sid)}&RID=2&AID=1&zx=c&t=1`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ count: "1", ofs: "1", req0___data__: JSON.stringify({ streamToken: first[0][1][0].streamToken, writes: [{ update: { name: `${DB}/documents/wc/x`, fields: { a: { integerValue: "1" } } } }] }) }),
    });
    const [ack] = chunks(await r.text());
    expect(ack[0]).toBe(0); // no back channel open at that moment
    // Long polling: the commit result arrives, then the response ends.
    const res = await back("Write", sid, 1, (a) => a.some((x) => x[1][0]?.writeResults), "1");
    expect(res.every((x) => x[0] > 1)).toBe(true);
    expect(res.find((x) => x[1][0]?.writeResults)[1][0].writeResults[0].updateTime).toBeTruthy();
    // A retried forward request (same ofs) is not applied twice.
    const dup = await fetch(`${base}/Write/channel?VER=8&database=${encodeURIComponent(DB)}&SID=${encodeURIComponent(sid)}&RID=3&AID=2&zx=d&t=1`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ count: "1", ofs: "1", req0___data__: JSON.stringify({ writes: [{ delete: `${DB}/documents/wc/x` }] }) }),
    });
    expect(dup.status).toBe(200);
    const { rows } = await c.db.pool.query("select deleted from docstore_docs where path = 'wc/x'");
    expect(rows[0].deleted).toBe(false);
  });

  test("a long poll with nothing to send ends with a noop", async () => {
    const sid = await handshake("Write", `Authorization:Bearer ${ADMIN_TOKEN}\r\n`, [{ database: DB }]);
    await back("Write", sid, 0, (a) => a.length >= 1, "1");
    const t0 = Date.now();
    const idle = await back("Write", sid, 1, () => false, "1");
    expect(idle.map((x) => x[1][0])).toEqual(["noop"]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
  });

  test("unknown and terminated sessions answer 400 Unknown SID; messages out of order are refused", async () => {
    const r = await fetch(`${base}/Listen/channel?VER=8&SID=nope&RID=rpc&AID=0&CI=0&TYPE=xmlhttp`);
    expect(r.status).toBe(400);
    expect(await r.text()).toBe("Unknown SID");
    const sid = await handshake("Write", `Authorization:Bearer ${ADMIN_TOKEN}\r\n`, [{ database: DB }]);
    const gap = await fetch(`${base}/Write/channel?VER=8&SID=${encodeURIComponent(sid)}&RID=2&AID=0`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ count: "1", ofs: "5", req0___data__: "{}" }),
    });
    expect(gap.status).toBe(400);
    await fetch(`${base}/Write/channel?VER=8&SID=${encodeURIComponent(sid)}&RID=3&TYPE=terminate`);
    const after = await fetch(`${base}/Write/channel?VER=8&SID=${encodeURIComponent(sid)}&RID=rpc&AID=0&CI=0&TYPE=xmlhttp`);
    expect(after.status).toBe(400);
  });

  test("malformed handshakes are refused", async () => {
    const bad = await fetch(`${base}/Listen/channel?VER=8&RID=1`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ count: "1", ofs: "0", req0___data__: "{not json" }) });
    expect(bad.status).toBe(400);
    const wrongVer = await fetch(`${base}/Listen/channel?VER=7&RID=1`, { method: "POST", body: "count=0&ofs=0" });
    expect(wrongVer.status).toBe(400);
    const unknownField = await fetch(`${base}/Listen/channel?VER=8&RID=1`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ count: "1", ofs: "0", req0___data__: JSON.stringify({ nope: 1 }) }) });
    expect(unknownField.status).toBe(400);
  });
});
