// Bundles the browser code (src/client/app.js) into public/app.js.
import { build } from "esbuild";

await build({
  entryPoints: ["src/client/app.js"],
  outfile: "public/app.js",
  bundle: true,
  format: "esm",
  minify: true,
  sourcemap: false,
  target: ["es2022"],
  legalComments: "none",
});
