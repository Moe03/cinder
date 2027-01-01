// getFiles({ matchGlob }) with Cloud Storage's glob syntax, on the memory backend.
import { beforeAll, describe, expect, test } from "bun:test";
import { createStorage, memoryAdapter } from "../src/index";

const storage = createStorage({ adapter: memoryAdapter(), defaultBucket: "glob-test" });
const bucket = storage.bucket();
const names = ["a.txt", "a.png", "img/x.png", "img/y.jpg", "img/deep/z.png", "doc/b.txt", "doc/c1.txt", "doc/c2.txt", "doc/cc.txt"];

beforeAll(async () => {
  for (const n of names) await bucket.file(n).save(`body of ${n}`);
});

const glob = async (matchGlob: string, extra: Record<string, unknown> = {}) => (await bucket.getFiles({ matchGlob, ...extra }))[0].map((f) => f.name);

describe("getFiles with matchGlob", () => {
  test("* stays inside one folder, ** crosses folders", async () => {
    expect(await glob("*.txt")).toEqual(["a.txt"]);
    expect(await glob("img/*.png")).toEqual(["img/x.png"]);
    // "**/" also matches no folder at all, as in Cloud Storage ("a/**/b" matches "a/b").
    expect(await glob("**/*.png")).toEqual(["a.png", "img/deep/z.png", "img/x.png"]);
    expect(await glob("img/**")).toEqual(["img/deep/z.png", "img/x.png", "img/y.jpg"]);
  });

  test("?, [...] and {a,b}", async () => {
    expect(await glob("doc/c?.txt")).toEqual(["doc/c1.txt", "doc/c2.txt", "doc/cc.txt"]);
    expect(await glob("doc/c[0-9].txt")).toEqual(["doc/c1.txt", "doc/c2.txt"]);
    expect(await glob("img/*.{png,jpg}")).toEqual(["img/x.png", "img/y.jpg"]);
  });

  test("with a prefix, and paging applies to the matching names (the next page keeps the glob)", async () => {
    expect(await glob("**.txt", { prefix: "doc/" })).toEqual(["doc/b.txt", "doc/c1.txt", "doc/c2.txt", "doc/cc.txt"]);
    const [first, next] = await bucket.getFiles({ matchGlob: "doc/*.txt", maxResults: 2, autoPaginate: false });
    expect(first.map((f) => f.name)).toEqual(["doc/b.txt", "doc/c1.txt"]);
    expect(next).not.toBeNull();
    const [second] = await bucket.getFiles({ ...next!, autoPaginate: false });
    expect(second.map((f) => f.name)).toEqual(["doc/c2.txt", "doc/cc.txt"]);
  });
});
