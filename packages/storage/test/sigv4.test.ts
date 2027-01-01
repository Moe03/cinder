// The worked examples from the Amazon S3 documentation ("Signature Calculations for the Authorization Header" and
// "Query String Request Authentication"), with AWS's published example credentials.
import { describe, expect, test } from "bun:test";
import { EMPTY_SHA256, presignUrl, sha256Hex, signRequest, uriEncode } from "../src/adapters/sigv4";

const credentials = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };
const now = new Date(Date.UTC(2013, 4, 24, 0, 0, 0));
const sig = (auth: string) => /Signature=([0-9a-f]+)$/.exec(auth)![1];

describe("SigV4 against the S3 documentation examples", () => {
  test("GET object with Range", () => {
    const h = signRequest({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      headers: { Range: "bytes=0-9" },
      payloadHash: EMPTY_SHA256,
      region: "us-east-1",
      credentials,
      now,
    });
    expect(h.authorization).toContain("SignedHeaders=host;range;x-amz-content-sha256;x-amz-date");
    expect(sig(h.authorization)).toBe("f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
  });

  test("PUT object with an encoded key and extra headers", () => {
    const body = "Welcome to Amazon S3.";
    expect(sha256Hex(body)).toBe("44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072");
    const h = signRequest({
      method: "PUT",
      url: new URL(`https://examplebucket.s3.amazonaws.com/${uriEncode("test$file.text", false)}`),
      headers: { Date: "Fri, 24 May 2013 00:00:00 GMT", "x-amz-storage-class": "REDUCED_REDUNDANCY" },
      payloadHash: sha256Hex(body),
      region: "us-east-1",
      credentials,
      now,
    });
    expect(sig(h.authorization)).toBe("98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd");
  });

  test("GET bucket lifecycle (empty query value)", () => {
    const h = signRequest({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/?lifecycle"),
      payloadHash: EMPTY_SHA256,
      region: "us-east-1",
      credentials,
      now,
    });
    expect(sig(h.authorization)).toBe("fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543");
  });

  test("list objects (sorted query)", () => {
    const h = signRequest({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/?prefix=J&max-keys=2"),
      payloadHash: EMPTY_SHA256,
      region: "us-east-1",
      credentials,
      now,
    });
    expect(sig(h.authorization)).toBe("34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7");
  });

  test("presigned GET URL", () => {
    const url = presignUrl({
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      region: "us-east-1",
      credentials,
      expiresSec: 86400,
      now,
    });
    expect(new URL(url).searchParams.get("X-Amz-Signature")).toBe("aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
    expect(url).toContain("X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request");
  });

  test("uriEncode follows RFC 3986", () => {
    expect(uriEncode("a b/c!'()*~._-")).toBe("a%20b%2Fc%21%27%28%29%2A~._-");
    expect(uriEncode("a b/c", false)).toBe("a%20b/c");
    expect(uriEncode("é")).toBe("%C3%A9");
  });
});
