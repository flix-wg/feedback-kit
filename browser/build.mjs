import { build } from "esbuild";

const common = { bundle: true, minify: true, target: "es2022", loader: { ".css": "text" }, legalComments: "none" };
await build({ ...common, entryPoints: ["src/index.ts"], format: "esm", outfile: "dist/index.js" });
await build({ ...common, entryPoints: ["src/auto.ts"], format: "iife", outfile: "dist/widget.js" });
