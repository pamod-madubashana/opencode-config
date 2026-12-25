import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { transformSolidSource } from "../../../node_modules/@opentui/solid/scripts/solid-transform.js";

const source = new URL("../src/index.tsx", import.meta.url);
const outdir = new URL("../dist/", import.meta.url);
const output = new URL("../dist/tui.js", import.meta.url);

const code = await readFile(source, "utf8");
const transformed = await transformSolidSource(code, {
  filename: fileURLToPath(source),
  moduleName: "@opentui/solid",
});
await mkdir(outdir, { recursive: true });
await writeFile(output, transformed);
console.log("built", fileURLToPath(output));
