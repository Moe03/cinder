// The expression language, with results checked against the Firestore emulator (see corpus/expressions.ts for the
// full differential list). Each line is a condition that must hold (true) or must not (false or an error).
import { describe, expect, test } from "bun:test";
import { holds } from "./helpers";

const TRUE = [
  // arithmetic: int64 with truncating division, float division by zero is infinite
  "7 / 2 == 3", "-7 / 2 == -3", "-7 % 3 == -1", "7.0 / 2 == 3.5", "1.0 / 0 > 1000000", "1 == 1.0", "2 + 2.5 == 4.5",
  "9223372036854775807 > 0", "-9223372036854775808 < 0",
  // logic: && and || tolerate an error on the side that does not matter
  "true || (1 / 0 == 1)", "(1 / 0 == 1) || true", "!(false && (1 / 0 == 1))",
  // strings (UTF-16 sizes, ASCII-only lower/upper)
  "'héllo'.size() == 5", "'😀'.size() == 2", "'ABC'.lower() == 'abc'", "'  x '.trim() == 'x'", "'a,b,,c'.split(',') == ['a', 'b', '', 'c']",
  "'abc'.matches('a.c')", "!'abc'.matches('b')", "'aXbXc'.replace('X', '-') == 'a-b-c'", "'abc'[1] == 'b'", "'abcdef'[1:3] == 'bc'",
  "'Hello'.matches('(?i)hello')", "'a1'.matches('[[:alpha:]][[:digit:]]')",
  // lists, sets and maps
  "[1, 2, 3].hasAll([1, 3])", "[1, 2].hasOnly([1, 2, 3])", "[1, 2].hasAny([2, 9])", "2 in [1, 2]", "!(1.0 in [1])", "[1, 2].concat([3]) == [1, 2, 3]",
  "[1, 2, 2].toSet() == [2, 1].toSet()", "[1, 2].toSet().difference([2].toSet()) == [1].toSet()", "'a' in {'a': 1}", "{'b': 1, 'a': 2}.keys() == ['a', 'b']",
  "{'a': 1}.get('b', 7) == 7", "{'a': {'b': 2}}.get(['a', 'b'], 0) == 2", "{'a': 1, 'b': 2}.diff({'a': 1, 'c': 3}).affectedKeys() == ['b', 'c'].toSet()",
  "{'a': 1}.diff({'a': 2}).changedKeys() == ['a'].toSet()", "[[1]] != [[1.0]]", "{'a': [1]} != {'a': [1.0]}",
  // conversions
  "int('12') == 12", "int('+12') == 12", "float(' 1.5 ') == 1.5", "string(1.0) == '1.0'", "string(true) == 'true'", "int(2.9) == 2",
  // math
  "math.floor(1.5) == 1.0", "math.round(2.5) == 3", "math.round(-2.5) == -2", "math.abs(-3) == 3", "math.sqrt(16) == 4.0", "math.pow(2, 10) == 1024.0",
  "math.isNaN(float('NaN'))",
  // types
  "1 is int", "1.0 is float", "1 is number", "'a' is string", "[1] is list", "{} is map", "request.time is timestamp", "/a/b is path", "null == null",
  // time
  "request.time == timestamp.value(1780315200123)", "request.time.year() == 2026", "request.time.month() == 6", "request.time.toMillis() == 1780315200123",
  "timestamp.date(2026, 6, 1) < request.time", "request.time - duration.value(1, 'h') < request.time", "duration.value(90, 's').seconds() == 90",
  "duration.time(1, 2, 3, 4).nanos() == 4", "(timestamp.date(2026, 1, 2) - timestamp.date(2026, 1, 1)) == duration.value(1, 'd')",
  // hashing and bytes
  "hashing.sha256('123').toHexString() == 'A665A45920422F9D417E4867EFDC4FB8A04A1F3FFF1FA07E998E86F7F7A27AE3'", "b'\\x01\\x02'.size() == 2",
  "'abc'.toUtf8().toBase64() == 'YWJj'",
  // paths
  "/databases/$(database)/documents/t/$(id) == /databases/(default)/documents/t/doc", "/a/b/c[1] == 'b'",
  // geo
  "latlng.value(0, 0).distance(latlng.value(0, 1)) > 111000", "latlng.value(1.5, 2).latitude() == 1.5",
  // ternary and let-free functions
  "(1 < 2 ? 'a' : 'b') == 'a'",
];

const FALSE_OR_ERROR = [
  "1 / 0 == 0", "9223372036854775807 + 1 > 0", "'a' + 1 == 'a1'", "int('1.5') == 1", "int(' 12') == 12", "int(true) == 1", "[1][5] == 1",
  "{'a': 1}.b == 1", "'abc'.nope() == 1", "nope == 1", "string([1]) == '[1]'", "resource.data.x == 1", "request.resource == null",
  "1 is string", "null is set", "math.isInfinite(1.0)",
];

describe("expressions", () => {
  for (const e of TRUE) test(`holds: ${e}`, async () => expect(await holds(e)).toBe(true));
  for (const e of FALSE_OR_ERROR) test(`does not hold: ${e}`, async () => expect(await holds(e)).toBe(false));
});
