// One behaviour suite, run against every adapter: memory, fs, Bunny (fake) and S3 (fake with signature checks).
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { BunnyAdapter } from "../src/adapters/bunny";
import { FsAdapter } from "../src/adapters/fs";
import { MemoryAdapter } from "../src/adapters/memory";
import { S3Adapter } from "../src/adapters/s3";
import type { StorageAdapter } from "../src/adapters/types";
import { FakeBunny } from "./fakes/fake-bunny";
import { FakeS3 } from "./fakes/fake-s3";
import { text, tmpDir } from "./helpers";

interface Harness {
  name: string;
  setup(): Promise<StorageAdapter> | StorageAdapter;
  reset(): Promise<void> | void;
  teardown(): void;
}

const enc = (s: string) => new TextEncoder().encode(s);

function memoryHarness(): Harness {
  let a: MemoryAdapter;
  return { name: "memory", setup: () => (a = new MemoryAdapter()), reset: () => a.objects.clear(), teardown: () => undefined };
}

function fsHarness(): Harness {
  let t: ReturnType<typeof tmpDir>;
  let a: FsAdapter;
  return {
    name: "fs",
    setup: () => {
      t = tmpDir();
      return (a = new FsAdapter({ root: t.dir }));
    },
    reset: async () => {
      for (const i of (await a.list({})).items) await a.delete(i.key);
    },
    teardown: () => t.cleanup(),
  };
}

function bunnyHarness(): Harness {
  let fake: FakeBunny;
  let zone: ReturnType<FakeBunny["addZone"]>;
  return {
    name: "bunny",
    setup: () => {
      fake = new FakeBunny();
      zone = fake.addZone("synthetic-zone", "synthetic-zone-password");
      return new BunnyAdapter({ storageZone: "synthetic-zone", accessKey: "synthetic-zone-password", endpoint: fake.origin });
    },
    reset: () => zone.objects.clear(),
    teardown: () => fake.stop(),
  };
}

function s3Harness(): Harness {
  let fake: FakeS3;
  return {
    name: "s3",
    setup: () => {
      fake = new FakeS3();
      return new S3Adapter({
        bucket: "synthetic-bucket",
        endpoint: fake.origin,
        accessKeyId: fake.accessKeyId,
        secretAccessKey: fake.secretAccessKey,
      });
    },
    reset: () => fake.bucket("synthetic-bucket").clear(),
    teardown: () => fake.stop(),
  };
}

for (const h of [memoryHarness(), fsHarness(), bunnyHarness(), s3Harness()]) {
  describe(`adapter: ${h.name}`, () => {
    let a: StorageAdapter;
    beforeAll(async () => {
      a = await h.setup();
    });
    afterAll(() => h.teardown());
    beforeEach(() => h.reset());

    test("put / get / head / exists / delete, with content type", async () => {
      await a.put("dir/a file.txt", enc("hello"), { contentType: "text/plain" });
      expect(await a.exists("dir/a file.txt")).toBe(true);
      const got = await a.get("dir/a file.txt");
      expect(text(got!.body)).toBe("hello");
      expect(got!.info.contentType).toBe("text/plain");
      const info = await a.head("dir/a file.txt");
      expect(info!.size).toBe(5);
      expect(info!.key).toBe("dir/a file.txt");
      await a.delete("dir/a file.txt");
      expect(await a.exists("dir/a file.txt")).toBe(false);
      expect(await a.get("dir/a file.txt")).toBeNull();
      expect(await a.head("dir/a file.txt")).toBeNull();
      await a.delete("dir/a file.txt"); // missing: not an error
    });

    test("byte ranges are inclusive; open-ended ranges read to the end", async () => {
      await a.put("r.txt", enc("0123456789"));
      expect(text((await a.get("r.txt", { start: 2, end: 5 }))!.body)).toBe("2345");
      expect(text((await a.get("r.txt", { start: 7 }))!.body)).toBe("789");
      expect((await a.get("r.txt", { start: 2, end: 5 }))!.info.size).toBe(10);
    });

    test("empty objects exist", async () => {
      await a.put("empty.bin", new Uint8Array());
      expect(await a.exists("empty.bin")).toBe(true);
      expect((await a.get("empty.bin"))!.body.byteLength).toBe(0);
    });

    test("keys with spaces, unicode, plus, percent and question marks round trip", async () => {
      const keys = ["sp ace/x.txt", "uni/caf\u00e9 \u65e5\u672c.txt", "sym/a+b%20c?d#e&f=g.txt"];
      for (const k of keys) await a.put(k, enc(k));
      for (const k of keys) expect(text((await a.get(k))!.body)).toBe(k);
      expect((await a.list({})).items.map((i) => i.key).sort()).toEqual([...keys].sort());
    });

    test("list: string prefix (not only folders), sorted, delimiter, paging", async () => {
      await Promise.all(["p/a/1", "p/a/2", "p/b/3", "p/c", "pz/4", "q/5"].map((k) => a.put(k, enc(k))));
      expect((await a.list({ prefix: "p/" })).items.map((i) => i.key)).toEqual(["p/a/1", "p/a/2", "p/b/3", "p/c"]);
      expect((await a.list({ prefix: "p" })).items.map((i) => i.key)).toEqual(["p/a/1", "p/a/2", "p/b/3", "p/c", "pz/4"]);
      expect((await a.list({ prefix: "p/a/" })).items.length).toBe(2);
      const d = await a.list({ prefix: "p/", delimiter: "/" });
      expect(d.items.map((i) => i.key)).toEqual(["p/c"]);
      expect(d.prefixes).toEqual(["p/a/", "p/b/"]);
      const seen: string[] = [];
      let token: string | undefined;
      let pages = 0;
      do {
        const page = await a.list({ prefix: "p/", maxResults: 3, pageToken: token });
        seen.push(...page.items.map((i) => i.key));
        token = page.nextPageToken;
        pages++;
      } while (token);
      expect(seen).toEqual(["p/a/1", "p/a/2", "p/b/3", "p/c"]);
      expect(pages).toBe(2);
      expect((await a.list({ prefix: "nothing/" })).items).toEqual([]);
    });

    test("copy keeps or replaces content type", async () => {
      await a.put("src.txt", enc("copy me"), { contentType: "text/plain" });
      await a.copy("src.txt", "dst/one.txt");
      expect(text((await a.get("dst/one.txt"))!.body)).toBe("copy me");
      expect((await a.head("dst/one.txt"))!.contentType).toBe("text/plain");
      await a.copy("src.txt", "dst/two.txt", { contentType: "application/json" });
      expect((await a.head("dst/two.txt"))!.contentType).toBe("application/json");
      await expect(a.copy("missing", "x")).rejects.toMatchObject({ code: 404 });
    });

    test("overwrite replaces bytes", async () => {
      await a.put("o.txt", enc("v1"));
      await a.put("o.txt", enc("version 2"));
      expect(text((await a.get("o.txt"))!.body)).toBe("version 2");
      expect((await a.head("o.txt"))!.size).toBe(9);
    });

    if (h.name !== "bunny") {
      test("custom metadata round trips", async () => {
        expect(a.supportsCustomMetadata).toBe(true);
        await a.put("m.txt", enc("x"), { contentType: "text/plain", cacheControl: "no-store", metadata: { owner: "u1", firebasestoragedownloadtokens: "t-1" } });
        const info = await a.head("m.txt");
        expect(info!.metadata).toEqual({ owner: "u1", firebasestoragedownloadtokens: "t-1" });
        expect(info!.cacheControl).toBe("no-store");
        await a.copy("m.txt", "m2.txt", { contentType: "text/plain", metadata: { owner: "u2" } });
        expect((await a.head("m2.txt"))!.metadata).toEqual({ owner: "u2" });
      });

      test("MD5 is reported Cloud Storage style (base64)", async () => {
        await a.put("h.txt", enc("hash me"));
        const md5 = new Bun.CryptoHasher("md5").update("hash me").digest("base64");
        expect((await a.head("h.txt"))!.md5Hash).toBe(md5);
      });
    } else {
      test("custom metadata is refused, SHA-256 checksum is reported", async () => {
        expect(a.supportsCustomMetadata).toBe(false);
        await expect(a.put("m.txt", enc("x"), { metadata: { a: "b" } })).rejects.toMatchObject({ code: 501 });
        await a.put("h.txt", enc("hash me"));
        expect((await a.head("h.txt"))!.checksumSha256).toBe(new Bun.CryptoHasher("sha256").update("hash me").digest("hex").toUpperCase());
      });
    }
  });
}

describe("fs adapter specifics", () => {
  let t: ReturnType<typeof tmpDir>;
  let a: FsAdapter;
  beforeAll(() => {
    t = tmpDir();
    a = new FsAdapter({ root: t.dir });
  });
  afterAll(() => t.cleanup());

  test("keys never escape the root", async () => {
    for (const bad of ["../x", "a/../../x", "a//b", "a/", "./a", "a\\..\\b"]) {
      await expect(a.put(bad, enc("x"))).rejects.toMatchObject({ code: 400 });
    }
  });

  test("a key and keys below it cannot both exist (409), and deleting frees the path", async () => {
    await a.put("k/child", enc("c"));
    await expect(a.put("k", enc("k"))).rejects.toMatchObject({ code: 409 });
    await a.delete("k/child");
    await a.put("k", enc("k"));
    expect(text((await a.get("k"))!.body)).toBe("k");
  });

  test("objects survive a new adapter on the same root (it is real storage)", async () => {
    await a.put("persist/x.json", enc("{}"), { contentType: "application/json", metadata: { a: "1" } });
    const again = new FsAdapter({ root: t.dir });
    const info = await again.head("persist/x.json");
    expect(info!.contentType).toBe("application/json");
    expect(info!.metadata).toEqual({ a: "1" });
  });
});
