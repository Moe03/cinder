// Generations, metagenerations, preconditions, CRC-32C, content encoding and language, events and streaming writes,
// through the admin API on every adapter that stores them (memory, fs, S3 against the local fake), plus Bunny's 501.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { BunnyAdapter } from "../src/adapters/bunny";
import { FsAdapter } from "../src/adapters/fs";
import { MemoryAdapter } from "../src/adapters/memory";
import { S3Adapter } from "../src/adapters/s3";
import type { StorageAdapter } from "../src/adapters/types";
import { createStorage, StorageApiError, type Storage } from "../src/admin";
import { crc32c, crc32cToBase64 } from "../src/crc32c";
import type { StorageEvent } from "../src/events";
import { FakeBunny } from "./fakes/fake-bunny";
import { FakeS3 } from "./fakes/fake-s3";
import { keysUnder, text, tmpDir } from "./helpers";

const MiB = 1024 * 1024;

async function code(p: Promise<unknown>): Promise<number | "ok"> {
  try {
    await p;
    return "ok";
  } catch (e) {
    return (e as StorageApiError).code;
  }
}

interface Backend {
  name: string;
  setup(): StorageAdapter;
  teardown(): void;
  clear(): Promise<void>;
  /** S3's compare-and-swap is on the ETag, which a metadata-only change does not move. */
  casDetectsMetadataRaces: boolean;
}

const backends: Backend[] = (() => {
  let fsDir: ReturnType<typeof tmpDir>;
  let mem: MemoryAdapter;
  let fsa: FsAdapter;
  let s3: FakeS3;
  return [
    {
      name: "memory",
      setup: () => (mem = new MemoryAdapter()),
      teardown: () => undefined,
      clear: async () => mem.objects.clear(),
      casDetectsMetadataRaces: true,
    },
    {
      name: "fs",
      setup: () => {
        fsDir = tmpDir();
        return (fsa = new FsAdapter({ root: fsDir.dir }));
      },
      teardown: () => fsDir.cleanup(),
      clear: async () => {
        for (const k of await keysUnder(fsa)) await fsa.delete(k);
      },
      casDetectsMetadataRaces: true,
    },
    {
      name: "s3",
      setup: () => {
        s3 = new FakeS3();
        return new S3Adapter({
          bucket: "synthetic-bucket",
          endpoint: s3.origin,
          accessKeyId: s3.accessKeyId,
          secretAccessKey: s3.secretAccessKey,
          partSizeBytes: 5 * MiB,
        });
      },
      teardown: () => s3.stop(),
      clear: async () => {
        s3.buckets.clear();
        s3.requests = [];
      },
      casDetectsMetadataRaces: false,
    },
  ];
})();

for (const b of backends) {
  describe(`generations and preconditions on ${b.name}`, () => {
    let storage: Storage;
    const events: StorageEvent[] = [];
    beforeAll(() => {
      storage = createStorage({ adapter: b.setup(), defaultBucket: "app.appspot.com", onEvent: (e) => void events.push(e) });
    });
    afterAll(() => b.teardown());
    beforeEach(async () => {
      await b.clear();
      events.length = 0;
    });
    const file = (name: string, opts?: any) => storage.bucket().file(name, opts);

    test("every write is a new generation with metageneration 1; metadata updates bump the metageneration only", async () => {
      const f = file("g/a.txt");
      await f.save("one", { contentType: "text/plain" });
      const [m1] = await f.getMetadata();
      expect(m1.generation).toMatch(/^\d{16,}$/);
      expect(m1.metageneration).toBe("1");
      expect(m1.crc32c).toBe(crc32cToBase64(crc32c(new TextEncoder().encode("one"))));
      await f.save("two");
      const [m2] = await f.getMetadata();
      expect(BigInt(m2.generation!)).toBeGreaterThan(BigInt(m1.generation!));
      expect(m2.metageneration).toBe("1");
      const [m3] = await f.setMetadata({ cacheControl: "no-cache", metadata: { k: "v" } });
      expect(m3.generation).toBe(m2.generation);
      expect(m3.metageneration).toBe("2");
      expect((await f.setMetadata({ metadata: { k: null } }))[0].metageneration).toBe("3");
      expect((await f.getMetadata())[0].metadata).toBeUndefined();
    });

    test("ifGenerationMatch: 0 creates only; a stale generation is refused with 412 conditionNotMet", async () => {
      const f = file("g/once.txt");
      expect(await code(f.save("first", { preconditionOpts: { ifGenerationMatch: 0 } }))).toBe("ok");
      const err = (await f.save("second", { preconditionOpts: { ifGenerationMatch: 0 } }).catch((e) => e)) as StorageApiError;
      expect(err).toBeInstanceOf(StorageApiError);
      expect(err.code).toBe(412);
      expect(err.errors[0].reason).toBe("conditionNotMet");
      expect(text((await f.download())[0])).toBe("first");
      const [md] = await f.getMetadata();
      expect(await code(f.save("third", { ifGenerationMatch: md.generation }))).toBe("ok");
      expect(await code(f.save("fourth", { ifGenerationMatch: md.generation }))).toBe(412);
      expect(await code(f.save("x", { ifGenerationNotMatch: 0 }))).toBe("ok");
      expect(await code(file("g/missing.txt").save("x", { ifGenerationNotMatch: 0 }))).toBe(412);
      expect(await code(file("g/missing.txt").save("x", { ifMetagenerationMatch: 1 }))).toBe(412);
      expect(await code(f.save("x", { ifGenerationMatch: "abc" }))).toBe(400);
    });

    test("concurrent creates with ifGenerationMatch: 0: exactly one wins", async () => {
      const results = await Promise.all(Array.from({ length: 12 }, (_, i) => code(file("g/race.txt").save(`writer ${i}`, { preconditionOpts: { ifGenerationMatch: 0 } }))));
      expect(results.filter((r) => r === "ok")).toHaveLength(1);
      expect(results.filter((r) => r === 412)).toHaveLength(11);
      expect(events.filter((e) => e.kind === "storage.object.finalized")).toHaveLength(1);
    });

    test("setMetadata and delete honour metageneration and generation preconditions", async () => {
      const f = file("g/meta.txt");
      await f.save("x");
      expect(await code(f.setMetadata({ cacheControl: "a" }, { ifMetagenerationMatch: 2 }))).toBe(412);
      expect(await code(f.setMetadata({ cacheControl: "a" }, { ifMetagenerationMatch: 1 }))).toBe("ok");
      expect(await code(f.setMetadata({ cacheControl: "b" }, { ifMetagenerationNotMatch: 2 }))).toBe(412);
      const [md] = await f.getMetadata();
      expect(await code(f.delete({ ifGenerationMatch: String(BigInt(md.generation!) - 1n) }))).toBe(412);
      expect((await f.exists())[0]).toBe(true);
      expect(await code(f.delete({ ifGenerationMatch: md.generation }))).toBe("ok");
      expect((await f.exists())[0]).toBe(false);
    });

    test("instancePreconditionOpts on the File apply to its writes", async () => {
      await file("g/inst.txt").save("v1");
      const guarded = file("g/inst.txt", { preconditionOpts: { ifGenerationMatch: 0 } });
      expect(guarded.instancePreconditionOpts).toEqual({ ifGenerationMatch: 0 });
      expect(await code(guarded.save("v2"))).toBe(412);
    });

    test("a File addressing an old generation reads 404 after an overwrite", async () => {
      const f = file("g/ver.txt");
      await f.save("v1");
      const [m1] = await f.getMetadata();
      const pinned = file("g/ver.txt", { generation: m1.generation });
      expect(text((await pinned.download())[0])).toBe("v1");
      await f.save("v2");
      expect(await code(pinned.download())).toBe(404);
      expect(await code(pinned.getMetadata())).toBe(404);
      expect((await pinned.exists())[0]).toBe(false);
    });

    test("copy is a new generation of the destination; its preconditions apply to the destination", async () => {
      const src = file("g/src.txt");
      await src.save("payload", { metadata: { contentLanguage: "de", contentEncoding: "identity", metadata: { a: "1" } } });
      const [dest] = await src.copy("g/dst.txt");
      const [dm] = await dest.getMetadata();
      expect(dm.metageneration).toBe("1");
      expect(dm.contentLanguage).toBe("de");
      expect(dm.metadata).toEqual({ a: "1" });
      expect(dm.generation).not.toBe((await src.getMetadata())[0].generation);
      expect(await code(src.copy("g/dst.txt", { preconditionOpts: { ifGenerationMatch: 0 } }))).toBe(412);
    });

    test("contentEncoding and contentLanguage are stored, reported and cleared with null", async () => {
      const f = file("g/enc.txt");
      await f.save("abc", { contentType: "text/plain", metadata: { contentEncoding: "identity", contentLanguage: "fr" } });
      let [md] = await f.getMetadata();
      expect(md.contentEncoding).toBe("identity");
      expect(md.contentLanguage).toBe("fr");
      [md] = await f.setMetadata({ contentLanguage: null, contentEncoding: null });
      expect(md.contentLanguage).toBeUndefined();
      expect(md.contentEncoding).toBeUndefined();
      expect(text((await f.download())[0])).toBe("abc");
    });

    test("gzip bytes come back as stored (no transparent decompression)", async () => {
      const raw = Bun.gzipSync(new TextEncoder().encode("hello hello hello"));
      const f = file("g/z.txt.gz");
      await f.save(raw, { contentType: "text/plain", metadata: { contentEncoding: "gzip" } });
      const [buf] = await f.download();
      expect(new Uint8Array(buf)).toEqual(new Uint8Array(raw));
      expect((await f.getMetadata())[0].contentEncoding).toBe("gzip");
    });

    test("custom metadata keys starting with x-cinder- are reserved", async () => {
      expect(await code(file("g/r.txt").save("x", { metadata: { metadata: { "x-cinder-generation": "1" } } }))).toBe(400);
    });

    test("one event per finalize, metadata update and delete; move is a finalize plus a delete", async () => {
      const f = file("ev/a.txt");
      await f.save("x");
      await f.setMetadata({ metadata: { k: "v" } });
      await f.move("ev/b.txt");
      await file("ev/b.txt").delete();
      expect(events.map((e) => `${e.kind} ${e.subject}`)).toEqual([
        "storage.object.finalized app.appspot.com/ev/a.txt",
        "storage.object.metadataUpdated app.appspot.com/ev/a.txt",
        "storage.object.finalized app.appspot.com/ev/b.txt",
        "storage.object.deleted app.appspot.com/ev/a.txt",
        "storage.object.deleted app.appspot.com/ev/b.txt",
      ]);
      const fin = events[0].data;
      expect(fin).toMatchObject({ kind: "storage#object", bucket: "app.appspot.com", name: "ev/a.txt", size: "1", metageneration: "1", storageClass: "STANDARD" });
      expect(fin.id).toBe(`app.appspot.com/ev/a.txt/${fin.generation}`);
      expect(events[1].data.metageneration).toBe("2");
      expect(events[1].data.metadata).toEqual({ k: "v" });
      expect(events[4].data.timeDeleted).toBeDefined();
    });

    test("a failing event sink is retried, then the write rejects with eventNotRecorded", async () => {
      let calls = 0;
      const failing = createStorage({
        adapter: storage.adapter,
        defaultBucket: "app.appspot.com",
        onEvent: () => {
          calls++;
          throw new Error("outbox down");
        },
      });
      const err: any = await failing.bucket().file("ev/fail.txt").save("x").catch((e) => e);
      expect(calls).toBe(3);
      expect(err.eventNotRecorded).toBe(true);
      expect((await failing.bucket().file("ev/fail.txt").exists())[0]).toBe(true);
    });

    test("createWriteStream streams a large object with backpressure and stores the right bytes", async () => {
      const f = file("w/big.bin");
      const ws = f.createWriteStream({ contentType: "application/octet-stream" });
      const part = new Uint8Array(MiB).map((_, i) => i & 0xff);
      let crc = 0;
      await new Promise<void>((resolve, reject) => {
        ws.on("finish", resolve);
        ws.on("error", reject);
        let i = 0;
        const pump = () => {
          while (i < 12) {
            crc = crc32c(part, crc);
            i++;
            if (!ws.write(part)) return void ws.once("drain", pump);
          }
          ws.end();
        };
        pump();
      });
      const [md] = await f.getMetadata();
      expect(md.size).toBe(String(12 * MiB));
      const [buf] = await f.download();
      expect(crc32cToBase64(crc32c(buf))).toBe(crc32cToBase64(crc));
      if (b.name !== "s3") expect(md.crc32c).toBe(crc32cToBase64(crc));
      expect(events.filter((e) => e.kind === "storage.object.finalized")).toHaveLength(1);
    });

    test("createWriteStream with a failing precondition emits a 412 error and stores nothing new", async () => {
      await file("w/exists.bin").save("old");
      const ws = file("w/exists.bin").createWriteStream({ preconditionOpts: { ifGenerationMatch: 0 } });
      const err: any = await new Promise((resolve) => {
        ws.on("error", resolve);
        ws.end(Buffer.from("new"));
      });
      expect(err.code).toBe(412);
      expect(text((await file("w/exists.bin").download())[0])).toBe("old");
    });

    test("createReadStream streams ranges", async () => {
      await file("w/r.txt").save("0123456789");
      const chunks: Buffer[] = [];
      for await (const c of file("w/r.txt").createReadStream({ start: 2, end: 5 })) chunks.push(c as Buffer);
      expect(Buffer.concat(chunks).toString()).toBe("2345");
    });

    if (b.casDetectsMetadataRaces) {
      test("concurrent setMetadata calls do not lose each other's keys", async () => {
        const f = file("g/merge.txt");
        await f.save("x");
        await Promise.all(Array.from({ length: 6 }, (_, i) => f.setMetadata({ metadata: { [`k${i}`]: String(i) } })));
        const [md] = await f.getMetadata();
        expect(Object.keys(md.metadata ?? {}).sort()).toEqual(["k0", "k1", "k2", "k3", "k4", "k5"]);
        expect(md.metageneration).toBe("7");
      });
    }
  });
}

describe("S3 specifics", () => {
  let s3: FakeS3;
  let storage: Storage;
  beforeAll(() => {
    s3 = new FakeS3();
    storage = createStorage({
      adapter: new S3Adapter({ bucket: "synthetic-bucket", endpoint: s3.origin, accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey, partSizeBytes: 5 * MiB }),
      defaultBucket: "app.appspot.com",
    });
  });
  afterAll(() => s3.stop());

  test("generation and checksum live in reserved x-amz-meta-x-cinder-* headers, hidden from custom metadata", async () => {
    await storage.bucket().file("h.txt").save("x", { metadata: { metadata: { mine: "1" } } });
    const o = s3.bucket("synthetic-bucket").get("app.appspot.com/h.txt")!;
    expect(Object.keys(o.meta).sort()).toEqual(["mine", "x-cinder-crc32c", "x-cinder-generation", "x-cinder-metageneration"]);
    expect((await storage.bucket().file("h.txt").getMetadata())[0].metadata).toEqual({ mine: "1" });
  });

  test("writes past one part go multipart; a failed precondition at completion leaves nothing behind", async () => {
    s3.requests = [];
    const ws = storage.bucket().file("mp.bin").createWriteStream();
    await new Promise<void>((resolve, reject) => {
      ws.on("finish", resolve);
      ws.on("error", reject);
      ws.end(new Uint8Array(11 * MiB));
    });
    expect(s3.requests.some((r) => r.query.includes("uploads"))).toBe(true);
    expect(s3.requests.filter((r) => r.query.includes("partNumber"))).toHaveLength(3);
    expect((await storage.bucket().file("mp.bin").getMetadata())[0].size).toBe(String(11 * MiB));
    const ws2 = storage.bucket().file("mp.bin").createWriteStream({ preconditionOpts: { ifGenerationMatch: 0 } });
    const err: any = await new Promise((resolve) => {
      ws2.on("error", resolve);
      ws2.end(new Uint8Array(11 * MiB));
    });
    expect(err.code).toBe(412);
    expect(s3.uploads.size).toBe(0);
  });
});

describe("Bunny (no conditional writes)", () => {
  let fake: FakeBunny;
  let storage: Storage;
  beforeAll(() => {
    fake = new FakeBunny();
    fake.addZone("synthetic-zone", "synthetic-zone-password");
    storage = createStorage({ adapter: new BunnyAdapter({ storageZone: "synthetic-zone", accessKey: "synthetic-zone-password", endpoint: fake.origin }), defaultBucket: "app.appspot.com" });
  });
  afterAll(() => fake.stop());

  test("preconditions, contentEncoding and contentLanguage are refused with 501 instead of being ignored", async () => {
    const f = storage.bucket().file("b.txt");
    expect(await code(f.save("x", { preconditionOpts: { ifGenerationMatch: 0 } }))).toBe(501);
    expect(await code(f.save("x", { metadata: { contentLanguage: "en" } }))).toBe(501);
    await f.save("x");
    expect((await f.getMetadata())[0].generation).toMatch(/^\d+$/);
    expect(await code(f.delete({ ifGenerationMatch: 1 }))).toBe(501);
  });
});
