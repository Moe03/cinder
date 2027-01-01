/**
 * A TCP proxy on 127.0.0.1 that forwards to an upstream port and cuts every open connection once the bytes sent
 * by clients cross each of the given thresholds (e.g. 30% and 70% of an upload). Used to test that resumable
 * uploads survive dropped connections.
 */
import type { Socket, TCPSocketListener } from "bun";

/** Writes with Bun's partial-write semantics handled: what the socket did not take waits for "drain". */
class Outbox {
  private queue: Uint8Array[] = [];
  constructor(private sock: Socket<any> | null = null) {}

  attach(sock: Socket<any>): void {
    this.sock = sock;
    this.flush();
  }

  write(chunk: Uint8Array): void {
    this.queue.push(new Uint8Array(chunk));
    this.flush();
  }

  flush(): void {
    if (!this.sock) return;
    while (this.queue.length) {
      const head = this.queue[0];
      const n = this.sock.write(head);
      if (n < 0) return;
      if (n < head.byteLength) {
        this.queue[0] = head.subarray(n);
        return;
      }
      this.queue.shift();
    }
  }
}

interface Pair {
  client: Socket<Pair>;
  upstream: Socket<Pair> | null;
  toUpstream: Outbox;
  toClient: Outbox;
  dead: boolean;
}

export class FaultProxy {
  /** Client -> upstream bytes forwarded so far, over all connections. */
  sent = 0;
  /** How many times connections were cut. */
  cuts = 0;
  private readonly listener: TCPSocketListener<Pair>;
  private readonly pairs = new Set<Pair>();
  private thresholds: number[];

  constructor(upstreamPort: number, thresholds: number[] = []) {
    this.thresholds = [...thresholds].sort((a, b) => a - b);
    const self = this;
    this.listener = Bun.listen<Pair>({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(client) {
          const pair: Pair = { client, upstream: null, toUpstream: new Outbox(), toClient: new Outbox(client), dead: false };
          client.data = pair;
          self.pairs.add(pair);
          void Bun.connect<Pair>({
            hostname: "127.0.0.1",
            port: upstreamPort,
            socket: {
              open(up) {
                up.data = pair;
                if (pair.dead) {
                  up.terminate();
                  return;
                }
                pair.upstream = up;
                pair.toUpstream.attach(up);
              },
              data(up, chunk) {
                up.data.toClient.write(chunk);
              },
              drain(up) {
                up.data.toUpstream.flush();
              },
              close(up) {
                if (!up.data.dead) up.data.client.end();
              },
              error(up) {
                if (!up.data.dead) up.data.client.end();
              },
            },
          }).catch(() => client.end());
        },
        data(client, chunk) {
          const next = self.thresholds[0];
          self.sent += chunk.byteLength;
          if (next !== undefined && self.sent >= next) {
            self.thresholds.shift();
            self.cutAll();
            return;
          }
          client.data.toUpstream.write(chunk);
        },
        drain(client) {
          client.data.toClient.flush();
        },
        close(client) {
          const pair = client.data;
          if (!pair.dead) pair.upstream?.end();
          self.pairs.delete(pair);
        },
        error(client) {
          client.data.upstream?.end();
        },
      },
    });
  }

  get port(): number {
    return this.listener.port;
  }

  /** Drops every open connection at once (no graceful close: like a network failure). */
  cutAll(): void {
    this.cuts++;
    for (const p of this.pairs) {
      p.dead = true;
      p.upstream?.terminate();
      p.client.terminate();
    }
    this.pairs.clear();
  }

  stop(): void {
    for (const p of this.pairs) {
      p.dead = true;
      p.upstream?.terminate();
      p.client.terminate();
    }
    this.pairs.clear();
    this.listener.stop(true);
  }
}
