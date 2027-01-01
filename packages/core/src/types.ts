// Firestore value classes shared by core/ and admin/ (admin re-exports these, so there is one class each).

import { DocstoreError } from "./errors";

const MIN_SECONDS = -62135596800; // 0001-01-01T00:00:00Z
const MAX_SECONDS = 253402300799; // 9999-12-31T23:59:59Z

/** Same shape and behaviour as firebase-admin's Timestamp (private `_seconds` / `_nanoseconds` included, so JSON output matches). */
export class Timestamp {
  readonly _seconds: number;
  readonly _nanoseconds: number;

  constructor(seconds: number, nanoseconds: number) {
    if (typeof seconds !== "number" || !Number.isInteger(seconds)) {
      throw new DocstoreError("invalid-argument", `Value for argument "seconds" is not a valid integer.`);
    }
    if (typeof nanoseconds !== "number" || !Number.isInteger(nanoseconds) || nanoseconds < 0 || nanoseconds > 999999999) {
      throw new DocstoreError(
        "invalid-argument",
        `Value for argument "nanoseconds" must be within [0, 999999999] inclusive, but was: ${nanoseconds}`
      );
    }
    if (seconds < MIN_SECONDS || seconds > MAX_SECONDS) {
      throw new DocstoreError(
        "invalid-argument",
        `Value for argument "seconds" must be within [-62135596800, 253402300799] inclusive, but was: ${seconds}`
      );
    }
    this._seconds = seconds;
    this._nanoseconds = nanoseconds;
  }

  static now(): Timestamp {
    return Timestamp.fromMillis(Date.now());
  }

  static fromDate(date: Date): Timestamp {
    if (!(date instanceof Date) || isNaN(date.getTime())) {
      throw new DocstoreError("invalid-argument", `Value for argument "date" is not a valid Date.`);
    }
    return Timestamp.fromMillis(date.getTime());
  }

  static fromMillis(milliseconds: number): Timestamp {
    const seconds = Math.floor(milliseconds / 1000);
    const nanos = Math.floor((milliseconds - seconds * 1000) * 1e6);
    return new Timestamp(seconds, nanos);
  }

  get seconds(): number {
    return this._seconds;
  }

  get nanoseconds(): number {
    return this._nanoseconds;
  }

  toDate(): Date {
    return new Date(this.toMillis());
  }

  toMillis(): number {
    return this._seconds * 1000 + Math.floor(this._nanoseconds / 1e6);
  }

  isEqual(other: unknown): boolean {
    return (
      this === other ||
      (other instanceof Timestamp && this._seconds === other._seconds && this._nanoseconds === other._nanoseconds)
    );
  }

  /** Same string as firebase-admin, so `<`, `>` and sorting by valueOf work on Timestamps. */
  valueOf(): string {
    const adjustedSeconds = this._seconds - MIN_SECONDS;
    return String(adjustedSeconds).padStart(12, "0") + "." + String(this._nanoseconds).padStart(9, "0");
  }

  toString(): string {
    return `Timestamp(seconds=${this._seconds}, nanoseconds=${this._nanoseconds})`;
  }

  toJSON(): { _seconds: number; _nanoseconds: number } {
    return { _seconds: this._seconds, _nanoseconds: this._nanoseconds };
  }
}

export class GeoPoint {
  readonly _latitude: number;
  readonly _longitude: number;

  constructor(latitude: number, longitude: number) {
    if (typeof latitude !== "number" || isNaN(latitude) || latitude < -90 || latitude > 90) {
      throw new DocstoreError("invalid-argument", `Value for argument "latitude" must be within [-90, 90] inclusive, but was: ${latitude}`);
    }
    if (typeof longitude !== "number" || isNaN(longitude) || longitude < -180 || longitude > 180) {
      throw new DocstoreError(
        "invalid-argument",
        `Value for argument "longitude" must be within [-180, 180] inclusive, but was: ${longitude}`
      );
    }
    this._latitude = latitude;
    this._longitude = longitude;
  }

  get latitude(): number {
    return this._latitude;
  }

  get longitude(): number {
    return this._longitude;
  }

  isEqual(other: unknown): boolean {
    return this === other || (other instanceof GeoPoint && this._latitude === other._latitude && this._longitude === other._longitude);
  }

  toJSON(): { latitude: number; longitude: number } {
    return { latitude: this._latitude, longitude: this._longitude };
  }
}

export class VectorValue {
  private readonly _values: number[];

  constructor(values: readonly number[] | undefined) {
    this._values = (values ?? []).map((v) => {
      if (typeof v !== "number") throw new DocstoreError("invalid-argument", "VectorValue elements must be numbers");
      return v;
    });
  }

  toArray(): number[] {
    return this._values.slice();
  }

  isEqual(other: unknown): boolean {
    if (!(other instanceof VectorValue)) return false;
    const a = this._values;
    const b = other._values;
    return a.length === b.length && a.every((v, i) => v === b[i] || (Number.isNaN(v) && Number.isNaN(b[i])));
  }
}

/** Kinds of field transforms (FieldValue sentinels). */
export type TransformKind = "delete" | "serverTimestamp" | "increment" | "arrayUnion" | "arrayRemove";

/** A FieldValue sentinel. admin/'s FieldValue static methods return these. */
export class FieldTransform {
  constructor(
    readonly kind: TransformKind,
    readonly operand?: unknown,
    /** The operand of an increment is a double although it is a whole number (only a wire client can say so). */
    readonly double?: boolean
  ) {}

  isEqual(other: unknown): boolean {
    if (!(other instanceof FieldTransform) || other.kind !== this.kind || !!other.double !== !!this.double) return false;
    const text = (v: unknown) => JSON.stringify(v ?? null, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));
    return text(this.operand) === text(other.operand);
  }
}

/** Marker for document references inside data. admin/'s DocumentReference implements this. */
export const REF_PATH = Symbol.for("docstore.refPath");

export interface RefLike {
  readonly [REF_PATH]: string;
}

export function isRefLike(v: unknown): v is RefLike {
  return typeof v === "object" && v !== null && typeof (v as any)[REF_PATH] === "string";
}

/** Minimal reference value core uses when no admin factory is supplied to decode. */
export class RefValue implements RefLike {
  readonly [REF_PATH]: string;
  constructor(readonly path: string) {
    this[REF_PATH] = path;
  }
}
