// scripts/test-all.ts trusts a package only when its output holds a complete summary (scripts/test-summary.ts).
import { describe, expect, test } from "bun:test";
import { summary, summaryProblem } from "../../../scripts/test-summary";

const bun = (pass: number, fail: number, ran: number, more = "") => ` ${pass} pass\n${more} ${fail} fail\n 9 expect() calls\nRan ${ran} tests across 2 files. [8.00ms]\n`;

describe("test-all's summary reader", () => {
  test("adds up bun test runs and the parity report", () => {
    const s = summary(bun(5, 0, 6, " 1 skip\n") + "total 62: 60 pass, 1 fail, 1 scenario-error, 0 skip\n" + bun(2, 0, 2));
    expect(s).toEqual({ pass: 67, fail: 2, skip: 1, todo: 0, ran: 70 });
    expect(summaryProblem(s)).toBeNull();
  });

  test("reads a coloured summary", () => {
    const s = summary("\x1b[32m 3 pass\x1b[0m\n\x1b[2m 0 fail\x1b[0m\nRan 3 tests across 1 file. \x1b[2m[1ms]\x1b[0m\n");
    expect([s.pass, summaryProblem(s)]).toEqual([3, null]);
  });

  test("refuses a package without a summary, or one that ran nothing", () => {
    expect(summaryProblem(summary("built in 3 ms\n"))).toMatch(/no test summary/);
    expect(summaryProblem(summary(bun(0, 0, 0)))).toMatch(/ran no tests/);
  });

  test("refuses counts that do not add up: a summary line cut by other output", () => {
    expect(summaryProblem(summary("[server] warn 5 pass\n 0 fail\nRan 5 tests across 1 file. [1ms]\n"))).toMatch(/counts 0 tests but it ran 5/);
    expect(summaryProblem(summary(bun(5, 0, 5) + " 7 pass\n 0 fail\n"))).toMatch(/counts 12 tests but it ran 5/);
  });
});
