// dist/esm is ES modules, dist/cjs CommonJS, whatever the package's own "type".
import { writeFileSync } from "node:fs";
writeFileSync("dist/esm/package.json", JSON.stringify({ type: "module", sideEffects: false }) + "\n");
writeFileSync("dist/cjs/package.json", JSON.stringify({ type: "commonjs" }) + "\n");
