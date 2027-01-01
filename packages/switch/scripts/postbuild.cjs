// After tsc: the static `firebase-admin-real*` imports in dist/real/*.js become requireReal() calls
// (src/lib/real-path.ts), so the built package also loads without a resolver.
const fs = require("node:fs");
const path = require("node:path");

const dir = path.join(__dirname, "..", "dist", "real");
let n = 0;
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".js"))) {
  const file = path.join(dir, f);
  const src = fs.readFileSync(file, "utf8");
  const out = src.replace(/require\("firebase-admin-real(?:\/(app|auth|firestore))?"\)/g, (_m, sub) => {
    n++;
    return `require("../lib/real-path").requireReal(${JSON.stringify(sub ? `./${sub}` : ".")})`;
  });
  fs.writeFileSync(file, out);
}
if (n !== 4) throw new Error(`postbuild: expected 4 firebase-admin-real imports in dist/real, rewrote ${n}`);
console.log(`postbuild: rewrote ${n} firebase-admin-real imports`);
