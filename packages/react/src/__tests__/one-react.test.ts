// The guestbook example (examples/react-live) bundles this package with its own React. Under Bun's isolated installs
// this package's dev React is a separate folder; if its version differs from the example's, the page gets two
// copies of React and fails with "Invalid hook call". Both must resolve to the same files.
import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { join } from "node:path";

test("this package and the React example resolve the same React", () => {
  const here = join(import.meta.dir, "..");
  const example = join(import.meta.dir, "../../../../examples/react-live");
  for (const pkg of ["react", "react-dom"]) {
    expect(realpathSync(Bun.resolveSync(pkg, example))).toBe(realpathSync(Bun.resolveSync(pkg, here)));
  }
});
