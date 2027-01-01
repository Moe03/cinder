// Events must come from the target's own Firestore project and database (security review N6): a crafted POST to a
// relay, or an event of another project or database on the same topic, is a decode error (dead letter).

import { describe, expect, test } from "bun:test";
import { CdcDecodeError, decodeMessage } from "../event-decode";
import { encodeDocumentEventData, microsToTs, synthMessage } from "../event-encode";

const T = 1_767_225_600_000_000;
const msg = (o: { project?: string; database?: string } = {}) => synthMessage({ path: "users/u1", kind: "upsert", srcMicros: T, fields: { n: { integerValue: "1" } }, ...o });

describe("event origin", () => {
  test("events of the target's project and database decode", () => {
    const e = decodeMessage(msg({ project: "p1", database: "analytics" }), { project: "p1", database: "analytics" });
    expect(e).toMatchObject({ path: "users/u1", database: "analytics", kind: "upsert" });
  });

  test("another project or database is rejected", () => {
    expect(() => decodeMessage(msg({ project: "other" }), { project: "p1", database: "(default)" })).toThrow(/event of project other/);
    expect(() => decodeMessage(msg({ project: "p1", database: "eu" }), { project: "p1", database: "(default)" })).toThrow(/event of database eu/);
    expect(() => decodeMessage(msg({ project: "p1", database: "eu" }), { project: "p1", database: "(default)" })).toThrow(CdcDecodeError);
  });

  test("attributes that disagree with the document name are rejected", () => {
    const m = msg({ project: "p1" });
    expect(() => decodeMessage({ ...m, attributes: { ...m.attributes, "ce-source": "//firestore.googleapis.com/projects/evil/databases/(default)" } }, { project: "p1" })).toThrow(/ce-source names project evil/);
    expect(() => decodeMessage({ ...m, attributes: { ...m.attributes, "ce-database": "eu" } }, { project: "p1" })).toThrow(/ce-database names database eu/);
    expect(() => decodeMessage({ ...m, attributes: { ...m.attributes, "ce-source": "anything" } }, { project: "p1" })).toThrow(/ce-source does not name/);
  });

  test("a document name outside projects/<p>/databases/<d>/documents is rejected", () => {
    const bytes = encodeDocumentEventData({ value: { name: "users/u1", fields: {}, createTime: microsToTs(T), updateTime: microsToTs(T) } });
    expect(() => decodeMessage({ data: Buffer.from(bytes).toString("base64"), attributes: { "ce-id": "x" } })).toThrow(/document name is not/);
  });
});
