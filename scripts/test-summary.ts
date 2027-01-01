// Reads the test counts out of a package's test output, for test-all.ts.

export interface Summary {
  pass: number;
  fail: number;
  skip: number;
  todo: number;
  /** Tests the runs say they ran; null when no run printed a summary. */
  ran: number | null;
}

/** bun test prints " N pass", " N skip", " N fail" and "Ran N tests ..."; parity-tests prints "total N: N pass, ...". */
export function summary(output: string): Summary {
  const text = output.replace(/\x1b\[[0-9;]*m/g, "").replace(/\r/g, "");
  const s: Summary = { pass: 0, fail: 0, skip: 0, todo: 0, ran: null };
  for (const what of ["pass", "fail", "skip", "todo"] as const) for (const m of text.matchAll(new RegExp(`^\\s*(\\d+) ${what}$`, "gm"))) s[what] += Number(m[1]);
  for (const m of text.matchAll(/^Ran (\d+) tests? across \d+ files?/gm)) s.ran = (s.ran ?? 0) + Number(m[1]);
  for (const m of text.matchAll(/^total (\d+): (\d+) pass, (\d+) fail, (\d+) scenario-error, (\d+) skip/gm)) {
    s.ran = (s.ran ?? 0) + Number(m[1]);
    s.pass += Number(m[2]);
    s.fail += Number(m[3]) + Number(m[4]);
    s.skip += Number(m[5]);
  }
  return s;
}

/** Why a package that exited 0 cannot count as passed, or null. */
export function summaryProblem(s: Summary): string | null {
  if (s.ran === null) return "no test summary in its output";
  if (s.ran === 0) return "ran no tests";
  const counted = s.pass + s.fail + s.skip + s.todo;
  if (counted !== s.ran) return `its summary counts ${counted} tests but it ran ${s.ran}`;
  return null;
}
