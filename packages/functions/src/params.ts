// firebase-functions/params at runtime: every parameter and secret is read from the process environment
// (Bun loads .env from the working directory on its own; on Node, load it yourself). Firebase's deploy-time
// prompting and Secret Manager are not involved: put secrets in the environment of the host.

export type ParamValue = string | number | boolean | string[];
type Operand<T> = T | Expression<T>;
type Comparator = "==" | "!=" | ">" | ">=" | "<" | "<=";

const valueOf = <T>(v: Operand<T>): T => (v instanceof Expression ? v.value() : v);
const show = (v: unknown): string => (v instanceof Expression ? v.toString() : typeof v === "string" ? `"${v}"` : Array.isArray(v) ? JSON.stringify(v) : String(v));

/** A value known when the function runs: a parameter, a comparison, a choice or a template of them. */
export abstract class Expression<T> {
  abstract value(): T;
  toJSON(): string {
    return this.toString();
  }
  /** The expression in Firebase's deploy manifest syntax (nothing here reads it back). */
  toCEL(): string {
    return `{{ ${this.toString()} }}`;
  }
}

class Comparison<T> extends Expression<boolean> {
  constructor(
    private readonly op: Comparator,
    private readonly lhs: Operand<T>,
    private readonly rhs: Operand<T>
  ) {
    super();
  }

  value(): boolean {
    const [a, b] = [valueOf(this.lhs), valueOf(this.rhs)] as [any, any];
    // Lists compare as sets, as in firebase-functions.
    const same = Array.isArray(a) && Array.isArray(b) ? a.every((x) => b.includes(x)) && b.every((x) => a.includes(x)) : a === b;
    if (this.op === "==") return same;
    if (this.op === "!=") return !same;
    return this.op === ">" ? a > b : this.op === ">=" ? a >= b : this.op === "<" ? a < b : a <= b;
  }

  thenElse<R extends ParamValue>(ifTrue: Operand<R>, ifFalse: Operand<R>): Expression<R> {
    return new Choice<R>(this, ifTrue, ifFalse);
  }

  override toString(): string {
    return `${show(this.lhs)} ${this.op} ${show(this.rhs)}`;
  }
}

class Choice<T> extends Expression<T> {
  constructor(
    private readonly test: Expression<boolean>,
    private readonly ifTrue: Operand<T>,
    private readonly ifFalse: Operand<T>
  ) {
    super();
  }

  value(): T {
    return valueOf(this.test.value() ? this.ifTrue : this.ifFalse);
  }

  override toString(): string {
    return `${this.test} ? ${show(this.ifTrue)} : ${show(this.ifFalse)}`;
  }
}

class Template extends Expression<string> {
  constructor(
    private readonly strings: readonly string[],
    private readonly values: readonly Operand<any>[]
  ) {
    super();
  }

  private join(f: (v: Operand<any>) => string): string {
    return this.strings.reduce((out, s, i) => out + s + (i < this.values.length ? f(this.values[i]) : ""), "");
  }
  value(): string {
    return this.join((v) => String(valueOf(v)));
  }
  override toCEL(): string {
    return this.join((v) => (v instanceof Expression ? v.toCEL() : String(v)));
  }
  override toString(): string {
    return this.toCEL();
  }
}

/** expr`gs://${bucket}/logs`: a string made of parameters, read when it is used. */
export const expr = (strings: TemplateStringsArray, ...values: Operand<ParamValue>[]): Expression<string> => new Template(strings, values);

export interface ParamOptions<T> {
  default?: Operand<T>;
  description?: string;
  label?: string;
  input?: unknown;
}

function readEnv(name: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v === "" ? undefined : v;
}

export class Param<T> extends Expression<T> {
  constructor(
    readonly name: string,
    protected readonly options: ParamOptions<T> = {},
    private readonly parse: (raw: string) => T
  ) {
    super();
  }

  value(): T {
    const raw = readEnv(this.name);
    if (raw !== undefined) return this.parse(raw);
    if (this.options.default !== undefined) return valueOf(this.options.default);
    throw new Error(`parameter ${this.name} is not set: put it in the environment of the functions host`);
  }

  cmp(op: Comparator, rhs: Operand<T>): Comparison<T> {
    return new Comparison<T>(op, this, rhs);
  }
  equals(rhs: Operand<T>) {
    return this.cmp("==", rhs);
  }
  notEquals(rhs: Operand<T>) {
    return this.cmp("!=", rhs);
  }
  greaterThan(rhs: Operand<T>) {
    return this.cmp(">", rhs);
  }
  greaterThanOrEqualTo(rhs: Operand<T>) {
    return this.cmp(">=", rhs);
  }
  lessThan(rhs: Operand<T>) {
    return this.cmp("<", rhs);
  }
  lessThanOrEqualTo(rhs: Operand<T>) {
    return this.cmp("<=", rhs);
  }

  override toString(): string {
    return `params.${this.name}`;
  }
}

/** A boolean parameter: `isProd.thenElse(1, 0)`. */
export class BooleanParam extends Param<boolean> {
  thenElse<R extends ParamValue>(ifTrue: Operand<R>, ifFalse: Operand<R>): Expression<R> {
    return new Choice<R>(this, ifTrue, ifFalse);
  }
}

export class SecretParam extends Param<string> {
  constructor(name: string) {
    super(name, {}, (s) => s);
  }
}

function toInt(name: string) {
  return (s: string) => {
    const n = Number(s);
    if (!Number.isInteger(n)) throw new Error(`parameter ${name} is not an integer: ${s}`);
    return n;
  };
}

export const defineString = (name: string, options?: ParamOptions<string>) => new Param<string>(name, options, (s) => s);
export const defineInt = (name: string, options?: ParamOptions<number>) => new Param<number>(name, options, toInt(name));
export const defineFloat = (name: string, options?: ParamOptions<number>) =>
  new Param<number>(name, options, (s) => {
    const n = Number(s);
    if (!Number.isFinite(n)) throw new Error(`parameter ${name} is not a number: ${s}`);
    return n;
  });
export const defineBoolean = (name: string, options?: ParamOptions<boolean>) =>
  new BooleanParam(name, options, (s) => {
    if (/^(true|1|yes)$/i.test(s)) return true;
    if (/^(false|0|no)$/i.test(s)) return false;
    throw new Error(`parameter ${name} is not a boolean: ${s}`);
  });
export const defineList = (name: string, options?: ParamOptions<string[]>) =>
  new Param<string[]>(name, options, (s) => {
    // The Firebase CLI writes lists as JSON; "a,b" is accepted for hand-written .env files.
    if (s.trimStart().startsWith("[")) {
      const v = JSON.parse(s);
      if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new Error(`parameter ${name} is not a list of strings: ${s}`);
      return v;
    }
    return s
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  });
export const defineSecret = (name: string) => new SecretParam(name);
export const defineJsonSecret = <T = unknown>(name: string) => new Param<T>(name, {}, (s) => JSON.parse(s) as T);

/** A built-in parameter (project id, bucket, ...): never throws, "" when unknown. */
export class BuiltinParam extends Param<string> {
  constructor(
    name: string,
    private readonly read: () => string | undefined
  ) {
    super(name, {}, (s) => s);
  }

  override value(): string {
    return this.read() ?? "";
  }
}

const builtin = (name: string, read: () => string | undefined) => new BuiltinParam(name, read);

function firebaseConfig(): Record<string, string> {
  try {
    return process.env.FIREBASE_CONFIG ? JSON.parse(process.env.FIREBASE_CONFIG) : {};
  } catch {
    return {};
  }
}

export const projectID = builtin("PROJECT_ID", () => process.env.CINDER_PROJECT_ID || process.env.GCLOUD_PROJECT || firebaseConfig().projectId);
export const gcloudProject = builtin("GCLOUD_PROJECT", () => process.env.GCLOUD_PROJECT || process.env.CINDER_PROJECT_ID || firebaseConfig().projectId);
export const databaseURL = builtin("DATABASE_URL", () => firebaseConfig().databaseURL);
export const storageBucket = builtin("STORAGE_BUCKET", () => process.env.CINDER_STORAGE_BUCKET || firebaseConfig().storageBucket);
