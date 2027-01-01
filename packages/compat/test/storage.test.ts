// Compat Storage on a local cinder storage handler: v8 references, upload tasks (put / putString, on(), then,
// cancel), metadata, list, delete and errors. Skipped without a local Postgres.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { pgGate } from "@cinderdb/core/testing";
import * as st from "@cinderdb/storage/web";
import firebase, { getModularInstance } from "../src/index";
import { startStack, type Stack } from "./stack";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });

let stack: Stack;
let app: ReturnType<typeof firebase.initializeApp>;
let storage: firebase.storage.Storage;
let n = 0;
const dir = () => `t${Date.now().toString(36)}${++n}`;
const codeOf = async (fn: () => unknown) => {
  try {
    await fn();
    return "ok";
  } catch (e: any) {
    return e?.code ?? String(e);
  }
};

beforeAll(async () => {
  stack = await startStack();
  app = firebase.initializeApp(stack.config, "compat-storage");
  storage = app.storage();
  await app.auth().createUserWithEmailAndPassword("storage-user@example.com", "storage-password-1");
}, 30000);

afterAll(async () => {
  await app?.delete().catch(() => {});
  await stack?.close();
});

describe("instances and references", () => {
  test("app.storage() is cached per bucket and wraps getStorage", () => {
    expect(app.storage()).toBe(storage);
    expect(firebase.storage(app)).toBe(storage);
    expect(storage.app).toBe(app);
    // @cinderdb/storage/web's getStorage returns a fresh plain object per call (Firebase caches one per bucket), so
    // compat keeps its own per-bucket instance and the delegate matches getStorage field by field.
    expect(getModularInstance(storage)).toMatchObject({ app: getModularInstance(app), bucket: st.getStorage(getModularInstance(app)).bucket });
    const other = app.storage("gs://other-bucket");
    expect(other).not.toBe(storage);
    expect(app.storage("gs://other-bucket")).toBe(other);
    expect(other.ref().bucket).toBe("other-bucket");
    expect(storage.ref().bucket).toBe(stack.config.storageBucket);
  });

  test("ref, child, parent, root, name, fullPath, toString", () => {
    const r = storage.ref("images/cats/tom.png");
    expect(r.name).toBe("tom.png");
    expect(r.fullPath).toBe("images/cats/tom.png");
    expect(r.parent!.fullPath).toBe("images/cats");
    expect(r.root.fullPath).toBe("");
    expect(r.root.parent).toBeNull();
    expect(storage.ref().child("images").child("cats/tom.png").fullPath).toBe("images/cats/tom.png");
    expect(storage.ref("/a//b/").fullPath).toBe("a/b");
    expect(r.toString()).toBe(`gs://${stack.config.storageBucket}/images/cats/tom.png`);
    expect(r.storage).toBe(storage);
    expect(getModularInstance(r)).toBeInstanceOf(st.StorageReference);
  });

  test("refFromURL takes gs:// and http(s) URLs; ref() refuses URLs", () => {
    expect(storage.refFromURL(`gs://${stack.config.storageBucket}/a/b.txt`).fullPath).toBe("a/b.txt");
    expect(storage.refFromURL("gs://elsewhere/x").bucket).toBe("elsewhere");
    expect(storage.refFromURL(`https://firebasestorage.googleapis.com/v0/b/${stack.config.storageBucket}/o/a%2Fb.txt?alt=media`).fullPath).toBe("a/b.txt");
    expect(() => storage.refFromURL("ftp://x/y")).toThrow(expect.objectContaining({ code: "storage/invalid-argument" }));
    expect(() => storage.ref("gs://bucket/path")).toThrow(expect.objectContaining({ code: "storage/invalid-argument" }));
  });

  test("operations on the root reference throw storage/invalid-root-operation synchronously", () => {
    const root = storage.ref();
    for (const fn of [() => root.put(new Uint8Array([1])), () => root.putString("x"), () => root.delete(), () => root.getDownloadURL(), () => root.getMetadata(), () => root.updateMetadata({})]) {
      expect(fn).toThrow(expect.objectContaining({ code: "storage/invalid-root-operation" }));
    }
  });

  test("useEmulator(host, port) points the Storage at a local Cinder storage server, as connectStorageEmulator", async () => {
    const dead = { ...stack.config, cinder: { ...stack.config.cinder, storageUrl: "http://127.0.0.1:9/storage" } };
    const other = firebase.initializeApp(dead, "compat-storage-emu");
    try {
      await other.auth().signInWithEmailAndPassword("storage-user@example.com", "storage-password-1");
      const st2 = other.storage();
      st2.useEmulator(...stack.emulators.storage);
      const snap = await st2.ref(`${dir()}/emu.txt`).putString("via useEmulator");
      expect(snap.state).toBe("success");
      expect(await (await fetch(await snap.ref.getDownloadURL())).text()).toBe("via useEmulator");
    } finally {
      await other.delete();
    }
  });

  test("retry times are settable", () => {
    storage.setMaxUploadRetryTime(1234);
    storage.setMaxOperationRetryTime(4321);
    expect(storage.maxUploadRetryTime).toBe(1234);
    expect(storage.maxOperationRetryTime).toBe(4321);
  });
});

describe("uploads", () => {
  test("put: then resolves a v8 snapshot whose task and ref are the compat objects", async () => {
    const ref = storage.ref(`${dir()}/bytes.bin`);
    const task = ref.put(new Uint8Array([1, 2, 3, 4]), { contentType: "application/octet-stream", customMetadata: { k: "v" } });
    const snap = await task;
    expect(snap.state).toBe(firebase.storage.TaskState.SUCCESS);
    expect(snap.bytesTransferred).toBe(4);
    expect(snap.totalBytes).toBe(4);
    expect(snap.task).toBe(task);
    expect(snap.ref.fullPath).toBe(ref.fullPath);
    expect(snap.ref).toBeInstanceOf(firebase.storage.Reference);
    expect(snap.metadata.customMetadata).toEqual({ k: "v" });
    expect(task.snapshot.state).toBe("success");
    const url = await snap.ref.getDownloadURL();
    expect(Array.from(new Uint8Array(await (await fetch(url)).arrayBuffer()))).toEqual([1, 2, 3, 4]);
  });

  test("putString in all four formats stores the same bytes", async () => {
    const d = dir();
    const text = "héllo, wörld";
    const b64 = Buffer.from(text).toString("base64");
    const cases: Array<[firebase.storage.StringFormat, string]> = [
      [firebase.storage.StringFormat.RAW, text],
      [firebase.storage.StringFormat.BASE64, b64],
      [firebase.storage.StringFormat.BASE64URL, b64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")],
      [firebase.storage.StringFormat.DATA_URL, `data:text/plain;charset=utf-8;base64,${b64}`],
    ];
    for (const [format, value] of cases) {
      const snap = await storage.ref(`${d}/${format}.txt`).putString(value, format);
      const body = await (await fetch(await snap.ref.getDownloadURL())).text();
      expect([format, body]).toEqual([format, text]);
    }
    const meta = await storage.ref(`${d}/data_url.txt`).getMetadata();
    // The data URL's whole media type is sent; the server stores it in the normalised HTTP form.
    expect(meta.contentType).toMatch(/^text\/plain; ?charset=utf-8$/);
    expect(await codeOf(() => storage.ref(`${d}/bad.txt`).putString("not base64!", "base64"))).toBe("storage/invalid-format");
    expect(await codeOf(() => storage.ref(`${d}/bad.txt`).putString("data:nope", "data_url"))).toBe("storage/invalid-format");
    expect(await codeOf(() => storage.ref(`${d}/bad.txt`).putString("x", "hex" as never))).toBe("storage/invalid-argument");
  });

  test("on(): observer and callback forms, a subscribe function without callbacks, complete after success", async () => {
    const ref = storage.ref(`${dir()}/observed.bin`);
    const task = ref.put(new Uint8Array(64 * 1024));
    const states: string[] = [];
    let completed = 0;
    const subscribe = task.on(firebase.storage.TaskEvent.STATE_CHANGED);
    expect(typeof subscribe).toBe("function");
    const off = (subscribe as (o: object) => () => void)({ next: (s: firebase.storage.UploadTaskSnapshot) => states.push(s.state), complete: () => completed++ });
    expect(typeof off).toBe("function");
    task.on("state_changed", null, null, () => completed++);
    await task;
    await new Promise((r) => setTimeout(r, 10));
    expect(completed).toBe(2);
    expect(states.every((s) => s === "running" || s === "paused")).toBe(true);
    expect(() => task.on("bogus" as never, () => {})).toThrow(expect.objectContaining({ code: "storage/invalid-argument" }));
  });

  test("cancel rejects the task with storage/canceled and calls the error observer", async () => {
    const task = storage.ref(`${dir()}/cancelled.bin`).put(new Uint8Array(4 * 1024 * 1024));
    let errorCode = "";
    task.on("state_changed", () => {}, (e) => (errorCode = (e as { code: string }).code));
    expect(task.cancel()).toBe(true);
    expect(await codeOf(() => task)).toBe("storage/canceled");
    await new Promise((r) => setTimeout(r, 10));
    expect(errorCode).toBe("storage/canceled");
    expect(task.snapshot.state).toBe("canceled");
    expect(await task.catch((e) => e.code)).toBe("storage/canceled");
  });
});

describe("metadata, list and delete", () => {
  test("getMetadata and updateMetadata (null deletes a custom key)", async () => {
    const ref = storage.ref(`${dir()}/meta.txt`);
    await ref.putString("x", "raw", { contentType: "text/plain", customMetadata: { a: "1", b: "2" } });
    const m = await ref.getMetadata();
    expect(m).toMatchObject({ name: "meta.txt", fullPath: ref.fullPath, bucket: ref.bucket, size: 1, contentType: "text/plain", customMetadata: { a: "1", b: "2" } });
    expect(m.ref!.fullPath).toBe(ref.fullPath);
    expect(m.ref).toBeInstanceOf(firebase.storage.Reference);
    const u = await ref.updateMetadata({ cacheControl: "public, max-age=60", customMetadata: { a: null as never, c: "3" } });
    expect(u.cacheControl).toBe("public, max-age=60");
    expect(u.customMetadata).toEqual({ b: "2", c: "3" });
  });

  test("list pages through items and prefixes; listAll gets them all", async () => {
    const d = dir();
    await Promise.all(["a", "b", "c", "d", "e"].map((x) => storage.ref(`${d}/${x}.txt`).putString(x)));
    await storage.ref(`${d}/sub/deep.txt`).putString("deep");
    const page1 = await storage.ref(d).list({ maxResults: 2 });
    expect(page1.items.map((r) => r.name)).toEqual(["a.txt", "b.txt"]);
    expect(page1.nextPageToken).toBeTruthy();
    expect(page1.items[0]).toBeInstanceOf(firebase.storage.Reference);
    const page2 = await storage.ref(d).list({ maxResults: 2, pageToken: page1.nextPageToken });
    expect(page2.items.map((r) => r.name)).toEqual(["c.txt", "d.txt"]);
    const all = await storage.ref(d).listAll();
    expect(all.items.map((r) => r.name)).toEqual(["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]);
    expect(all.prefixes.map((r) => r.fullPath)).toEqual([`${d}/sub`]);
    expect(await codeOf(() => storage.ref(d).list({ maxResults: 0 }))).toBe("storage/invalid-argument");
  });

  test("delete, then the object is gone: storage/object-not-found", async () => {
    const ref = storage.ref(`${dir()}/gone.txt`);
    await ref.putString("bye");
    await ref.delete();
    expect(await codeOf(() => ref.getDownloadURL())).toBe("storage/object-not-found");
    expect(await codeOf(() => ref.getMetadata())).toBe("storage/object-not-found");
    expect(await codeOf(() => ref.delete())).toBe("storage/object-not-found");
  });

  test("signed out, the server refuses: storage/unauthorized", async () => {
    const other = firebase.initializeApp(stack.config, "compat-storage-anon");
    try {
      const ref = other.storage().ref(`${dir()}/anon.txt`);
      expect(await codeOf(() => ref.putString("x"))).toBe("storage/unauthorized");
      expect(await codeOf(() => ref.getDownloadURL())).toBe("storage/unauthorized");
    } finally {
      await other.delete();
    }
  });
});
