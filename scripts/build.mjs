// Builds dist/: the ES modules with type declarations (the package entry point), and
// dist/cabby-web.min.js, the same API in one minified module for pages without a bundler.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));

rmSync("dist", { recursive: true, force: true });
execFileSync(join("node_modules", ".bin", "tsc"), ["-p", "tsconfig.build.json"], { stdio: "inherit" });

// The declarations point at the .js files, as the compiled modules do.
for (const file of readdirSync("dist")) {
  if (!file.endsWith(".d.ts")) continue;
  const path = join("dist", file);
  writeFileSync(path, readFileSync(path, "utf8").replace(/(from "\.\/[^"]+)\.ts"/g, '$1.js"'));
}

await build({
  entryPoints: ["dist/index.js"],
  outfile: "dist/cabby-web.min.js",
  bundle: true,
  minify: true,
  format: "esm",
  target: "es2022",
  legalComments: "none",
  banner: { js: `/*! @cabby/web ${version} | MIT License | https://github.com/DaniG2k/cabby-web */` },
  logLevel: "warning",
});
