// Parent side of slow-writer.ts: spawns it as a separate OS process and sends one command at a time.
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./slow-writer.ts", import.meta.url));

export interface SlowWriter {
  pid: number;
  /** Sends one command and resolves with its result (rejects with the writer's error). */
  send(cmd: Record<string, unknown>): Promise<any>;
  close(): Promise<void>;
}

export function spawnWriter(url: string): SlowWriter {
  const child = Bun.spawn([process.execPath, SCRIPT, url], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const waiting: { resolve: (v: any) => void; reject: (e: Error) => void }[] = [];
  let stderr = "";
  const lines = async (stream: ReadableStream<Uint8Array>, onText: (text: string) => void) => {
    const reader = stream.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      onText(dec.decode(value, { stream: true }));
    }
  };
  void lines(child.stderr, (t) => (stderr += t));
  let buf = "";
  void lines(child.stdout, (text) => {
    buf += text;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const w = waiting.shift();
      if (!w) continue;
      const msg = JSON.parse(line);
      if (msg.ok) w.resolve(msg.res);
      else w.reject(new Error(msg.error));
    }
  });
  void child.exited.then((code) => {
    for (const w of waiting.splice(0)) w.reject(new Error(`slow writer exited (${code}): ${stderr}`));
  });
  return {
    pid: child.pid,
    send(cmd) {
      return new Promise((resolve, reject) => {
        waiting.push({ resolve, reject });
        child.stdin.write(JSON.stringify(cmd) + "\n");
        child.stdin.flush();
      });
    },
    async close() {
      if (child.exitCode !== null) return;
      child.stdin.end();
      await Promise.race([child.exited, new Promise((r) => setTimeout(r, 3000))]);
      if (child.exitCode === null) child.kill(9);
    },
  };
}
