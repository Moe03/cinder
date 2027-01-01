// prepack step of every package: copies the repository's LICENSE and NOTICE into the package being packed (the
// current directory), so each published tarball carries the current text of both. Run by `npm pack` / `bun pm pack`
// and `npm publish` through the package's "prepack" script.

import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const pkg = process.cwd();
if (!existsSync(join(pkg, "package.json"))) throw new Error(`copy-legal: ${pkg} is not a package directory`);
for (const f of ["LICENSE", "NOTICE"]) copyFileSync(join(root, f), join(pkg, f));
console.log(`copy-legal: LICENSE and NOTICE copied into ${pkg.slice(root.length + 1) || "."}`);
