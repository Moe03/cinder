import { describe, expect, test } from "bun:test";

// Two bundles of the shim on one page (a widget hot-swapping a new version of itself, or an embed pasted twice) share globalThis but
// each has its own classes. Each copy's getFirestore() must hand back an instance its own doc()/collection() accept.
describe("two copies of the docstore web shim on one page", () => {
  test("getFirestore() of each copy works with that copy's doc() and collection()", async () => {
    const first = await import("../api.ts?bundle=first" as string);
    const second = await import("../api.ts?bundle=second" as string);
    expect(first.Firestore).not.toBe(second.Firestore);

    const app = { name: "[DEFAULT]" };
    const db1 = first.getFirestore(app, "eu-data");
    const db2 = second.getFirestore(app, "eu-data");

    expect(db1).toBeInstanceOf(first.Firestore);
    expect(db2).toBeInstanceOf(second.Firestore);
    expect(second.doc(db2, "projects/agent1/threads/user1").path).toBe("projects/agent1/threads/user1");
    expect(second.collection(db2, "projects").path).toBe("projects");
    expect(first.doc(db1, "projects/agent1").path).toBe("projects/agent1");

    // Within one copy the instance is still cached.
    expect(second.getFirestore(app, "eu-data")).toBe(db2);
  });

  test("each copy keeps its own gateway URL, token provider and auth listeners", async () => {
    const first = await import("../config.ts?bundle=first" as string);
    const second = await import("../config.ts?bundle=second" as string);

    first.configureDocstoreWeb({ url: "wss://gateway-old.test/docstore/ws" });
    second.configureDocstoreWeb({ url: "wss://gateway-new.test/docstore/ws" });
    expect(first.resolveUrl("(default)")).toBe("wss://gateway-old.test/docstore/ws");
    expect(second.resolveUrl("(default)")).toBe("wss://gateway-new.test/docstore/ws");

    const firstToken = async () => "token-of-first-bundle";
    const secondToken = async () => "token-of-second-bundle";
    first.setDocstoreAuthTokenProvider(firstToken);
    second.setDocstoreAuthTokenProvider(secondToken);
    expect(first.getAuthTokenProvider()).toBe(firstToken);
    expect(second.getAuthTokenProvider()).toBe(secondToken);

    let firstCalls = 0;
    let secondCalls = 0;
    const offFirst = first.onAuthChanged(() => firstCalls++);
    const offSecond = second.onAuthChanged(() => secondCalls++);
    first.notifyDocstoreAuthChanged();
    expect([firstCalls, secondCalls]).toEqual([1, 0]);
    offFirst();
    offSecond();
  });
});
