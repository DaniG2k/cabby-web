// Bundles the built entry point, minified, and prints its size with and without gzip.
import { build } from "esbuild";
import { gzipSync } from "node:zlib";

const result = await build({
  entryPoints: ["dist/index.js"],
  bundle: true,
  minify: true,
  format: "esm",
  target: "es2022",
  write: false,
});
const code = result.outputFiles[0].contents;
console.log(`minified: ${code.length} bytes, minified + gzip: ${gzipSync(code, { level: 9 }).length} bytes`);
