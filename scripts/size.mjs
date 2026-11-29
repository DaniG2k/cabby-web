// Prints the size of the code a page loads: the multi-file entry point bundled and
// minified, and the single-file build as shipped; each with and without gzip.
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const report = (label, bytes) =>
  console.log(`${label}: ${bytes.length} bytes minified, ${gzipSync(bytes, { level: 9 }).length} bytes minified + gzip`);

const bundled = await build({
  entryPoints: ["dist/index.js"],
  bundle: true,
  minify: true,
  format: "esm",
  target: "es2022",
  write: false,
});
report("dist/index.js, bundled", bundled.outputFiles[0].contents);
report("dist/cabby-web.min.js", readFileSync("dist/cabby-web.min.js"));
