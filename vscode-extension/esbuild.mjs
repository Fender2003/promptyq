// Bundles the extension and its (pure TypeScript) code into one file; `vscode` is provided by the editor.
import { build } from "esbuild";
import { rmSync } from "node:fs";

const production = process.argv.includes("--production");
rmSync("dist", { recursive: true, force: true });
await build({
  entryPoints: ["src/extension.ts"],
  bundle: true,
  outfile: "dist/extension.js",
  platform: "node",
  format: "cjs",
  target: "node18",
  external: ["vscode"],
  minify: production,
  sourcemap: !production,
  logLevel: "info",
});
