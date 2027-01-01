// The fault proxy itself: the faults it injects must be ones a real network produces. A TCP connection never
// reorders frames, so neither may the proxy (resilience.test.ts relies on it).

import { expect, test } from "bun:test";
import { FaultProxy } from "./faultProxy";
import { tick, waitFor } from "./harness";

/** Stands in for the gateway's socket: frames are pushed from the test. */
class FakeServerSocket {
  static last: FakeServerSocket | null = null;
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(_url: string) {
    FakeServerSocket.last = this;
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.({});
    }, 0);
  }
  push(msg: unknown): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
}

function open(proxy: FaultProxy) {
  const got: number[] = [];
  const ws = new proxy.WebSocket("ws://fake");
  ws.onmessage = (ev) => got.push(JSON.parse(String(ev.data)).n);
  return { ws, got, server: FakeServerSocket.last! };
}

test("frames keep their order when the inbound latency drops mid-stream", async () => {
  const proxy = new FaultProxy(FakeServerSocket as any);
  const { got, server } = open(proxy);
  await tick(5);
  proxy.rules.delayInMs = 30;
  server.push({ n: 1 });
  server.push({ n: 2 });
  proxy.rules.delayInMs = 0; // the network calms down while 1 and 2 are still in flight
  server.push({ n: 3 });
  proxy.rules.delayInMs = 5;
  server.push({ n: 4 });
  expect(got).toEqual([]);
  await waitFor(() => got.length === 4, 1000, "all delivered");
  expect(got).toEqual([1, 2, 3, 4]);
  // Nothing waiting: no latency means delivery at once, as before.
  proxy.rules.delayInMs = 0;
  server.push({ n: 5 });
  expect(got).toEqual([1, 2, 3, 4, 5]);
});

test("frames still in flight when the link dies are lost with it", async () => {
  const proxy = new FaultProxy(FakeServerSocket as any);
  const { got, server } = open(proxy);
  await tick(5);
  proxy.rules.delayInMs = 20;
  server.push({ n: 1 });
  proxy.killAll();
  await tick(40);
  expect(got).toEqual([]);
});
