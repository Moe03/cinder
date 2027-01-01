// Tiny `--key value` / `--flag` parser, so the CLIs have no dependencies.

export class Args {
  readonly cmd: string | undefined;
  private readonly argv: string[];

  constructor(argv: string[] = process.argv.slice(2)) {
    this.argv = argv;
    this.cmd = argv[0] && !argv[0].startsWith("--") ? argv[0] : undefined;
  }

  str(key: string): string | undefined;
  str(key: string, def: string): string;
  str(key: string, def?: string): string | undefined {
    const i = this.argv.indexOf(`--${key}`);
    if (i < 0) return def;
    const v = this.argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`--${key} needs a value`);
    return v;
  }

  num(key: string, def: number): number {
    const s = this.str(key);
    if (s === undefined) return def;
    const n = Number(s);
    if (!Number.isFinite(n)) throw new Error(`--${key} must be a number, got ${s}`);
    return n;
  }

  flag(key: string): boolean {
    return this.argv.includes(`--${key}`);
  }
}
