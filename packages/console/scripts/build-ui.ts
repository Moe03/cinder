// Bundles the console's single-page app into ui-dist/ (app.js, app.css). Run from packages/console:
//   bun scripts/build-ui.ts
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { UI_DIST, buildUi } from "../src/assets";

const b = await buildUi();
rmSync(UI_DIST, { recursive: true, force: true });
mkdirSync(UI_DIST, { recursive: true });
writeFileSync(`${UI_DIST}/app.js`, b.js);
writeFileSync(`${UI_DIST}/app.css`, b.css);
console.log(`console UI: app.js ${(b.js.length / 1024).toFixed(1)} KiB, app.css ${(b.css.length / 1024).toFixed(1)} KiB`);
